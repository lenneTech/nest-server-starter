/**
 * Unit test for docker/postgres/initdb/10-roles.sh, the script that creates the owner and the application role of
 * PostgreSQL (docker-compose.yml, CI, and a deployment that mounts it).
 *
 * The passwords of the two roles have no default, and a deployment (POSTGRES_TEST_RIGHTS=false) refuses the public
 * dummy passwords of docker-compose.yml. Before, the script fell back to those dummies, and a deployment that followed
 * the README (which named only POSTGRES_TEST_RIGHTS=false) created its owner role with a password published on GitHub:
 * whoever reached the database port owned every table, row-level security included.
 *
 * `psql` is replaced by a stub on PATH that records its arguments and its input, so no PostgreSQL is needed.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = join(process.cwd(), 'docker', 'postgres', 'initdb', '10-roles.sh');

/** The passwords docker-compose.yml sets (LOCAL_POSTGRES in src/config.env.ts) */
const LOCAL = { POSTGRES_APP_PASSWORD: 'nest-app-secret', POSTGRES_OWNER_PASSWORD: 'nest-owner-secret' };
const OWN = { POSTGRES_APP_PASSWORD: 'deployment-app-pw', POSTGRES_OWNER_PASSWORD: 'deployment-owner-pw' };

describe('docker/postgres/initdb/10-roles.sh', () => {
  let binDir: string;
  let log: string;

  beforeEach(() => {
    binDir = mkdtempSync(join(tmpdir(), 'roles-script-'));
    log = join(binDir, 'psql.log');
    const stub = join(binDir, 'psql');
    writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncat >> "${log}"\n`);
    chmodSync(stub, 0o755);
  });

  afterEach(() => {
    rmSync(binDir, { force: true, recursive: true });
  });

  /** Runs the script; returns its exit status and stderr. Every variable it reads is pinned, none comes from the shell. */
  function run(env: Record<string, string>): { status: number; stderr: string } {
    try {
      execFileSync('sh', [SCRIPT], {
        encoding: 'utf-8',
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          POSTGRES_DB: 'postgres',
          POSTGRES_USER: 'postgres',
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stderr: '' };
    } catch (e) {
      const error = e as { status?: number; stderr?: string };
      return { status: error.status ?? 1, stderr: error.stderr ?? '' };
    }
  }

  function psqlCalls(): string {
    return existsSync(log) ? readFileSync(log, 'utf-8') : '';
  }

  it('refuses to run without the owner password', () => {
    const { status, stderr } = run({ POSTGRES_APP_PASSWORD: OWN.POSTGRES_APP_PASSWORD });
    expect(status).not.toBe(0);
    expect(stderr).toContain('POSTGRES_OWNER_PASSWORD');
    expect(psqlCalls()).toBe('');
  });

  it('refuses to run without the application password', () => {
    const { status, stderr } = run({ POSTGRES_OWNER_PASSWORD: OWN.POSTGRES_OWNER_PASSWORD });
    expect(status).not.toBe(0);
    expect(stderr).toContain('POSTGRES_APP_PASSWORD');
    expect(psqlCalls()).toBe('');
  });

  it.each([
    ['the owner', { ...OWN, POSTGRES_OWNER_PASSWORD: LOCAL.POSTGRES_OWNER_PASSWORD }],
    ['the application role', { ...OWN, POSTGRES_APP_PASSWORD: LOCAL.POSTGRES_APP_PASSWORD }],
  ])('a deployment refuses the public dummy password of %s', (_role, passwords) => {
    const { status, stderr } = run({ ...passwords, POSTGRES_TEST_RIGHTS: 'false' });
    expect(status).not.toBe(0);
    expect(stderr).toContain('dummy passwords');
    expect(psqlCalls()).toBe('');
  });

  it('a deployment with passwords of its own creates both roles without test rights', () => {
    expect(run({ ...OWN, POSTGRES_TEST_RIGHTS: 'false' }).status).toBe(0);
    const calls = psqlCalls();
    expect(calls).toContain('owner_password=deployment-owner-pw');
    expect(calls).toContain('app_password=deployment-app-pw');
    expect(calls).toContain('owner_createdb=NOCREATEDB');
    expect(calls).not.toContain('pg_signal_backend');
  });

  it('development and CI keep the passwords of docker-compose.yml, with test rights', () => {
    expect(run(LOCAL).status).toBe(0);
    const calls = psqlCalls();
    expect(calls).toContain('owner_password=nest-owner-secret');
    expect(calls).toContain('owner_createdb=CREATEDB');
    expect(calls).toContain('pg_signal_backend');
  });
});
