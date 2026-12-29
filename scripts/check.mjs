#!/usr/bin/env node
/**
 * Quiet, report-driven wrapper around the project `check` pipeline.
 *
 * Replaces the noisy `pnpm audit && pnpm -r --parallel run check` with:
 *   - a minimal live view — one status line per running project (spinner +
 *     current step), so you always see where the run is;
 *   - abort on the first failing step, printing the captured reason;
 *   - on success a report: the executed steps + their key metrics
 *     (vulnerabilities per level, test counts per area Unit/API/Playwright, …);
 *   - format + lint auto-fix every fixable finding (oxfmt writes, oxlint --fix);
 *     only non-fixable lint errors then remain and fail the run.
 *
 * Flags:
 *   --verbose / -v      stream the full tool output live (deep debugging)
 *   --sequential/--seq  run projects one after another (default: parallel)
 *   --no-fix            read-only gate — do not auto-fix format/lint
 *   --project=<substr>  restrict to matching workspace projects (repeatable)
 *
 * Design: the per-project `check` scripts stay the single source of truth for
 * WHAT runs. This wrapper discovers each workspace project's `check` chain,
 * splits it on `&&`, and runs the steps with status + metrics — so adding or
 * removing a step in a project's `check` needs no change here.
 *
 * Exit code: 0 when every step passed, 1 otherwise (preserves the contract the
 * lt-dev `running-check-script` skill relies on: non-zero === failed).
 */
import { execFileSync, execSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERBOSE = process.argv.includes("--verbose") || process.argv.includes("-v");
const SEQUENTIAL = process.argv.includes("--sequential") || process.argv.includes("--seq");
const NO_FIX = process.argv.includes("--no-fix");
const PROJECT_FILTERS = process.argv
  .filter((a) => a.startsWith("--project="))
  .map((a) => a.slice("--project=".length));
// Watchdog: kill a TEST step whose child produces NO output for this long. A
// wedged test run (workers deadlocked at 0% CPU) otherwise spins the live view
// forever — the spinner only proves the child process exists, not that it
// progresses. Only test steps are watched: build / typecheck / audit legitimately
// buffer all their output to the end (and go silent under a non-TTY pipe), so
// watching them would false-kill a slow-but-progressing run. Override with
// --idle-timeout=<seconds> or CHECK_IDLE_TIMEOUT (seconds); 0 disables it.
const IDLE_TIMEOUT_MS = (() => {
  const flag = process.argv.find((a) => a.startsWith("--idle-timeout="));
  const raw = flag ? flag.slice("--idle-timeout=".length) : process.env.CHECK_IDLE_TIMEOUT;
  const DEFAULT_MS = 300 * 1000;
  if (raw === undefined || raw === "") return DEFAULT_MS;
  const seconds = Number(raw);
  if (seconds === 0) return 0; // explicit opt-out
  // Invalid value (typo, unit suffix, negative) → keep the protection at its
  // default rather than silently disabling it — a fat-fingered value must not
  // turn the watchdog off unnoticed.
  if (!Number.isFinite(seconds) || seconds < 0) {
    process.stderr.write(`[check] ignoring invalid idle-timeout "${raw}", using ${DEFAULT_MS / 1000}s\n`);
    return DEFAULT_MS;
  }
  return seconds * 1000;
})();
// Hang cap for the AUDIT step: kill it when it has not finished after this long. `pnpm audit`
// against a dead registry does not fail, it HANGS — no output, no exit, no error envelope — and the
// idle watchdog above deliberately leaves audit alone. Without a cap `check` waits forever, locally
// and in CI, which is worse than any failure. Ten minutes is deliberately generous: the longest
// REAL audit measured in nest-server took 4m11s (pnpm's own retry ladder during the npm advisory
// outage of 2026-09-04), so the cap fires on "never came back", never on "took a while". Ported
// from nest-server 11.40.0. Override with CHECK_AUDIT_TIMEOUT (seconds); 0 disables it.
const AUDIT_TIMEOUT_MS = (() => {
  const raw = process.env.CHECK_AUDIT_TIMEOUT;
  const DEFAULT_MS = 600 * 1000;
  if (raw === undefined || raw === "") return DEFAULT_MS;
  const seconds = Number(raw);
  if (seconds === 0) return 0; // explicit opt-out
  if (!Number.isFinite(seconds) || seconds < 0) {
    process.stderr.write(`[check] ignoring invalid audit-timeout "${raw}", using ${DEFAULT_MS / 1000}s\n`);
    return DEFAULT_MS;
  }
  return seconds * 1000;
})();
// Verbose streams raw output, so the in-place live view is disabled there.
const TTY = Boolean(process.stdout.isTTY) && !VERBOSE;

// ── tiny ANSI helpers ──────────────────────────────────────────────────────
const C = {
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
};
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const shortRel = (rel) => rel.replace(/^projects\//, "");

function fmtDuration(ms) {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s - m * 60)}s`;
}

// ── step classification ────────────────────────────────────────────────────
// Map a raw command from a `check` chain onto a stable kind + label so the
// report stays readable regardless of the underlying tool (oxfmt/oxlint/tsc/…).
function classify(cmd) {
  const c = cmd.toLowerCase();
  if (c.includes("vendor-freshness"))
    return { fatal: false, kind: "vendor", label: "vendor-freshness" };
  if (c.includes("audit")) return { fatal: true, kind: "audit", label: "audit" };
  if (c.includes("format:check") || c.includes("oxfmt") || c.includes("prettier"))
    return { fatal: true, kind: "format", label: "format" };
  if (c.includes("lint")) return { fatal: true, kind: "lint", label: "lint" };
  if (/(^|&|\s)(pnpm\s+)?test(:|\s|$)|vitest|jest|test:unit|test:ci/.test(c))
    return { fatal: true, kind: "test", label: "test" };
  if (c.includes("build") || c.includes("nuxt build") || c.includes("tsc"))
    return { fatal: true, kind: "build", label: "build" };
  if (c.includes("check-server-start") || c.includes("server-start"))
    return { fatal: true, kind: "server", label: "server-start" };
  // Verifies that every `node dist/….js` in package.json resolves after a build.
  // (In the CHAIN this step has to follow `build` — it reads `dist/`. Here the order
  // is only about match precedence, and no other branch matches its command.)
  if (c.includes("prod-scripts"))
    return { fatal: true, kind: "prod-scripts", label: "prod-scripts" };
  // `pnpm run check:unified-field-types` (nest-server 12.8.7+): every @UnifiedField whose type the SWC dev
  // start and the tsc build read differently. Matched on the script NAME, so the vendor-mode form the lt CLI
  // writes (`node ./bin/check-unified-field-types.js`) keeps the label too.
  if (c.includes("unified-field-types"))
    return { fatal: true, kind: "other", label: "unified-field-types" };
  return { fatal: true, kind: "other", label: cmd.length > 32 ? `${cmd.slice(0, 29)}…` : cmd };
}

// Rewrite a check-only format/lint command into its auto-fixing variant, so a
// `check` run repairs every fixable finding instead of only reporting it.
function toFixCommand(kind, cmd) {
  if (NO_FIX) return cmd;
  if (kind === "format") {
    if (/\bformat:check\b/.test(cmd)) return cmd.replace(/\bformat:check\b/, "format");
    if (/\boxfmt\b/.test(cmd)) return cmd.replace(/\s--check\b/, "");
    if (/\bprettier\b/.test(cmd)) return cmd.replace(/\s--check\b/, " --write");
    return cmd;
  }
  if (kind === "lint") {
    if (/\blint:fix\b/.test(cmd) || /--fix\b/.test(cmd)) return cmd;
    if (/\brun\s+lint\b/.test(cmd)) return cmd.replace(/\brun\s+lint\b/, "run lint:fix");
    // Plain --fix only. --fix-suggestions may change behaviour: the no-console
    // suggestion deletes every console.log in the linted files.
    if (/\boxlint\b/.test(cmd)) return cmd.replace(/\boxlint\b/, "oxlint --fix");
    return cmd;
  }
  return cmd;
}

// ── metric parsers ─────────────────────────────────────────────────────────
// A single test step may invoke vitest more than once (`test` is `vitest:unit && vitest`),
// emitting one summary block per run. Sum them all — reading only the first silently
// under-reports every later run, and the test count is the only visible evidence in the
// report that a suite ran at all.
function sumMatches(clean, re) {
  let total = null;
  for (const m of clean.matchAll(re)) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) total = (total ?? 0) + n;
  }
  return total;
}
export function parseVitest(out) {
  const clean = stripAnsi(out);
  const passed = sumMatches(clean, /Tests\s+(?:\d+\s+failed[^\n]*?)?(\d+)\s+passed/gi);
  const files = sumMatches(clean, /Test Files\s+(?:\d+\s+failed[^\n]*?)?(\d+)\s+passed/gi);
  const failed = sumMatches(clean, /Tests\s+(\d+)\s+failed/gi);
  // Only the summary line: vitest also prints `(2 tests | 2 skipped)` for a skipped file.
  const skipped = sumMatches(clean, /Tests\s+(?:\d+[^\n|]*\|\s*)*(\d+)\s+skipped/g);
  if (passed == null && files == null) return null;
  return {
    failed: failed ?? 0,
    files,
    passed,
    skipped: skipped ?? 0,
  };
}
// A skipped test did not run, so a green report names it instead of leaving it out.
export function testCountText({ passed, skipped }) {
  return `${passed} passed${skipped > 0 ? `${C.dim(" · ")}${C.yellow(`${skipped} skipped`)}` : ""}`;
}
function parseLint(out) {
  const clean = stripAnsi(out);
  const summary = clean.match(/Found\s+(\d+)\s+warnings?(?:\s+and\s+(\d+)\s+errors?)?/i);
  if (summary) return { errors: summary[2] ? Number(summary[2]) : 0, warnings: Number(summary[1]) };
  return {
    errors: (clean.match(/\berror\b/gi) || []).length,
    warnings: (clean.match(/\bwarning\b/g) || []).length,
  };
}

// ── audit (faithful: runs the project's OWN audit command) ──────────────────
const SEVERITIES = ["critical", "high", "moderate", "low", "info"];

/**
 * Decide whether an audit run counts as degraded infrastructure, and why.
 *
 * Pulled OUT of `runAudit()` on purpose: this decision is the whole safety property, and while it
 * lived inline it could only be observed by running a real audit against a real outage — so it was
 * effectively untestable, and the gap below went unnoticed.
 *
 * ORDER MATTERS, and the `code !== 0` branch must stay in front. A non-zero exit WITHOUT an
 * infrastructure signature is a real failure and has to keep blocking (`false` means "not
 * degraded", i.e. blocking). Folding the two branches into one `!counts` test would quietly turn
 * every genuine audit failure into a warning.
 *
 * The last branch is the one that was missing: exit 0 with nothing parseable. `counts` is null, so
 * the ambiguity probe in `runAudit()` is never entered — it needs a parsed report to be ambiguous
 * ABOUT — and the old expression only considered a non-zero exit, so the run fell through to "not
 * degraded" and printed `✓ audit 0`. A green tick with a literal zero, while the Vulnerabilities
 * section right below admitted "counts unavailable". The tick is the half that gets read.
 *
 * The probe cannot rescue this case either: a service that answers says nothing about a tally that
 * was never read. So it degrades directly instead of asking.
 */
export function resolveAuditDegradation({ code, counts, out, silentOutage }) {
  if (silentOutage) return "unreachable";
  if (code !== 0 && !counts) return isAuditEndpointUnavailable(out);
  if (code === 0 && !counts) return "unreadable";
  return false;
}

/**
 * One source for how a degraded audit is worded, in both places it is rendered — the live step line
 * and the Vulnerabilities section. They used to carry separate binary ternaries (`unreachable` or
 * else), so a third cause would silently have been reported as the second one.
 */
export function auditDegradedText(reason, { short }) {
  const cause =
    reason === "unreachable"
      ? short
        ? "the npm advisory endpoint is unreachable (timeout/5xx)"
        : "the npm advisory service was unreachable"
      : reason === "unreadable"
        ? "it exited 0 but produced no readable report, so nothing was actually checked"
        : reason === "hung"
          ? short
            ? `it did not finish within ${Math.round(AUDIT_TIMEOUT_MS / 1000)}s and was killed`
            : `it did not finish within ${Math.round(AUDIT_TIMEOUT_MS / 1000)}s and was killed; the registry never answered`
          : short
            ? "npm retired the audit endpoint pnpm uses"
            : "npm retired the endpoint pnpm uses";
  return short
    ? `could not run — ${cause}; not blocking`
    : `audit could not run (${cause}) — vulnerabilities NOT CHECKED`;
}

// Run the audit command exactly as the check chain defines it (same scope /
// --prod / --audit-level), only appending --json for the counts. The gate is
// the command's own exit code, so `check` blocks precisely when a bare
// `<auditCmd>` would — never with a narrower scope than the chain. (The old
// hardcoded `--prod` hid devDependency vulns for library packages.)
/**
 * Is an audit failure an INFRASTRUCTURE problem rather than a finding?
 *
 * Four families, all found the hard way (ported from nest-server, 2026-09-04):
 *
 *  - `retired`     — npm retired the legacy endpoint older pnpm calls. Waiting never fixes it;
 *                    it needs a pnpm upgrade.
 *  - `unreachable` — the working bulk endpoint timing out, 5xx-ing, or refusing the connection.
 *                    A later run fixes it.
 *  - `hung`        — the audit never came back and the hang cap (AUDIT_TIMEOUT_MS) killed it.
 *                    Recognised by the cap's own marker, because the killed process said nothing.
 *  - `unreadable`  — exit 0 with nothing parseable. Decided in `resolveAuditDegradation`, not
 *                    here, because there is no error envelope to match a signature against.
 *
 * They are reported separately BECAUSE the reader's next action differs; a single neutral
 * sentence would leave somebody waiting forever on `retired`.
 *
 * The auth guard comes FIRST, before the rule it is an exception to: a 4xx refusal is ACTIONABLE
 * (a token, a registry setting) and must stay fatal. A proxy that rejects the request while
 * QUOTING an upstream status — `403 Forbidden: upstream returned 503` — would otherwise match the
 * `5\d\d` signature on the quoted number, and a wrong credential would silently degrade to
 * "infrastructure, not blocking": the audit stops running for good and nobody is told why.
 */
export function isAuditEndpointUnavailable(out) {
  // Checked FIRST: the killed process wrote nothing of its own, so no other branch could match.
  if (/AUDIT_STEP_HUNG/.test(out)) return "hung";
  if (/ERR_PNPM_AUDIT_BAD_RESPONSE/.test(out) || (/\baudit\b/i.test(out) && /\bretired\b/i.test(out))) {
    return "retired";
  }
  let envelope;
  try {
    envelope = JSON.parse(out.slice(out.indexOf("{")))?.error;
  } catch {
    envelope = undefined;
  }
  if (envelope) {
    if (
      /\b(4\d\d)\b/.test(String(envelope.code ?? "")) ||
      /\bunauthor|\bforbidden\b|\bauthentication\b/i.test(String(envelope.message ?? ""))
    ) {
      return false;
    }
    const message = `${envelope.code ?? ""} ${envelope.message ?? ""}`;
    // 5xx is read from the `code` FIELD ALONE, never from the free text. Against the concatenated
    // string `\b5\d\d\b` matched any number 500–599 anywhere in the prose — including pnpm's own
    // progress line, `{"code":"pnpm","message":"audited 503 packages"}`, which turned a run that
    // had to BLOCK into a yellow warning. The word signatures below stay on the full text: they
    // are terms, not numbers, and do not collide with a package tally.
    const serverError = /^\s*5\d\d\s*$/.test(String(envelope.code ?? ""));
    if (
      serverError ||
      /\btimeout\b|\baborted\b|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN/i.test(message) ||
      /fetch failed|socket hang up|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/i.test(message)
    ) {
      return "unreachable";
    }
  }
  return false;
}

/**
 * Is a CLEAN audit result indistinguishable from a broken one?
 *
 * The worst shape a gate can take. With the advisory service unreachable, pnpm can exit **0** with
 * `advisories: {}` and every count at zero — byte-identical to a genuinely clean repo, and with no
 * error envelope, so the check above is never even consulted. The run then prints
 * `✓ audit  critical 0 · high 0 · …` and passes, locally and in CI, having verified nothing.
 * A hang is loud and a timeout is catchable; this reports SAFETY that was never established.
 *
 * Says only "ambiguous", never "broken" — the caller then asks the service itself. A run WITH
 * findings is never ambiguous: findings prove the service answered.
 */
function isAuditResultAmbiguous(parsed) {
  const advisories = parsed?.advisories;
  const raw = parsed?.metadata?.vulnerabilities;
  if (!advisories || !raw) return false;
  if (Object.keys(advisories).length > 0) return false;
  return SEVERITIES.every((severity) => !raw[severity]);
}

/**
 * The registry pnpm ACTUALLY audits against, and that registry's bulk advisory endpoint.
 *
 * The probe below is the only thing standing between a silent registry outage and a green check,
 * and a probe pointed at the wrong host answers confidently about a service nobody asked. This
 * file used to name `registry.npmjs.org` outright, which reproduces that failure one layer in:
 * behind a private registry or a proxy, pnpm fails against the configured one, npmjs.org answers,
 * and the ambiguity resolves to "clean".
 *
 * DUPLICATED, not imported, and kept byte-identical with the copy in
 * `scripts/check-overrides.mjs` — that guard is spawned ALONE in a temp directory by its spec, so
 * it cannot import a sibling. `tests/unit/shared-registry-resolution.spec.ts` asserts the two
 * marked blocks match, which is the only reason two copies are safe. The block keeps nest-server's
 * single-quote style for exactly that reason, although this file otherwise uses double quotes:
 * byte-identical means byte-identical, and `scripts/` is outside this repository's oxfmt chain.
 */
// >>> SHARED-WITH-CHECK-MJS (kept verbatim; see the note below)
function configuredRegistry() {
  // The probe must ask the registry the AUDIT used, so it reads the variable the audit reads.
  // Under pnpm 11 that is `pnpm_config_registry`; `npm_config_registry` is IGNORED by both
  // `pnpm audit` and `pnpm config get registry` — measured 2026-10-06 with pnpm 11.13.1:
  //
  //   pnpm_config_registry=http://127.0.0.1:9/ pnpm audit --json   {"error": … "fetch failed"}
  //   npm_config_registry=http://127.0.0.1:9/  pnpm audit --json   a normal report from npmjs.org
  //
  // An earlier version read `npm_config_registry` first, from a measurement taken on an older
  // pnpm. Under pnpm 11 that sends the probe to a registry the audit never talked to. The pnpm
  // spawn below would report `pnpm_config_registry` as well; reading it here saves the spawn
  // and keeps the answer independent of how a pnpm shim forwards the environment.
  const fromEnv = process.env.pnpm_config_registry ?? process.env.PNPM_CONFIG_REGISTRY;
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return fromEnv.trim();
  }
  try {
    // One command STRING, not an args array: pnpm is a .cmd/.ps1/.exe shim on Windows,
    // which Node has refused to spawn directly since 20.12 (CVE-2024-27980) — hence the
    // shell. Node then deprecates passing args ALONGSIDE it (DEP0190), because it just
    // concatenates them unescaped. Every token here is a literal, so we write the line
    // out and there is nothing to escape.
    return execFileSync('pnpm config get registry', {
      encoding: 'utf8',
      shell: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function advisoryBulkUrl(registry) {
  const fallback = 'https://registry.npmjs.org/';
  let base = typeof registry === 'string' ? registry.trim() : '';
  if (!/^https?:\/\//i.test(base)) {
    base = fallback;
  }
  return `${base.replace(/\/+$/, '')}/-/npm/v1/security/advisories/bulk`;
}
// <<< SHARED-WITH-CHECK-MJS

// Exported so the registry-resolution rule is testable without a network call: the probe below is
// the only thing between a silent registry outage and a green check, and a probe pointed at the
// wrong host answers confidently about a service nobody asked. Covered by
// `tests/unit/check-audit-guard.spec.ts`.
export { advisoryBulkUrl, configuredRegistry };

/** Ask the advisory service directly. Only reached for an ambiguous report, so it is nearly free. */
async function advisoryServiceReachable() {
  try {
    const response = await fetch(advisoryBulkUrl(configuredRegistry()), {
      body: "{}",
      headers: { "content-type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(8000),
    });
    return response.status < 500;
  } catch {
    return false;
  }
}

// Exported for tests/unit/check-audit-guard.spec.ts (the hang cap end to end).
export async function runAudit(auditCmd) {
  const cmd = /(^|\s)--json(\s|$)/.test(auditCmd) ? auditCmd : `${auditCmd} --json`;
  const { code, out } = await capture(cmd, ROOT, 0, AUDIT_TIMEOUT_MS);
  let counts = null;
  let ignored = 0;
  try {
    const parsed = JSON.parse(out.slice(out.indexOf("{")));
    // `metadata.vulnerabilities` is the RAW tally — pnpm deliberately leaves it
    // unfiltered so it can report "(N ignored)" separately. `advisories` is the
    // filtered set, i.e. what `auditConfig.ignoreGhsas` did NOT suppress.
    // Reporting the raw tally would print a green check next to "high 1", which
    // reads as an unaddressed finding and trains the reader to ignore the number.
    const raw = parsed?.metadata?.vulnerabilities ?? null;
    const advisories = Object.values(parsed?.advisories ?? {});
    if (raw) {
      counts = { critical: 0, high: 0, info: 0, low: 0, moderate: 0 };
      for (const advisory of advisories) {
        if (advisory?.severity in counts) {
          counts[advisory.severity] += 1;
        }
      }
      ignored = Math.max(0, SEVERITIES.reduce((n, s) => n + (raw[s] || 0), 0) - advisories.length);
    }
  } catch {
    /* fall through to raw reason */
  }

  // An all-zero report with exit 0 is either a clean tree or a silent outage, and the JSON cannot
  // tell them apart. Ask the service before printing a green tick that would assert safety nobody
  // established.
  let silentOutage = false;
  if (code === 0 && counts && SEVERITIES.every((severity) => !counts[severity])) {
    let parsedAgain;
    try {
      parsedAgain = JSON.parse(out.slice(out.indexOf("{")));
    } catch {
      parsedAgain = undefined;
    }
    if (isAuditResultAmbiguous(parsedAgain)) {
      silentOutage = !(await advisoryServiceReachable());
    }
  }

  const degradedReason = resolveAuditDegradation({ code, counts, out, silentOutage });
  const degraded = Boolean(degradedReason);
  const total = counts ? SEVERITIES.reduce((n, s) => n + (counts[s] || 0), 0) : 0;
  return {
    auditCmd,
    // Infrastructure is surfaced loudly but never blocks: it is not a finding, and no version bump
    // fixes it — blocking would paint every check red for an outage nobody can act on, which is
    // how people learn to ignore a red audit.
    blocking: code !== 0 && !degraded,
    counts,
    degraded,
    degradedReason,
    ignored,
    reason: counts ? null : out,
    total,
  };
}

// ── command runner ─────────────────────────────────────────────────────────
const RUNNING = new Set();

/**
 * Whether a number may become a kill target at all.
 *
 * A spawn that failed leaves `child.pid` undefined. On POSIX that only made `pgrep` and
 * `process.kill` throw, but on Windows it became `taskkill /PID undefined /T /F` — a kill
 * command built from a word that is not a pid. And the small numbers are not processes you
 * own: POSIX pid 1 is init/launchd, and 0 and -1 are the group and the kill(2) broadcast to
 * every process of the user (the shape that rebooted a Mac on 2026-09-23). Windows reserves
 * 0 (System Idle) and 4 (System). Nothing a check step spawns can have any of these pids.
 */
export function isKillablePid(pid, platform = process.platform) {
  return Number.isInteger(pid) && pid > (platform === "win32" ? 4 : 1);
}

/**
 * How to kill a process tree on this platform, or null when `pid` must not be touched.
 *
 * Windows has neither `pgrep` nor signals: `process.kill(pid, 'SIGTERM')` there ends the one
 * process and orphans its children, and `taskkill /T` alone was measured to leave the tree
 * running ("Die Beendigung dieses Prozesses muss erzwungen werden") with the port still held.
 * `/F` is what actually frees it, so the whole tree is force-killed in one call.
 *
 * The consequence is worth stating, because it is a behaviour difference and not an
 * implementation detail: on Windows there is no graceful stage. The SIGTERM call already
 * terminates, so a child's graceful-shutdown hook does not run — a server gets no chance to
 * close connections or flush. The SIGKILL escalation five seconds later then finds nothing.
 *
 * Split out as a pure function so both branches can be tested from either platform.
 */
export function killTreePlan(pid, signal, platform = process.platform) {
  if (!isKillablePid(pid, platform)) return null;
  return platform === "win32" ? { args: ["/PID", String(pid), "/T", "/F"], command: "taskkill" } : { signal };
}

/**
 * Kill `pid` and its whole process tree, with every effect injected.
 *
 * Injecting the platform alone is not enough: the effects would still run for real, against
 * this machine, with whatever pid the test chose. So all four are required and nothing
 * defaults — a test cannot reach a real `taskkill`, `pgrep` or `process.kill` by leaving one
 * out. `killTree` below is the only caller that passes the real ones.
 *
 * - `run(command, args)` executes the Windows plan.
 * - `childrenOf(pid)` returns the direct children of `pid` (POSIX).
 * - `signal(pid, sig)` delivers `sig` to `pid` (POSIX).
 *
 * POSIX order is leaves first, so a parent cannot respawn a child that was just killed, and
 * each pid is signalled at most once. Pids a lookup returns pass the same check as the root —
 * a stray 1 in `pgrep` output must not become a signal to init.
 */
export function killTreeWith(pid, sig, { childrenOf, platform, run, signal }) {
  for (const [name, fn] of Object.entries({ childrenOf, run, signal })) {
    if (typeof fn !== "function") throw new TypeError(`killTreeWith: \`${name}\` must be injected`);
  }
  if (typeof platform !== "string") throw new TypeError("killTreeWith: `platform` must be injected");
  const plan = killTreePlan(pid, sig, platform);
  if (!plan) return;
  if (plan.command) {
    try {
      run(plan.command, plan.args);
    } catch {
      /* already gone, or taskkill refused — nothing further to try */
    }
    return;
  }
  const seen = new Set();
  const order = [];
  const collect = (p) => {
    if (seen.has(p) || !isKillablePid(p, platform)) return;
    seen.add(p);
    let children = [];
    try {
      children = childrenOf(p);
    } catch {
      /* no children */
    }
    for (const c of children) collect(c);
    order.push(p);
  };
  collect(pid);
  for (const p of order) {
    try {
      signal(p, plan.signal);
    } catch {
      /* already gone */
    }
  }
}

/** Direct children of `pid` via `pgrep -P`; empty when there are none (pgrep exits 1). */
function pgrepChildren(pid) {
  const out = execFileSync("pgrep", ["-P", String(pid)], { stdio: ["ignore", "pipe", "ignore"] })
    .toString()
    .trim();
  return out ? out.split("\n").map(Number) : [];
}

// Best-effort kill of a child's whole process tree (sh → pnpm → vitest →
// fork workers). Killing only the direct child orphans the tree — exactly the
// zombie workers a deadlock leaves behind.
function killTree(child, signal = "SIGTERM") {
  killTreeWith(child.pid, signal, {
    childrenOf: pgrepChildren,
    platform: process.platform,
    run: (command, args) => execFileSync(command, args, { stdio: "ignore" }),
    signal: (pid, sig) => process.kill(pid, sig),
  });
}

// idleTimeoutMs > 0 arms the no-output watchdog for this child; 0 (the default)
// runs it unwatched. Only callers that KNOW the child streams progress (test
// steps) should pass a timeout — see runGroup.
// absoluteTimeoutMs > 0 kills the child once that much time has passed, output or not (the audit
// hang cap, see AUDIT_TIMEOUT_MS). Exported for tests/unit/check-audit-guard.spec.ts.
export function capture(cmd, cwd, idleTimeoutMs = 0, absoluteTimeoutMs = 0) {
  return new Promise((resolve) => {
    const child = spawn(cmd, { cwd, shell: true });
    RUNNING.add(child);
    let out = "";
    let idleTimer = null;
    let killTimer = null;
    let absoluteTimer = null;
    let watchdogHit = false;
    let absoluteHit = false;
    // Any output resets the watchdog — only complete silence for the full
    // window counts as wedged. Escalate to SIGKILL for processes that ignore
    // SIGTERM (deadlocked event loops usually still honor TERM, but be sure).
    const armWatchdog = () => {
      if (!idleTimeoutMs) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        watchdogHit = true;
        killTree(child);
        // Track the SIGKILL escalation so a child that honors SIGTERM and exits
        // within the grace window cancels it in done() — otherwise the stray
        // timer could SIGKILL an unrelated process that reused the freed PID.
        killTimer = setTimeout(() => killTree(child, "SIGKILL"), 5000);
        killTimer.unref();
      }, idleTimeoutMs);
    };
    const onData = (d) => {
      out += d;
      armWatchdog();
      if (VERBOSE) process.stdout.write(d);
    };
    armWatchdog();
    // A second, independent limit, and deliberately not the idle watchdog: that one only ever
    // watches test steps, because build / typecheck / audit buffer their output to the end and
    // silence there means nothing. This one fires on "never came back", whatever was printed.
    if (absoluteTimeoutMs) {
      absoluteTimer = setTimeout(() => {
        absoluteHit = true;
        killTree(child);
        killTimer = setTimeout(() => killTree(child, "SIGKILL"), 5000);
        killTimer.unref();
      }, absoluteTimeoutMs);
      absoluteTimer.unref();
    }
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const done = (code, extra) => {
      clearTimeout(idleTimer);
      clearTimeout(killTimer);
      clearTimeout(absoluteTimer);
      RUNNING.delete(child);
      if (absoluteHit) {
        // AUDIT_STEP_HUNG is the marker isAuditEndpointUnavailable() recognises as `hung`.
        const note =
          `[watchdog] step did not finish within ${Math.round(absoluteTimeoutMs / 1000)}s — ` +
          "process tree killed as hung. AUDIT_STEP_HUNG";
        return resolve({ code: 1, out: `${out}\n${note}` });
      }
      if (watchdogHit) {
        const note =
          `[watchdog] step produced no output for ${Math.round(idleTimeoutMs / 1000)}s — ` +
          "process tree killed as deadlocked. This is a hang (workers idle at 0% CPU), " +
          `not a slow run. Re-run the step directly to debug: \`${cmd}\``;
        return resolve({ code: 1, out: `${out}\n${note}` });
      }
      resolve({ code, out: extra ? `${out}\n${extra}` : out });
    };
    child.on("close", (code) => done(code ?? 1));
    child.on("error", (err) => done(1, err.message));
  });
}
function killAll() {
  for (const child of RUNNING) {
    try {
      killTree(child);
    } catch {
      /* already gone */
    }
  }
}

// ── live multi-line status (one line per running project) ────────────────────
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let liveCount = 0;
let frame = 0;
function drawLive(lines) {
  if (!TTY) return;
  if (liveCount > 0) process.stdout.write(`\x1b[${liveCount}A`);
  for (const l of lines) process.stdout.write(`\r\x1b[K${l}\n`);
  liveCount = lines.length;
}
function statusLines(order, states) {
  frame += 1;
  return order.map((rel) => {
    const s = states.get(rel);
    if (s.failed) return `${C.red("✗")} ${shortRel(rel).padEnd(5)} ${C.red(`${s.failed} FAILED`)}`;
    if (s.done)
      return `${C.green("✓")} ${shortRel(rel).padEnd(5)} ${C.dim(`done (${fmtDuration(s.total)})`)}`;
    const spin = C.cyan(FRAMES[frame % FRAMES.length]);
    const el = s.stepStart ? C.dim(` (${fmtDuration(Date.now() - s.stepStart)})`) : "";
    return `${spin} ${shortRel(rel).padEnd(5)} ${s.current || "queued"}${el}`;
  });
}

// ── project discovery + step grouping ────────────────────────────────────────
const IS_ORCHESTRATOR = (script) => !script || script.includes("check.mjs");

// Read the `packages:` globs from pnpm-workspace.yaml (monorepos). A simple
// value-list parse — enough for the globs lt projects use (e.g. `projects/*`).
function workspaceGlobs() {
  let text;
  try {
    text = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8");
  } catch {
    return [];
  }
  const globs = [];
  let inPackages = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*$/, "");
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      const m = line.match(/^\s*-\s*['"]?([^'"]+?)['"]?\s*$/);
      if (m) globs.push(m[1]);
      else if (line.trim() && !/^\s/.test(line)) break; // next top-level key
    }
  }
  return globs;
}

// Expand a workspace glob to concrete directories (handles `dir/*` and literals).
function expandGlob(glob) {
  if (glob.endsWith("/*")) {
    const base = glob.slice(0, -2);
    try {
      return readdirSync(join(ROOT, base), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(base, d.name));
    } catch {
      return [];
    }
  }
  return [glob];
}

function asProject(rel, check) {
  let pkg = {};
  try {
    pkg = JSON.parse(
      readFileSync(
        rel === "." ? join(ROOT, "package.json") : join(ROOT, rel, "package.json"),
        "utf8",
      ),
    );
  } catch {
    /* keep defaults */
  }
  return { check, dir: rel === "." ? ROOT : join(ROOT, rel), name: pkg.name || rel, rel };
}

// Workspace sub-projects and their real check chain; if there are none (a
// single-package repo), fall back to the root project — whose real chain lives
// in `check:raw`, because the root `check` is THIS wrapper.
//
// A member's `check` is frequently THIS wrapper too: the lt starters ship their
// own scripts/check.mjs so they also work standalone (`lt server create`), and
// `lt fullstack init` clones them verbatim into projects/*. Treating that as
// "no real chain" silently dropped EVERY member — the run then fell back to the
// root, whose chain is just `pnpm -r run check`, and reported the whole
// monorepo as one opaque step with "no test step / 0 passed" while the members'
// tests were in fact running, unseen. So resolve a member exactly like the root:
// wrapper `check` means the real chain lives in `check:raw`.
function realChain(pkg) {
  if (!IS_ORCHESTRATOR(pkg.scripts?.check)) return pkg.scripts?.check ?? null;
  return pkg.scripts?.["check:raw"] ?? null;
}

function discoverProjects() {
  const projects = [];
  for (const glob of workspaceGlobs()) {
    for (const rel of expandGlob(glob)) {
      let pkg;
      try {
        pkg = JSON.parse(readFileSync(join(ROOT, rel, "package.json"), "utf8"));
      } catch {
        continue;
      }
      const chain = realChain(pkg);
      if (chain) projects.push(asProject(rel, chain));
    }
  }
  const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const rootChain =
    root.scripts?.["check:raw"] ??
    (IS_ORCHESTRATOR(root.scripts?.check) ? null : root.scripts?.check);
  if (projects.length === 0) {
    if (rootChain) projects.push(asProject(".", rootChain));
  } else if (rootChain) {
    // With members present, the root's own chain must not be dropped: beyond
    // install/audit (hoisted later) and the member fan-out (replaced by the
    // member expansion above) it may carry root-ONLY steps — in the assembled
    // monorepo that is `check:workspace` / `check:pin`, which exist precisely
    // for the case where members are present. Strip the fan-out command and
    // keep whatever remains as a root project.
    const ownSteps = rootChain
      .split("&&")
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((c) => !/\bpnpm\s+(?:-r|--recursive)\b.*\brun\s+check\b/.test(c));
    if (ownSteps.length) projects.unshift(asProject(".", ownSteps.join(" && ")));
  }
  if (PROJECT_FILTERS.length)
    return projects.filter((p) =>
      PROJECT_FILTERS.some((f) => p.rel.includes(f) || p.name.includes(f)),
    );
  return projects;
}

// One group per project: its ordered, fix-mapped steps. The audit step is
// hoisted to a single workspace-level run; its EXACT command (scope + level +
// package manager) is captured so the run mirrors the chain's own audit.
function buildGroups(projects) {
  let auditCmd = null;
  const groups = projects.map((project) => {
    const steps = [];
    for (const raw of project.check
      .split("&&")
      .map((s) => s.trim())
      .filter(Boolean)) {
      const meta = classify(raw);
      if (meta.kind === "audit") {
        if (!auditCmd) auditCmd = raw;
        continue;
      }
      steps.push({ ...meta, cmd: toFixCommand(meta.kind, raw), cwd: project.dir });
    }
    return { project, steps };
  });
  return { auditCmd, groups };
}

// A child killed by a signal surfaces through the package manager as a
// "Command failed with exit code 143/137" line (SIGTERM/SIGKILL), NOT as a test
// assertion failure — and the outer shell then reports its own generic exit 1,
// so `code` alone never reveals it. Surface the signal so the reason isn't
// mistaken for a real failure: the usual cause is resource pressure (parallel
// checks/builds swapping the machine) or an external kill.
function signalExitHint(out) {
  const clean = stripAnsi(out);
  // The watchdog also kills via SIGTERM, so pnpm's "exit code 143" ends up in
  // the output — but that path already carries its own [watchdog] note with the
  // correct (deadlock) diagnosis. Don't stack a contradictory "external kill"
  // hint on top of it.
  if (/\[watchdog\]/.test(clean)) return null;
  // Match the package manager's OWN failure line, not an arbitrary "exit code
  // 143" a test happens to log, so a real assertion failure isn't mislabeled.
  const m = clean.match(/Command failed with exit code (137|143)\b/);
  if (!m) return null;
  const sig = m[1] === "143" ? "SIGTERM" : "SIGKILL";
  return (
    `[check] step ended via ${sig} (exit ${m[1]}) — the process was killed, not an assertion failure. ` +
    "Usual cause: resource pressure (parallel checks/builds swapping) or an external kill. " +
    "Re-run this project's check alone to confirm."
  );
}

// ── per-project runner ───────────────────────────────────────────────────────
// Runs a group's steps in order, recording results + live state. Stops early
// when another project already failed (abort.hit).
async function runGroup(group, states, results, abort) {
  const rel = group.project.rel;
  const st = states.get(rel);
  const startedAt = Date.now();
  for (const step of group.steps) {
    if (abort.hit) return;
    st.current = step.label;
    st.stepStart = Date.now();
    if (!TTY) process.stdout.write(`  ${C.dim("→")} ${shortRel(rel)} · ${step.label}\n`);
    // Watchdog only on test steps (see IDLE_TIMEOUT_MS): a test runner streams
    // output continuously, so prolonged silence == deadlocked workers. Other
    // steps buffer their output and must run unwatched.
    const { code, out } = await capture(step.cmd, step.cwd, step.kind === "test" ? IDLE_TIMEOUT_MS : 0);
    const dur = Date.now() - st.stepStart;
    const r = { dur, kind: step.kind, label: step.label, project: rel };
    if (step.kind === "test") r.tests = parseVitest(out);
    if (step.kind === "lint") r.lint = parseLint(out);
    results.push(r);
    if (code !== 0 && step.fatal) {
      st.failed = step.label;
      if (!abort.hit) {
        abort.hit = true;
        const hint = signalExitHint(out);
        abort.failure = {
          out: hint ? `${out}\n${hint}` : out,
          project: rel,
          step: `${shortRel(rel)} · ${step.label}`,
        };
        killAll();
      }
      return;
    }
    if (!TTY)
      process.stdout.write(
        `  ${C.green("✓")} ${shortRel(rel)} · ${step.label}${metricSuffix(r)} ${C.dim(`(${fmtDuration(dur)})`)}\n`,
      );
  }
  st.done = true;
  st.total = Date.now() - startedAt;
}

// ── dependency-tree self-heal ────────────────────────────────────────────────
// A `pnpm install --prod` inside the project (e.g. while trying out the
// Dockerfile's production-prune line) deletes every devDependency from
// node_modules AND records that mode in node_modules/.modules.yaml. pnpm then
// considers the pruned tree complete: a plain `pnpm install` — including the
// auto-install pnpm runs in front of `pnpm run check` — answers "Already up to
// date" and restores nothing. The run then dies on `oxfmt: command not found`
// with no hint at the real cause. Detect that state and repair it up front.
//
// Costs one file read on the happy path and stays silent there. A missing
// .modules.yaml (no node_modules yet, or a non-pnpm install) is not our case:
// a regular install follows and brings the full tree.
function healPrunedDevDependencies() {
  const modulesYaml = join(ROOT, "node_modules", ".modules.yaml");
  const isPruned = () => {
    if (!existsSync(modulesYaml)) return false;
    try {
      // pnpm writes the `included` map as inline JSON or as a YAML block, so
      // match both. The key occurs nowhere else in the file — no parser needed.
      return /"?devDependencies"?\s*:\s*false/.test(readFileSync(modulesYaml, "utf8"));
    } catch {
      return false;
    }
  };
  if (!isPruned()) return;

  console.log(
    C.yellow("node_modules carries production dependencies only (pruned by a `--prod` install)."),
  );
  console.log(C.dim("Restoring devDependencies — pnpm reports this tree as up to date.\n"));

  const repair = "pnpm install --prod=false";
  try {
    execSync(repair, { cwd: ROOT, stdio: VERBOSE ? "inherit" : "ignore" });
  } catch {
    /* fall through to the verification below — it owns the error message */
  }
  // Verify rather than trust the exit code: an install that succeeds but leaves
  // the tree pruned would otherwise fail later as a confusing "command not found".
  if (isPruned()) {
    console.error(C.red(`Could not restore devDependencies. Run \`${repair}\` manually.`));
    process.exit(1);
  }
  console.log(C.green("devDependencies restored.\n"));
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  const started = Date.now();
  healPrunedDevDependencies();
  const projects = discoverProjects();
  if (projects.length === 0) {
    console.error(C.red("No workspace projects with a `check` script found."));
    process.exit(1);
  }
  const { auditCmd, groups } = buildGroups(projects);
  const stepCount = groups.reduce((n, g) => n + g.steps.length, 0) + (auditCmd ? 1 : 0);
  const mode = SEQUENTIAL ? "sequential" : "parallel";
  const pkgName = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).name;

  console.log(C.bold(`\nRunning checks for ${C.cyan(pkgName)}`));
  console.log(
    C.dim(
      `${projects.length} project(s) · ${stepCount} steps · ${mode} · audit: ${auditCmd ?? "none"}` +
        `${NO_FIX ? "" : " · auto-fix format+lint"}` +
        ` · watchdog: ${IDLE_TIMEOUT_MS ? `${fmtDuration(IDLE_TIMEOUT_MS)} (tests)` : "off"}` +
        `${VERBOSE ? " · verbose" : ""}\n`,
    ),
  );

  const results = [];

  // Step 0 — single workspace audit (blocking gate, runs before the fan-out).
  // Mirrors the chain's own audit command (scope/level/PM); skipped only when
  // the chain has no audit step.
  if (auditCmd) {
    const t = Date.now();
    if (!TTY) process.stdout.write(`  ${C.dim("→")} audit\n`);
    else drawLive([`${C.cyan(FRAMES[0])} audit`]);
    const audit = await runAudit(auditCmd);
    const dur = Date.now() - t;
    if (audit.blocking) {
      liveCount = 0; // the failure line must survive — nothing may overwrite it
      const summary = audit.counts
        ? `${audit.total} vuln (${renderVulnLine(audit.counts, audit.ignored)})`
        : "failed";
      console.log(`${C.red("✗")} audit  ${C.red(summary)} ${C.dim(`(${fmtDuration(dur)})`)}`);
      return fail(
        `audit (${auditCmd})`,
        audit.counts ? renderVulnLine(audit.counts, audit.ignored) : audit.reason,
        started,
      );
    }
    if (audit.degraded) {
      liveCount = 0;
      console.log(
        `${C.yellow("⚠")} audit  ${C.yellow(
          auditDegradedText(audit.degradedReason, { short: true }),
        )} ${C.dim(`(${fmtDuration(dur)})`)}`,
      );
    }
    // A degraded run already printed its own ⚠ line above. Printing a green tick after it — with
    // an all-zero tally, which is the shape a healthy clean repo produces — would put "✓ audit 0"
    // directly under "could not run", and the tick is what a reader scanning the log takes away.
    if (!TTY && !audit.degraded) {
      process.stdout.write(
        `  ${C.green("✓")} audit  ${audit.counts ? renderVulnLine(audit.counts, audit.ignored) : C.dim("0")} ${C.dim(`(${fmtDuration(dur)})`)}\n`,
      );
    }
    // TTY success: NO permanent line — the live status view overwrites the audit
    // row (like every other step); the result lands in the report twice: the
    // Steps list (entry below) and the Vulnerabilities section.
    results.push({ audit, kind: "audit" });
    // `warn` so the Steps summary does not contradict the ⚠ above it. Without it the summary
    // printed a green tick for a run that never checked anything — the same false green this
    // degraded path exists to prevent, reproduced in the one block people scan first.
    results.push({ dur, kind: "step", label: "audit", project: ".", warn: audit.degraded });
  }

  // Per-project steps — parallel by default, serial with --sequential.
  const order = groups.map((g) => g.project.rel);
  const states = new Map(order.map((rel) => [rel, { current: "queued" }]));
  const abort = { failure: null, hit: false };
  const ticker = TTY ? setInterval(() => drawLive(statusLines(order, states)), 80) : null;
  if (TTY) drawLive(statusLines(order, states));

  if (SEQUENTIAL) {
    for (const g of groups) {
      await runGroup(g, states, results, abort);
      if (abort.hit) break;
    }
  } else {
    await Promise.all(groups.map((g) => runGroup(g, states, results, abort)));
  }

  if (ticker) clearInterval(ticker);
  if (TTY) drawLive(statusLines(order, states)); // final frame

  if (abort.hit) return fail(abort.failure.step, abort.failure.out, started);

  report(started, results);
  process.exit(0);
}

// ── rendering helpers ─────────────────────────────────────────────────────────
function renderVulnLine(counts, ignored = 0) {
  const line = SEVERITIES.map((s) => {
    const n = counts[s] || 0;
    const txt = `${s} ${n}`;
    if (n > 0 && (s === "critical" || s === "high")) return C.red(txt);
    return n > 0 ? C.yellow(txt) : C.dim(txt);
  }).join(C.dim(" · "));
  // Never hide a suppression: a silently filtered advisory is indistinguishable
  // from one that never existed, which is exactly what makes `ignoreGhsas` risky.
  return ignored > 0 ? `${line}${C.dim(" · ")}${C.yellow(`${ignored} ignored`)}` : line;
}

function metricSuffix(r) {
  if (r.kind === "test" && r.tests?.passed != null) {
    const failed = r.tests.failed ? C.red(` / ${r.tests.failed} failed`) : "";
    const skipped = r.tests.skipped ? C.yellow(` / ${r.tests.skipped} skipped`) : "";
    return `  ${C.dim(`${r.tests.passed} passed${r.tests.files != null ? ` / ${r.tests.files} files` : ""}`)}${skipped}${failed}`;
  }
  if (r.kind === "lint" && r.lint) {
    return r.lint.warnings > 0
      ? `  ${C.yellow(`${r.lint.warnings} warning${r.lint.warnings === 1 ? "" : "s"}`)}`
      : `  ${C.dim("clean")}`;
  }
  return "";
}

function fail(stepLabel, reason, started) {
  console.log(`\n${C.red(`──── reason · ${stepLabel} ────`)}`);
  console.log(stripAnsi(String(reason)).trimEnd().split("\n").slice(-40).join("\n"));
  console.log(C.red("────────────────────────────────────────\n"));
  console.log(
    C.bold(
      C.red(`✗ Check FAILED at step "${stepLabel}" after ${fmtDuration(Date.now() - started)}.`),
    ),
  );
  console.log(C.dim("Re-run with --verbose for the full output of every step."));
  process.exit(1);
}

function report(started, results) {
  const audit = results.find((r) => r.kind === "audit")?.audit;
  const tests = results.filter((r) => r.kind === "test");
  const unit = tests.find((r) => r.project?.includes("app"))?.tests;
  const api = tests.find((r) => r.project?.includes("api"))?.tests;
  const totalPassed = tests.reduce((n, r) => n + (r.tests?.passed || 0), 0);
  const totalSkipped = tests.reduce((n, r) => n + (r.tests?.skipped || 0), 0);

  const bar = "═".repeat(52);
  console.log(`\n${C.green(bar)}`);
  console.log(
    C.bold(`  ${C.green("✓ Check PASSED")}  ${C.dim(`(${fmtDuration(Date.now() - started)})`)}`),
  );
  console.log(C.green(bar));

  console.log(`\n${C.bold("Steps")}`);
  const steps = results.filter((x) => x.kind !== "audit");
  // A step that degraded is not a pass. Same reasoning as the Vulnerabilities section: the marker
  // is what a reader scanning the summary takes away, so it has to agree with the detail above.
  const stepMark = (r) => (r.warn ? C.yellow("⚠") : C.green("✓"));
  // Group by project when more than one is involved: workspace-level steps
  // (hoisted install/audit, root-only checks) under "monorepo", then one block
  // per member. Steps within a project run sequentially, so per-group order is
  // chain order. A single-project run keeps the flat list — a header is noise.
  const stepGroups = [...new Set(steps.map((r) => r.project))].sort((a, b) =>
    a === "." ? -1 : b === "." ? 1 : shortRel(a).localeCompare(shortRel(b)),
  );
  if (stepGroups.length > 1) {
    for (const project of stepGroups) {
      console.log(`  ${C.bold(project === "." ? "monorepo" : shortRel(project))}`);
      for (const r of steps.filter((x) => x.project === project)) {
        console.log(
          `    ${stepMark(r)} ${r.label.padEnd(24)}${metricSuffix(r) || "  "} ${C.dim(`(${fmtDuration(r.dur)})`)}`,
        );
      }
    }
  } else {
    for (const r of steps) {
      console.log(
        `  ${stepMark(r)} ${`${shortRel(r.project)} · ${r.label}`.padEnd(26)}${metricSuffix(r) || "  "} ${C.dim(`(${fmtDuration(r.dur)})`)}`,
      );
    }
  }

  console.log(
    `\n${C.bold("Vulnerabilities")} ${C.dim(audit ? `(${audit.auditCmd})` : "(no audit step)")}`,
  );
  // A degraded run must NOT render as a clean tally here. `counts` is all-zero in exactly the
  // shape a healthy clean repo produces, so printing it would assert "no vulnerabilities" for a
  // run that never reached the service — the failure this whole degraded path exists to prevent,
  // reproduced one line further down the report where people actually look.
  console.log(
    `  ${
      audit?.degraded
        ? C.yellow(auditDegradedText(audit.degradedReason, { short: false }))
        : audit?.counts
          ? renderVulnLine(audit.counts, audit.ignored)
          : C.dim(audit ? "counts unavailable" : "—")
    }`,
  );

  console.log(`\n${C.bold("Tests")}`);
  if (unit || api) {
    // Monorepo with app and/or api projects → the canonical area breakdown.
    console.log(
      `  ${"Unit (app)".padEnd(18)}${unit?.passed != null ? testCountText(unit) : C.dim("—")}`,
    );
    console.log(
      `  ${"API (api)".padEnd(18)}${api?.passed != null ? testCountText(api) : C.dim("—")}`,
    );
    console.log(`  ${"Playwright".padEnd(18)}${C.dim("— (run via `lt dev test` / CI)")}`);
  } else {
    // Single-package repo → one line per test-bearing project.
    for (const r of tests)
      console.log(
        `  ${shortRel(r.project).padEnd(18)}${r.tests?.passed != null ? testCountText(r.tests) : C.dim("—")}`,
      );
    if (tests.length === 0) console.log(`  ${C.dim("no test step")}`);
  }
  console.log(`  ${C.bold("Total".padEnd(18))}${C.bold(testCountText({ passed: totalPassed, skipped: totalSkipped }))}`);

  console.log(`\n${C.green("All checks passed.")}\n`);
}

// Run only when invoked as the CLI (`node scripts/check.mjs`). Without this gate,
// merely IMPORTING this module — which a unit test wanting to assert one of its pure
// helpers would do — kicks off a full check run as a side effect: the suite then
// installs, builds and boots a server instead of returning, and in CI that is a
// timeout with no diagnosis. Kept in sync with the nuxt-base-template copy.
function isCliEntry() {
  const entry = process.argv[1];
  // No argv[1] means node was started WITHOUT a script path (`node -e "…"`, which is
  // how a test imports this module). That is not a "cannot tell" — `node
  // scripts/check.mjs` always sets argv[1] — so it is safe to answer "not the entry".
  // Exiting here instead would kill every legitimate importer, including a test
  // runner, which is a worse failure than the theoretical wrapper it would protect.
  if (!entry) return false;
  try {
    // `realpathSync` on both sides so a symlinked entry still matches.
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch (err) {
    // "Cannot tell" must never be reported as "everything passed".
    process.stderr.write(
      `[check] cannot resolve the CLI entry (${err?.code || err}) — refusing to report success\n`,
    );
    process.exit(1);
  }
}

if (isCliEntry()) {
  main().catch((err) => {
    console.error(C.red(`\ncheck.mjs crashed: ${err?.stack || err}`));
    process.exit(1);
  });
}
