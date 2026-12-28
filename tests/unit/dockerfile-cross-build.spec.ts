/**
 * Contract test for the cross-build of the production Dockerfile.
 *
 * Installing and building run on the BUILD platform, only the runner stage runs on the TARGET
 * platform. A multi-arch build (amd64 + arm64) on one runner, or an amd64 build on an Apple Silicon
 * Mac, then emulates only the runner instead of the install and `tsc`, which under qemu took many
 * times as long and hung now and then. The production node_modules are installed for the target
 * (`--os/--cpu/--libc`), bcrypt comes from its prebuilt binary instead of a compile, and the runner
 * fails the build when that binary does not load.
 *
 * What this spec pins:
 *   1. every stage that runs pnpm runs on $BUILDPLATFORM, the runner stage on the target,
 *   2. the stage the runner takes node_modules from installs for the target platform, musl
 *      included, with install scripts off, copying from the store of the layer below,
 *   3. nothing is compiled: no `pnpm rebuild`, no python3/make/g++,
 *   4. the runner checks that bcrypt loads and that sharp converts an image,
 *   5. FUNCTIONAL: the TARGETARCH mapping gives pnpm's cpu names and refuses any other
 *      architecture (not on Windows: it runs the Dockerfile's shell snippet with `sh`).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { type DockerStage, parseDockerStages, runsPnpm, stageLineage } from './support/dockerfile-stages.js';

const dockerfile = readFileSync(join(process.cwd(), 'Dockerfile'), 'utf-8');
const stages = parseDockerStages(dockerfile);
const runner = stages[stages.length - 1];

/** The stage the runner copies `node_modules` from. */
function nodeModulesSource(): DockerStage | undefined {
  const from = /COPY\s+--from=(\S+)\s+.*node_modules/.exec(runner.body)?.[1];
  return stages.find((s) => s.name === from);
}

/** The prod-deps RUN's `case "$TARGETARCH" … esac`, joined into one shell line. */
function targetArchMapping(): string {
  const body = nodeModulesSource()?.body.replace(/\\\n/g, ' ') ?? '';
  const mapping = /case "\$TARGETARCH" in[\s\S]*?esac/.exec(body)?.[0];
  if (!mapping) {
    throw new Error('no `case "$TARGETARCH" … esac` in the stage the runner takes node_modules from');
  }
  return mapping;
}

describe('Dockerfile cross-build (install and build on the build platform, runner on the target)', () => {
  it('runs every pnpm stage on $BUILDPLATFORM', () => {
    const pnpmStages = stages.filter(runsPnpm);
    expect(pnpmStages.map((s) => s.name)).toEqual(expect.arrayContaining(['deps', 'builder', 'prod-deps']));
    for (const stage of pnpmStages) {
      // The stage itself or the first stage of its lineage that starts from an image decides the platform.
      const imageStage = stageLineage(stages, stage).at(-1);
      expect(imageStage?.platform, `stage "${stage.name}" would run pnpm on the target platform`).toBe(
        '$BUILDPLATFORM',
      );
    }
  });

  it('runs the runner stage on the target platform', () => {
    expect(runner.platform).toBeUndefined();
    expect(runsPnpm(runner)).toBe(false);
  });

  it('installs the production node_modules for the target platform, with install scripts off and files copied', () => {
    const source = nodeModulesSource();
    expect(source?.name).toBe('prod-deps');
    const matches: string[] = source?.body.replace(/\\\n/g, ' ').match(/pnpm [^;]*--prod[^;]*/g) ?? [];
    const installs = matches.map((install) => install.trim());
    // One install per mode: in place (standalone) and `pnpm deploy` (monorepo).
    expect(installs).toHaveLength(2);
    for (const install of installs) {
      expect(install).toContain('--os=linux');
      expect(install).toContain('--cpu="$cpu"');
      expect(install).toContain('--libc=musl');
      expect(install).toContain('--ignore-scripts');
      // The store sits in the deps layer below: a hardlink (pnpm's default) makes overlayfs copy
      // every file up first, measured two to five times slower than copying it.
      expect(install).toContain('--package-import-method=copy');
    }
  });

  it('compiles no native module', () => {
    const instructions = stages.map((s) => s.body).join('\n');
    expect(instructions).not.toMatch(/pnpm\s+rebuild/);
    expect(instructions).not.toMatch(/apk add[^\n]*\b(python3|make|g\+\+)\b/);
  });

  it('fails the build when bcrypt does not load in the runner', () => {
    expect(runner.body).toContain("r('bcrypt').hashSync('probe',4)");
    // The check runs after node_modules arrived and before the image drops to the unprivileged user.
    const check = runner.body.indexOf("r('bcrypt')");
    expect(check).toBeGreaterThan(runner.body.indexOf('/app/deploy/node_modules'));
    expect(check).toBeLessThan(runner.body.indexOf('USER nodejs'));
  });

  it('fails the build when sharp does not convert an image in the runner', () => {
    const check = runner.body.indexOf("r('sharp')(");
    expect(check).toBeGreaterThan(runner.body.indexOf('/app/deploy/node_modules'));
    expect(check).toBeLessThan(runner.body.indexOf('USER nodejs'));
  });

  it.runIf(process.platform !== 'win32')('maps TARGETARCH to pnpm cpu names and refuses others', () => {
    const cpuFor = (arch: string) =>
      execFileSync('sh', ['-c', `TARGETARCH='${arch}'; ${targetArchMapping()}; echo "$cpu"`], {
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();
    expect(cpuFor('amd64')).toBe('x64');
    expect(cpuFor('arm64')).toBe('arm64');
    for (const arch of ['arm', 's390x', '']) {
      expect(() => cpuFor(arch), `TARGETARCH='${arch}'`).toThrow();
    }
  });
});
