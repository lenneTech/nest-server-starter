import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Wiring guard for the process-exit diagnostics.
 *
 * The diagnostics themselves live in `@lenne.tech/nest-server`
 * (`installProcessDiagnostics` / `handleFatalBootstrapError`) and are unit-tested there —
 * this spec only asserts that the starter actually *wires them up*, because that wiring is
 * what every generated project inherits.
 *
 * Why it matters: without it a Node API dies "silently" — the dev runner prints nothing but
 * `app crashed`, no stacktrace, and a failed `bootstrap()` degrades into a mere
 * unhandledRejection that leaves a ZOMBIE process "alive" but listening on nothing.
 *
 * Mode-agnostic on purpose: the import is checked by symbol, not by module specifier. The lt
 * CLI's vendor conversion rewrites `from '@lenne.tech/nest-server'` to a relative `./core`
 * path (see `convertCloneToVendored`), so pinning the specifier here would fail every
 * vendor-mode project.
 */
/**
 * Reads a TS/JS repo file with line and block comments removed.
 *
 * Without this, `// installProcessDiagnostics();` satisfies a naive `toContain()` — so the one
 * edit these guards exist to catch (someone commenting the wiring out) would pass unnoticed.
 *
 * NOT usable on JSON/JSONC. The block-comment regex is not string-aware, so it happily eats a
 * `/**\/` that lives INSIDE a string — a tsconfig glob like `src/**\/*` collapses to `src*`, and
 * a lone `"src/**"` opens a comment that swallows everything up to the next `*\/` anywhere in the
 * file. Both leave valid JSON behind, so every assertion built on it still passes, against
 * mangled data. That is why the argument is restricted below instead of only warned about: this
 * helper is generic enough to invite exactly that reuse.
 *
 * @param relativePath - Path relative to the repository root, `.ts`/`.js`/`.mjs` only
 * @returns The source with comments stripped
 */
function readSourceWithoutComments(relativePath: string): string {
  if (!/\.(ts|js|mjs|cts|mts)$/.test(relativePath)) {
    throw new Error(
      `readSourceWithoutComments is only safe for TS/JS sources, got "${relativePath}" — ` +
        'see the JSONC caveat above; parse structured config instead of stripping its comments.',
    );
  }
  return readFileSync(join(process.cwd(), relativePath), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('bootstrap process-exit diagnostics (src/main.ts)', () => {
  const mainSource = readSourceWithoutComments('src/main.ts');

  it('imports both diagnostics helpers from the framework, not from a local copy', () => {
    expect(mainSource).toContain('installProcessDiagnostics');
    expect(mainSource).toContain('handleFatalBootstrapError');
    // A re-introduced project-local copy would defeat the point — the helpers ship with the
    // framework so every project gets fixes without re-vendoring their own variant.
    expect(mainSource).not.toContain('server/common/services/process-diagnostics');
  });

  it('installs the diagnostics before the server is created', () => {
    // Installing after NestFactory.create() would miss failures during module construction —
    // exactly the class of startup crash that is hardest to diagnose.
    const installIndex = mainSource.indexOf('installProcessDiagnostics()');
    const createIndex = mainSource.indexOf('NestFactory.create');
    expect(installIndex).toBeGreaterThan(-1);
    expect(installIndex).toBeLessThan(createIndex);
  });

  it('treats a bootstrap rejection as fatal instead of leaving a zombie process', () => {
    expect(mainSource).toContain('bootstrap().catch(handleFatalBootstrapError)');
    expect(mainSource).not.toMatch(/^bootstrap\(\);\s*$/m);
  });
});

describe('graceful shutdown (src/main.ts)', () => {
  const mainSource = readSourceWithoutComments('src/main.ts');

  it('installs the graceful shutdown so SIGTERM actually terminates the container', () => {
    // Without this, the diagnostics handler is the ONLY signal listener, so it takes the
    // re-raise branch — and `process.kill(self, SIGTERM)` is a no-op at PID 1 (a PID-namespace
    // init is SIGNAL_UNKILLABLE for a default-disposition signal). The listening HTTP server
    // keeps the event loop busy, so `docker stop` waits out its grace period and SIGKILLs:
    // in-flight requests dropped, every onModuleDestroy() skipped.
    //
    // `installGracefulShutdown()` (nest-server 11.33.0+) IS `enableShutdownHooks()` when no
    // `shutdownDelayMs` is configured, and additionally holds the instance fully healthy for
    // that long before close() when one is.
    expect(mainSource).toContain('installGracefulShutdown(server)');

    const hooksIndex = mainSource.indexOf('installGracefulShutdown(server)');
    const listenIndex = mainSource.indexOf('server.listen(');
    expect(hooksIndex).toBeGreaterThan(-1);
    expect(listenIndex).toBeGreaterThan(-1);
    expect(hooksIndex).toBeLessThan(listenIndex);
  });

  it('does NOT also call enableShutdownHooks()', () => {
    // Keeping both is the trap this guard exists for, and it fails SILENTLY: Nest would
    // register its own listener for the same signals and close the app in parallel with the
    // wait, so a configured `shutdownDelayMs` never actually delays anything. Nothing in the
    // logs says so — the only symptom is requests dropped during a rolling deploy.
    expect(mainSource).not.toContain('enableShutdownHooks()');
  });
});

describe('dev runner heap configuration (nodemon.json)', () => {
  it('does NOT pin --max-old-space-size', () => {
    // Measured on a 32 GB host (Node 24): `--max-old-space-size=4096` yields a heap_size_limit of
    // 4288 MB — byte-identical to the default, i.e. a no-op. On a SMALLER host it is worse than a
    // no-op: it RAISES the ceiling above V8's own choice and pushes the process closer to the OS
    // OOM-killer, which is the undiagnosable SIGKILL the diagnostics exist to eliminate.
    //
    // In a container the flag is actively harmful: Node sizes the default heap from the cgroup
    // limit via uv_get_constrained_memory(), but ONLY while the flag is unset. Pinning a literal
    // disables that and restores the OOM-kill. Leaving it unset is the correct configuration
    // everywhere — this guard exists so a future "make dev and prod consistent" commit does not
    // silently re-add a value that cannot help.
    const nodemon = JSON.parse(readFileSync(join(process.cwd(), 'nodemon.json'), 'utf8')) as {
      env?: Record<string, string>;
    };
    expect(nodemon.env?.NODE_OPTIONS ?? '').not.toContain('--max-old-space-size');
  });
});

describe('compression (src/main.ts)', () => {
  const mainSource = readSourceWithoutComments('src/main.ts');

  it('is switched by the configuration and registered on the server', () => {
    // `compression: true` in config.env.ts (every env, see config.env.spec.ts) does nothing by itself:
    // the middleware is registered here, and a response without it is correct, just larger.
    expect(mainSource).toMatch(/if \(envConfig\.compression\) \{/);
    expect(mainSource).toMatch(/server\.use\(compression\(/);
  });

  it('compresses only compressible content types, not every response', () => {
    // `filter: () => true` gzipped JPEG, PNG, PDF and ZIP downloads, which are compressed already:
    // CPU per download for nothing, and it adds up under many parallel downloads. The package's own
    // filter compresses JSON, GraphQL, text, SSE and SVG as before.
    expect(mainSource).toContain('filter: compression.filter');
    expect(mainSource).not.toMatch(/filter:\s*\(\)\s*=>/);
  });
});
