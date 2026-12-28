/**
 * Static config check: when BASE_URL is set (the case under `lt dev up`),
 * the `local`/`e2e`/`ci` baseline must enable `crossSubDomainCookies` so
 * Better Auth shares cookies between `https://api.<slug>.localhost` and
 * `https://<slug>.localhost`. Without this, sessions created by API
 * sign-in are not seen by the App in the same browser.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  FRAMEWORK_SECRET_FIELDS,
  type IServerOptions,
  isBetterAuthJwtEnabled,
  isConfigEndpointEnabled,
  isSwaggerEnabled,
  redactSecrets,
  resolveSystemSetupHttpInit,
} from '@lenne.tech/nest-server';
import { ConsoleLogger, Logger, type LogLevel } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** The object form of `betterAuth` (`true` / `false` carry no options), so a test reads its fields typed. */
function betterAuthObject(
  options?: Partial<IServerOptions>,
): Exclude<IServerOptions['betterAuth'], boolean> | undefined {
  const betterAuth = options?.betterAuth;
  return typeof betterAuth === 'object' ? betterAuth : undefined;
}

describe('config.env.ts — cross-subdomain cookies', () => {
  const ORIG_BASE_URL = process.env.BASE_URL;
  const ORIG_NODE_ENV = process.env.NODE_ENV;

  beforeEach(() => {
    delete process.env.BASE_URL;
    delete process.env.APP_URL;
    process.env.NODE_ENV = 'local';
    vi.resetModules();
    // `getEnvironmentConfig()` runs at module scope in config.env.ts and prints three
    // `console.info` lines ("Configured for: …", "NEST_SERVER_CONFIG used from .env",
    // "Environment object … integrated"). With `vi.resetModules()` + a re-import per test that
    // is 38 x 3 = 114 writes from THIS FILE ALONE — every other spec in the suite emits zero.
    //
    // Two reasons to silence them here rather than anywhere else:
    //
    // 1. Noise. 114 lines in every green run is output nobody reads, which is how a line that
    //    matters gets skipped.
    // 2. Every one of them is forwarded to the main thread as an `onUserConsoleLog` RPC, and at
    //    worker teardown vitest REJECTS whatever is still in flight instead of awaiting it —
    //    `EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was pending`, which
    //    fails the whole run with every test green. See vitest-e2e.config.ts for the mechanism.
    //
    // Scoped to this file on purpose. `disableConsoleIntercept` would close the race for the
    // suite but surface all 114 lines; a global console mock in a setup file would blind every
    // other spec's diagnostics. This removes the writes at their source: 114 -> 0, and no other
    // test loses anything.
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    if (ORIG_BASE_URL) process.env.BASE_URL = ORIG_BASE_URL;
    else delete process.env.BASE_URL;
    if (ORIG_NODE_ENV) process.env.NODE_ENV = ORIG_NODE_ENV;
  });

  it('does NOT enable crossSubDomainCookies without BASE_URL (classic localhost dev)', async () => {
    const { config } = await import('./config.env.js');
    const ba = betterAuthObject(config.local);
    expect(ba?.crossSubDomainCookies).toBeUndefined();
  });

  it('enables crossSubDomainCookies when BASE_URL is set (lt dev mode)', async () => {
    process.env.BASE_URL = 'https://api.crm.localhost';
    const { config } = await import('./config.env.js');
    const ba = betterAuthObject(config.local);
    expect(ba?.crossSubDomainCookies).toBe(true);
  });

  it('does NOT enable crossSubDomainCookies when BASE_URL is the Vite asset path "/"', async () => {
    process.env.BASE_URL = '/';
    const { config } = await import('./config.env.js');
    const ba = betterAuthObject(config.local);
    expect(ba?.crossSubDomainCookies).toBeUndefined();
  });
});

/**
 * SMTP transport security — port/TLS pairing
 *
 * `secure: true` means "open the connection with TLS immediately", which is what
 * port 465 does. Port 587 opens in plaintext and upgrades via STARTTLS, so pairing
 * it with `secure: true` makes nodemailer send a TLS ClientHello at a server that
 * answers with an SMTP greeting — OpenSSL reports `wrong version number` and every
 * send fails.
 *
 * The old default paired exactly those two, so any deployment that did not set
 * SMTP_SECURE=false had a mail transport that could not connect. It stayed
 * invisible because auth mail is sent fire-and-forget: the API answers 200 and the
 * failure only reaches the log. Found in a project whose whole password-reset flow
 * was dead for this reason — which is why the wiring is asserted here rather than
 * left to review.
 *
 * These read the RESOLVED config instead of re-implementing `resolveSmtpSecure()`.
 * A copy of the logic would keep passing after the wiring changes or the helper is
 * bypassed, which is exactly the failure this guards against.
 */
describe('config.env.ts — SMTP transport security', () => {
  const ORIGINAL_PORT = process.env.SMTP_PORT;
  const ORIGINAL_SECURE = process.env.SMTP_SECURE;
  const ORIGINAL_REQUIRE_TLS = process.env.SMTP_REQUIRE_TLS;

  async function loadSmtp(env: { SMTP_PORT?: string; SMTP_REQUIRE_TLS?: string; SMTP_SECURE?: string }) {
    vi.resetModules();
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_SECURE;
    delete process.env.SMTP_REQUIRE_TLS;
    if (env.SMTP_PORT !== undefined) process.env.SMTP_PORT = env.SMTP_PORT;
    if (env.SMTP_SECURE !== undefined) process.env.SMTP_SECURE = env.SMTP_SECURE;
    if (env.SMTP_REQUIRE_TLS !== undefined) process.env.SMTP_REQUIRE_TLS = env.SMTP_REQUIRE_TLS;
    process.env.NODE_ENV = 'local';
    const { config } = await import('./config.env.js');
    return config.production?.email?.smtp as { port?: number; requireTLS?: boolean; secure?: boolean } | undefined;
  }

  afterEach(() => {
    if (ORIGINAL_PORT === undefined) delete process.env.SMTP_PORT;
    else process.env.SMTP_PORT = ORIGINAL_PORT;
    if (ORIGINAL_SECURE === undefined) delete process.env.SMTP_SECURE;
    else process.env.SMTP_SECURE = ORIGINAL_SECURE;
    if (ORIGINAL_REQUIRE_TLS === undefined) delete process.env.SMTP_REQUIRE_TLS;
    else process.env.SMTP_REQUIRE_TLS = ORIGINAL_REQUIRE_TLS;
    vi.resetModules();
  });

  it('does not use implicit TLS on the default port', async () => {
    // The exact defect: neither variable set, port falls back to 587.
    const smtp = await loadSmtp({});
    expect(smtp?.port).toBe(587);
    expect(smtp?.secure).toBe(false);
  });

  it('uses implicit TLS on port 465', async () => {
    expect((await loadSmtp({ SMTP_PORT: '465' }))?.secure).toBe(true);
  });

  it('lets SMTP_SECURE override the port-derived default in both directions', async () => {
    // An override that cannot override is not one — a host may serve implicit TLS
    // on a non-standard port. The broken pairing therefore stays REACHABLE, but only
    // through an explicit contradiction; it can no longer arrive from the default.
    expect((await loadSmtp({ SMTP_PORT: '587', SMTP_SECURE: 'true' }))?.secure).toBe(true);
    expect((await loadSmtp({ SMTP_PORT: '465', SMTP_SECURE: 'false' }))?.secure).toBe(false);
  });

  it('accepts the canonical spellings case- and whitespace-insensitively', async () => {
    expect((await loadSmtp({ SMTP_PORT: '587', SMTP_SECURE: 'TRUE' }))?.secure).toBe(true);
    expect((await loadSmtp({ SMTP_PORT: '587', SMTP_SECURE: ' true ' }))?.secure).toBe(true);
    expect((await loadSmtp({ SMTP_PORT: '465', SMTP_SECURE: 'FALSE' }))?.secure).toBe(false);
  });

  it('forces STARTTLS instead of leaving the upgrade to the server', async () => {
    // `secure: false` alone is OPPORTUNISTIC: nodemailer upgrades only when the server
    // advertises STARTTLS in its EHLO reply (smtp-connection:1506). Strip that line in
    // transit and the session stays plaintext — SMTP credentials and any auth link
    // included — while nothing fails.
    expect((await loadSmtp({}))?.requireTLS).toBe(true);
    expect((await loadSmtp({ SMTP_PORT: '465' }))?.requireTLS).toBe(true);
  });

  it('only disables STARTTLS enforcement on an explicit "false"', async () => {
    // Asymmetric to `secure` on purpose: there either answer is defensible, here one
    // is safe and the other is not, so a typo must keep the protection.
    expect((await loadSmtp({ SMTP_REQUIRE_TLS: 'false' }))?.requireTLS).toBe(false);
    for (const value of ['fasle', 'no', '0', 'true', '']) {
      expect((await loadSmtp({ SMTP_REQUIRE_TLS: value }))?.requireTLS).toBe(true);
    }
  });

  it('never produces an impossible pairing except from an explicit contradiction', async () => {
    // The property that matters, over the whole input space rather than a few
    // examples: implicit TLS on 587 and plaintext on 465 are unreachable unless
    // someone writes 'true'/'false' out. Honouring `1`/`yes` would break exactly
    // that on 587 while changing nothing on 465.
    for (const value of [undefined, '', '1', 'yes', 'on', '0', 'no', 'off', 'ja', '2']) {
      expect((await loadSmtp({ SMTP_PORT: '587', SMTP_SECURE: value }))?.secure).toBe(false);
      expect((await loadSmtp({ SMTP_PORT: '465', SMTP_SECURE: value }))?.secure).toBe(true);
    }
  });
});

/**
 * The fail-fast contract for deployed envs (`develop` → `test` → `production`): a missing required
 * `NSC__*` var must stop the server at startup, naming every missing var; local envs must run
 * without any of them. See `REQUIRED_DEPLOYED_ENV_VARS` in config.env.ts.
 *
 * This replaces `scripts/check-envs.sh`, which booted a server per NODE_ENV to check the same thing
 * and could not pass anywhere: its start pattern kept the "startet" typo after main.ts was fixed,
 * and its Phase 2 fixture was git-ignored and never committed. Checked at import, the contract
 * runs in every `pnpm test`, in milliseconds, on every platform.
 *
 * The environment is fully controlled: every inherited `NSC__*` var is removed (`lt dev up` sets
 * `NSC__MONGOOSE__URI`, for one), and the config is imported from an empty working directory. Both
 * config.env.ts and nest-server's getEnvironmentConfig() call `dotenv.config()`, which reads `.env`
 * from the cwd — a developer's `.env` would otherwise fill in what the test left out. (Stubbing
 * `dotenv` was tried and does not work: the second call is a plain require() inside node_modules.)
 */
describe('config.env.ts — fail-fast for deployed envs', () => {
  const ORIGINAL_ENV = { ...process.env };
  const ORIGINAL_CWD = process.cwd();
  let emptyDir = '';

  /** Every deployed block of the matrix. `preview` runs on the same baseline, outside the pipeline. */
  const DEPLOYED = ['develop', 'test', 'preview', 'production'];

  /**
   * A value for every requirement of a deployment without opt-ins, except the database. Public dummies, never real
   * secrets. A new required env var gets its dummy here.
   */
  const WITHOUT_DATABASE: Record<string, string> = {
    NSC__BASE_URL: 'https://api.example.test',
    NSC__BETTER_AUTH__SECRET: 'contract-test-secret-contract-test-secret',
    NSC__EMAIL__DEFAULT_SENDER__EMAIL: 'noreply@example.test',
    NSC__EMAIL__SMTP__AUTH__PASS: 'contract-test-pass',
    NSC__EMAIL__SMTP__AUTH__USER: 'contract-test-user',
    NSC__EMAIL__SMTP__HOST: 'smtp.example.test',
  };

  /** The database of a deployment on MongoDB, the default */
  const MONGODB: Record<string, string> = { NSC__MONGOOSE__URI: 'mongodb://127.0.0.1/contract-test' };

  /**
   * The database of a deployment on PostgreSQL: the application role, the owner role, and the file store, which GridFS
   * cannot be without MongoDB
   */
  const POSTGRES: Record<string, string> = {
    NSC__DATABASE__OWNER_URL: 'postgres://contract_owner:contract-owner-pw@db.example.test/contract',
    NSC__DATABASE__URL: 'postgres://contract_app:contract-app-pw@db.example.test/contract',
    NSC__FILE__STORAGE: 'filesystem',
  };

  /**
   * `PROJECT_SQL_ENGINE` of config.env.ts, `undefined` for MongoDB. Read from its deployed baseline before the first
   * case, so every case below holds for both settings: a project that switches to PostgreSQL keeps this file green.
   */
  let projectSqlEngine: string | undefined;

  /**
   * A value for every requirement of a deployment without opt-ins: `WITHOUT_DATABASE` and the database config.env.ts
   * is set to, `MONGODB` or, with `PROJECT_SQL_ENGINE`, `POSTGRES`. Set before the first case.
   */
  let COMPLETE: Record<string, string> = {};

  /** `nodeEnv: undefined` leaves NODE_ENV unset, `''` sets it to the empty string. */
  async function load(nodeEnv: string | undefined, vars: Record<string, string> = {}) {
    vi.resetModules();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('NSC__') || key === 'NEST_SERVER_CONFIG') delete process.env[key];
    }
    Object.assign(process.env, vars);
    if (nodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = nodeEnv;
    }
    process.chdir(emptyDir);
    try {
      return await import('./config.env.js');
    } finally {
      process.chdir(ORIGINAL_CWD);
    }
  }

  /**
   * Restored in place, never replaced: a vendored core reads it through `import * as process from 'node:process'`,
   * which under vitest keeps the ORIGINAL object — after `process.env = {…}` it no longer saw NODE_ENV and resolved
   * every env to `local`, so the guard never ran and every vendor-mode project failed the fail-fast cases.
   */
  function restoreEnv() {
    for (const key of Object.keys(process.env)) {
      if (!(key in ORIGINAL_ENV)) delete process.env[key];
    }
    Object.assign(process.env, ORIGINAL_ENV);
  }

  /** The `database` block as an object, `undefined` for none or for the short form (a URL string) */
  function databaseBlock(options: Partial<IServerOptions>) {
    return typeof options.database === 'object' ? options.database : undefined;
  }

  /** The database name of a connection URL: its path, `dbName` of the env's block in config.env.ts */
  function databaseName(url: string | undefined): string {
    return url ? decodeURIComponent(new URL(url).pathname.slice(1)) : '';
  }

  /** The PostgreSQL of docker-compose.yml with the roles of LOCAL_POSTGRES in config.env.ts, for one database */
  function localPostgres(database: string) {
    return {
      ownerUrl: `postgres://nest_owner:nest-owner-secret@127.0.0.1:5433/${database}`,
      url: `postgres://nest_app:nest-app-secret@127.0.0.1:5433/${database}`,
    };
  }

  /**
   * The env vars the guard enforces on a deployment that opts into nothing: every entry without a condition, and
   * every one whose condition holds for the deployed baseline of config.env.ts, before any env var is merged in. That
   * adds the database: NSC__MONGOOSE__URI on MongoDB, both database URLs with PROJECT_SQL_ENGINE.
   */
  async function unconditional(): Promise<string[]> {
    const { config, REQUIRED_DEPLOYED_ENV_VARS } = await load('local');
    return REQUIRED_DEPLOYED_ENV_VARS.filter(({ condition }) => !condition || condition(config.production)).map(
      ({ envVar }) => envVar,
    );
  }

  beforeAll(async () => {
    emptyDir = mkdtempSync(join(tmpdir(), 'config-env-contract-'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const { config } = await load('local');
      projectSqlEngine = databaseBlock(config.production)?.sqlEngine;
      COMPLETE = { ...WITHOUT_DATABASE, ...(projectSqlEngine ? POSTGRES : MONGODB) };
    } finally {
      info.mockRestore();
      restoreEnv();
      vi.resetModules();
    }
  });

  afterAll(() => {
    rmSync(emptyDir, { force: true, recursive: true });
  });

  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    restoreEnv();
    vi.resetModules();
  });

  it('covers every unconditional requirement with a value above', async () => {
    expect(Object.keys(COMPLETE).sort()).toEqual((await unconditional()).sort());
  });

  // All of them and no other: on PostgreSQL the list names both database URLs and not NSC__MONGOOSE__URI
  it.each(DEPLOYED)('%s refuses to start without the vars, naming all of them', async (env) => {
    const required = await unconditional();
    const error = await load(env).then(
      () => undefined,
      (err: Error) => err,
    );

    const prefix = `Missing required environment variables for NODE_ENV='${env}': `;
    expect(error?.message).toContain(prefix);
    const named = error?.message.split(prefix)[1]?.split('. ')[0]?.split(', ');
    expect(named?.sort()).toEqual(required.sort());
  });

  it.each(DEPLOYED)('%s starts once every required var is set', async (env) => {
    await expect(load(env, COMPLETE)).resolves.toBeDefined();
  });

  // Up to nest-server 12.6.x getEnvironmentConfig() answered a NODE_ENV that has no block here with the LOCAL
  // block: public dummy secrets, the anonymous setup page, GET /config. That block carries env: 'local', so the
  // required-var check above never ran for it, and forced to run it would accept the local dummy secret in place
  // of a missing one. Such a stage started with or without its NSC__* vars. Since 12.7.0 nest-server refuses it
  // too; config.env.ts refuses it first, with the messages these cases expect.
  describe('NODE_ENV without a block of its own', () => {
    it.each(['development', 'dev', 'staging'])('%s refuses to start, even with every deployed var set', async (env) => {
      const error = await load(env, COMPLETE).then(
        () => undefined,
        (err: Error) => err,
      );
      expect(error?.message).toContain(`NODE_ENV='${env}' has no block in src/config.env.ts`);
    });

    it('development refuses to start with a required secret missing', async () => {
      const { NSC__BETTER_AUTH__SECRET: _left, ...rest } = COMPLETE;
      const error = await load('development', rest).then(
        () => undefined,
        (err: Error) => err,
      );
      expect(error?.message).toContain(`NODE_ENV='development' has no block in src/config.env.ts`);
    });

    // The error above says "add a block". The guard has to cover that new block, not a fixed list of three.
    it('a block under another name is checked like develop, test and production', async () => {
      const error = await load('production', { NSC__ENV: 'staging' }).then(
        () => undefined,
        (err: Error) => err,
      );
      expect(error?.message).toMatch(`Missing required environment variables for NODE_ENV='staging'`);
      await expect(load('production', { ...COMPLETE, NSC__ENV: 'staging' })).resolves.toBeDefined();
    });

    // Up to nest-server 12.6.x getEnvironmentConfig() read `NODE_ENV || 'local'`, so an empty value landed on the
    // local block like an unknown one. Typical source: `NODE_ENV=${NODE_ENV}` in a compose file on a host without the variable.
    it.each(['', '  '])('NODE_ENV=%j refuses to start as empty, even with every deployed var set', async (value) => {
      const error = await load(value, COMPLETE).then(
        () => undefined,
        (err: Error) => err,
      );
      expect(error?.message).toContain(`NODE_ENV is set but empty (${JSON.stringify(value)})`);
      expect(error?.message).toContain('local, e2e, ci, develop, test, production, preview');
    });

    it('an unset NODE_ENV still starts on the local block, without any var', async () => {
      const { default: resolved } = await load(undefined);
      expect(resolved.env).toBe('local');
    });
  });

  // The production image (Dockerfile stage 3) holds dist/ and production node_modules only: no pnpm, no
  // scripts/, no spectaql. `execAfterInit: 'pnpm run docs:bootstrap'` therefore logged "pnpm: not found" as an
  // error on every start of every deployed container, and where pnpm did exist it fetched spectaql from the
  // registry at runtime (`pnpm dlx`). The docs are a local-development artefact; deployed envs run nothing.
  it.each(DEPLOYED)('%s runs no shell command after init', async (env) => {
    // The default export is the resolved config of the active env; the named `config` is the map of all envs.
    const { default: resolved } = await load(env, COMPLETE);
    expect(resolved.env).toBe(env);
    expect(resolved.execAfterInit).toBeUndefined();
  });

  it('names exactly the one var that is missing', async () => {
    // Per var, so a requirement whose check reads the wrong config path cannot hide behind the others.
    for (const envVar of Object.keys(COMPLETE)) {
      const { [envVar]: _left, ...rest } = COMPLETE;
      const error = await load('production', rest).then(
        () => undefined,
        (err: Error) => err,
      );
      expect(error?.message, `without ${envVar}`).toMatch(new RegExp(`: ${envVar}\\. `));
    }
  });

  it.each(['local', 'e2e', 'ci'])('%s starts without any of them', async (env) => {
    await expect(load(env)).resolves.toBeDefined();
  });

  /*
   * PostgreSQL instead of MongoDB (nest-server 12.1.0+): `PROJECT_SQL_ENGINE` in config.env.ts or the NSC__DATABASE__*
   * variables. A deployment on PostgreSQL needs the application and the owner URL and no MongoDB; without either, the
   * default stays MongoDB and asks for NSC__MONGOOSE__URI as before. The local envs switch with the variables too, to
   * the PostgreSQL of docker-compose.yml, and then connect no MongoDB beside it.
   */
  describe('PostgreSQL (database)', () => {
    it.each(DEPLOYED)('%s starts on PostgreSQL without NSC__MONGOOSE__URI', async (env) => {
      const { default: resolved } = await load(env, { ...WITHOUT_DATABASE, ...POSTGRES });
      expect(resolved.database).toMatchObject({
        ownerUrl: POSTGRES.NSC__DATABASE__OWNER_URL,
        url: POSTGRES.NSC__DATABASE__URL,
      });
      expect(resolved.mongoose?.uri).toBeUndefined();
    });

    it('production on PostgreSQL names the missing owner URL, and not NSC__MONGOOSE__URI', async () => {
      const error = await load('production', {
        ...WITHOUT_DATABASE,
        NSC__DATABASE__URL: POSTGRES.NSC__DATABASE__URL,
        NSC__FILE__STORAGE: POSTGRES.NSC__FILE__STORAGE,
      }).then(
        () => undefined,
        (err: Error) => err,
      );
      expect(error?.message).toMatch(/: NSC__DATABASE__OWNER_URL\. /);
    });

    it('production with only the SQL engine set asks for both URLs and the file store instead of NSC__MONGOOSE__URI', async () => {
      const error = await load('production', { ...WITHOUT_DATABASE, NSC__DATABASE__SQL_ENGINE: 'typeorm' }).then(
        () => undefined,
        (err: Error) => err,
      );
      expect(error?.message).toMatch(/: NSC__DATABASE__URL, NSC__DATABASE__OWNER_URL, NSC__FILE__STORAGE\. /);
    });

    // GridFS needs MongoDB: unset, nest-server stores uploads in the container, and the next deploy throws them away
    it('production on PostgreSQL refuses to start without a file store', async () => {
      const { NSC__FILE__STORAGE: _storage, ...databaseOnly } = POSTGRES;
      const error = await load('production', { ...WITHOUT_DATABASE, ...databaseOnly }).then(
        () => undefined,
        (err: Error) => err,
      );
      expect(error?.message).toMatch(/: NSC__FILE__STORAGE\. /);
    });

    it('production on PostgreSQL accepts an S3 bucket as its file store', async () => {
      const { NSC__FILE__STORAGE: _storage, ...databaseOnly } = POSTGRES;
      const { default: resolved } = await load('production', {
        ...WITHOUT_DATABASE,
        ...databaseOnly,
        NSC__S3__BUCKET: 'contract-files',
      });
      expect(resolved.s3).toMatchObject({ bucket: 'contract-files' });
    });

    it('production with a MongoDB URL in NSC__DATABASE__URL needs no owner URL', async () => {
      await expect(
        load('production', { ...WITHOUT_DATABASE, NSC__DATABASE__URL: 'mongodb://db.example.test/contract' }),
      ).resolves.toBeDefined();
    });

    // The short form names the application role only: nest-server would evolve no table, the migrations have no owner
    it('refuses the short form `database: "postgres://…"` in a deployment: the owner URL is required beside it', async () => {
      const { REQUIRED_DEPLOYED_ENV_VARS } = await load('local');
      const owner = REQUIRED_DEPLOYED_ENV_VARS.find(({ envVar }) => envVar === 'NSC__DATABASE__OWNER_URL');
      const shortForm = { database: POSTGRES.NSC__DATABASE__URL };
      expect(owner?.condition?.(shortForm)).toBe(true);
      expect(owner?.check(shortForm)).toBe(false);
    });

    // Under the env's own dbName, the one it uses without the variable. Read, not written out: the lt CLI renames
    // `nest-server-starter-<env>` in config.env.ts to `<project>-<env>`, and leaves this file as it is.
    it.each(['local', 'e2e', 'ci'])(
      '%s runs on the local PostgreSQL with NSC__DATABASE__SQL_ENGINE alone',
      async (env) => {
        const { default: plain } = await load(env);
        const dbName = databaseName(plain.mongoose?.uri ?? databaseBlock(plain)?.url);
        expect(dbName).not.toBe('');

        const { default: resolved } = await load(env, { NSC__DATABASE__SQL_ENGINE: 'typeorm' });
        expect(resolved.database).toEqual({ ...localPostgres(dbName), sqlEngine: 'typeorm' });
        expect(resolved.mongoose).toBeUndefined();
      },
    );

    // `lt dev up` exports NSC__MONGOOSE__URI for every project, and the env merge would bring the `mongoose` block back
    it.each(['local', 'e2e', 'ci'])('%s on PostgreSQL ignores a NSC__MONGOOSE__URI from the shell', async (env) => {
      const { default: resolved } = await load(env, {
        NSC__DATABASE__SQL_ENGINE: 'typeorm',
        NSC__MONGOOSE__URI: 'mongodb://127.0.0.1/crm-local',
      });
      expect(resolved.database).toMatchObject({ sqlEngine: 'typeorm' });
      expect(resolved.mongoose).toBeUndefined();
    });

    it('production on PostgreSQL keeps NSC__MONGOOSE__URI as the extra source `mongoose`', async () => {
      const { default: resolved } = await load('production', {
        ...WITHOUT_DATABASE,
        ...POSTGRES,
        NSC__MONGOOSE__URI: 'mongodb://db.example.test/contract',
      });
      expect(resolved.mongoose?.uri).toBe('mongodb://db.example.test/contract');
    });

    it('e2e takes both URLs from the environment, none from the local defaults', async () => {
      const { default: resolved } = await load('e2e', POSTGRES);
      expect(resolved.database).toMatchObject({
        ownerUrl: POSTGRES.NSC__DATABASE__OWNER_URL,
        url: POSTGRES.NSC__DATABASE__URL,
      });
      expect(resolved.mongoose).toBeUndefined();
    });

    // MongoDB by default. With PROJECT_SQL_ENGINE the local PostgreSQL, and no MongoDB beside it.
    it('local runs on the database of config.env.ts without any of the variables', async () => {
      const { default: resolved } = await load('local');
      const dbName = databaseName(resolved.mongoose?.uri ?? databaseBlock(resolved)?.url);
      expect(dbName).not.toBe('');
      expect(resolved.database).toEqual(
        projectSqlEngine ? { ...localPostgres(dbName), sqlEngine: projectSqlEngine } : undefined,
      );
      expect(resolved.mongoose?.uri).toBe(projectSqlEngine ? undefined : `mongodb://127.0.0.1/${dbName}`);
    });
  });

  /*
   * nest-server 12.4.0 closes the anonymous `POST /system-setup/init` outside `local`, `ci` and `e2e`
   * unless `systemSetup.httpInit` opens it: on a fresh deployment, whoever called it first became the
   * administrator. These cases pin which side of that line every env of the matrix lands on, and that the
   * two documented ways in (.env.example) reach the configuration through the NSC__ reader. The 403 itself
   * is nest-server's and tested there; tests/system-setup.e2e-spec.ts walks the local setup page.
   */
  describe('system setup (nest-server 12.4.0)', () => {
    const httpInit = (resolved: Partial<IServerOptions>) =>
      resolveSystemSetupHttpInit(resolved.systemSetup?.httpInit, resolved.env);

    it.each(['local', 'e2e', 'ci'])('%s keeps the setup page: HTTP init open, no token', async (env) => {
      const { default: resolved } = await load(env);
      expect(resolved.systemSetup?.enabled).not.toBe(false);
      expect(httpInit(resolved)).toMatchObject({ enabled: true, tokenRequired: false });
    });

    it.each(DEPLOYED)('%s keeps the HTTP init closed without an opt-in', async (env) => {
      const { default: resolved } = await load(env, COMPLETE);
      expect(httpInit(resolved).enabled).toBe(false);
    });

    it('production creates its first admin from the NSC__SYSTEM_SETUP__INITIAL_ADMIN__* vars', async () => {
      const { default: resolved } = await load('production', {
        ...COMPLETE,
        NSC__SYSTEM_SETUP__INITIAL_ADMIN__EMAIL: 'admin@example.test',
        NSC__SYSTEM_SETUP__INITIAL_ADMIN__NAME: 'Contract Admin',
        NSC__SYSTEM_SETUP__INITIAL_ADMIN__PASSWORD: 'contract-test-admin-password',
      });
      expect(resolved.systemSetup?.initialAdmin).toEqual({
        email: 'admin@example.test',
        name: 'Contract Admin',
        password: 'contract-test-admin-password',
      });
      // The admin comes from the boot; the anonymous HTTP init stays closed all the same
      expect(httpInit(resolved).enabled).toBe(false);
    });

    it('production opens the HTTP init only behind NSC__SYSTEM_SETUP__HTTP_INIT__TOKEN', async () => {
      const token = 'contract-test-setup-token';
      const { default: resolved } = await load('production', {
        ...COMPLETE,
        NSC__SYSTEM_SETUP__HTTP_INIT__TOKEN: token,
      });
      expect(httpInit(resolved)).toMatchObject({ enabled: true, token, tokenRequired: true });
    });
  });

  /*
   * nest-server 12.5.0: the starter's `GET /config` returns `configEndpointResponse()`, which answers only in
   * `local`, `ci` and `e2e` unless `configEndpoint` opens it, and always masks secrets. These cases pin which
   * side every env of the matrix lands on, that the documented opt-in (.env.example) arrives as a boolean (a
   * string would not open it), and that the masking catches every secret this file puts into a deployed
   * configuration. tests/common.e2e-spec.ts calls the route itself.
   */
  describe('GET /config (nest-server 12.5.0)', () => {
    it.each(['local', 'e2e', 'ci'])('%s answers /config', async (env) => {
      const { default: resolved } = await load(env);
      expect(isConfigEndpointEnabled(resolved)).toBe(true);
    });

    it.each(DEPLOYED)('%s answers 404 without an opt-in', async (env) => {
      const { default: resolved } = await load(env, COMPLETE);
      expect(isConfigEndpointEnabled(resolved)).toBe(false);
    });

    it('production opens it only with NSC__CONFIG_ENDPOINT=true, and the answer carries none of its secrets', async () => {
      // Both databases at once (PostgreSQL with MongoDB as the extra source), whichever config.env.ts defaults to
      const secrets = {
        BREVO_API_KEY: 'contract-test-brevo-api-key',
        NSC__BETTER_AUTH__SECRET: COMPLETE.NSC__BETTER_AUTH__SECRET,
        NSC__DATABASE__OWNER_URL: POSTGRES.NSC__DATABASE__OWNER_URL,
        NSC__DATABASE__URL: POSTGRES.NSC__DATABASE__URL,
        NSC__EMAIL__SMTP__AUTH__PASS: COMPLETE.NSC__EMAIL__SMTP__AUTH__PASS,
        NSC__JWT__REFRESH__SECRET: 'contract-test-jwt-refresh-secret',
        NSC__JWT__SECRET: 'contract-test-jwt-secret',
        NSC__MONGOOSE__URI: 'mongodb://contract-user:contract-db-password@db.example.test/contract-test',
      };
      const { default: resolved } = await load('production', {
        ...COMPLETE,
        ...secrets,
        NSC__CONFIG_ENDPOINT: 'true',
        NSC__FILE__STORAGE: POSTGRES.NSC__FILE__STORAGE,
      });
      expect(isConfigEndpointEnabled(resolved)).toBe(true);

      // What ConfigService.getRedactedConfig() applies: the framework's secret fields (this file sets no
      // security.secretFields of its own)
      const body = redactSecrets(resolved, FRAMEWORK_SECRET_FIELDS);
      const serialized = JSON.stringify(body);
      for (const [name, value] of Object.entries(secrets)) {
        // A connection URL is a secret through its password
        const secret = URL.canParse(value) ? new URL(value).password : value;
        expect(secret, name).not.toBe('');
        expect(serialized, name).not.toContain(secret);
      }
      // Everything that is not a secret stays readable
      expect(body.env).toBe('production');
      expect(body.port).toBe(resolved.port);
    });
  });

  /*
   * nest-server 12.7.0: setupSwagger() in main.ts asks isSwaggerEnabled() and mounts nothing (/swagger,
   * /swagger-api-tokens, /api-docs-json, /api-docs-api-tokens-json) unless the env is local, ci or e2e or
   * `swagger` is true. config.env.ts leaves `swagger` unset, so these cases pin which side every env of the
   * matrix lands on, and that the documented opt-in (.env.example) arrives as a boolean.
   */
  describe('API documentation (nest-server 12.7.0)', () => {
    it.each(['local', 'e2e', 'ci'])('%s serves it', async (env) => {
      const { default: resolved } = await load(env);
      expect(isSwaggerEnabled(resolved)).toBe(true);
    });

    it.each(DEPLOYED)('%s serves none without an opt-in', async (env) => {
      const { default: resolved } = await load(env, COMPLETE);
      expect(isSwaggerEnabled(resolved)).toBe(false);
    });

    it('production serves it with NSC__SWAGGER=true', async () => {
      const { default: resolved } = await load('production', { ...COMPLETE, NSC__SWAGGER: 'true' });
      expect(resolved.swagger).toBe(true);
      expect(isSwaggerEnabled(resolved)).toBe(true);
    });

    it('NSC__SWAGGER=false switches it off locally, and a value that is no boolean opens nothing', async () => {
      const { default: local } = await load('local', { NSC__SWAGGER: 'false' });
      expect(isSwaggerEnabled(local)).toBe(false);
      const { default: production } = await load('production', { ...COMPLETE, NSC__SWAGGER: 'yes' });
      expect(isSwaggerEnabled(production)).toBe(false);
    });
  });

  /*
   * deployedConfig() trusts exactly one reverse proxy, the local blocks keep Express' default. NSC__TRUST_PROXY
   * replaces the value per deployment (.env.example) and arrives as the type Express expects: a boolean, a hop
   * count, or a subnet list as text.
   */
  describe('trust proxy', () => {
    it.each(['local', 'e2e', 'ci'])('%s leaves it unset', async (env) => {
      const { default: resolved } = await load(env);
      expect(resolved.trustProxy).toBeUndefined();
    });

    it.each(DEPLOYED)('%s trusts one reverse proxy', async (env) => {
      const { default: resolved } = await load(env, COMPLETE);
      expect(resolved.trustProxy).toBe(1);
    });

    it.each([
      ['false', false],
      ['2', 2],
      ['loopback, 10.0.0.0/8', 'loopback, 10.0.0.0/8'],
    ])('NSC__TRUST_PROXY=%s replaces it in production', async (value, expected) => {
      const { default: resolved } = await load('production', { ...COMPLETE, NSC__TRUST_PROXY: value });
      expect(resolved.trustProxy).toStrictEqual(expected);
    });
  });

  /*
   * nest-server 12.17.0 reads class and handler @Roles() by one rule (`security.routeRoles`). The starter sets
   * `combine: 'extend'` in every env, because every controller here is written that way (restrictive class, widening
   * handlers); unset, the framework keeps its pre-12.17.0 behaviour, so the value must not get lost in one block of
   * the matrix. `restrictedFallback` stays on the framework default (true), hence the exact match.
   */
  describe('route roles', () => {
    it.each(['local', 'e2e', 'ci'])('%s lets a handler add to its class (extend)', async (env) => {
      const { default: resolved } = await load(env);
      expect(resolved.security?.routeRoles).toStrictEqual({ combine: 'extend' });
    });

    it.each(DEPLOYED)('%s lets a handler add to its class (extend)', async (env) => {
      const { default: resolved } = await load(env, COMPLETE);
      expect(resolved.security?.routeRoles).toStrictEqual({ combine: 'extend' });
    });
  });

  /*
   * Nothing in front of a deployed API may be relied on to compress its answers, so the API does it itself. An env that
   * loses the setting still answers correctly, only slower and larger, which no other test notices.
   */
  describe('compression', () => {
    it.each(['local', 'e2e', 'ci'])('%s compresses its responses', async (env) => {
      const { default: resolved } = await load(env);
      expect(resolved.compression).toBe(true);
    });

    it.each(DEPLOYED)('%s compresses its responses', async (env) => {
      const { default: resolved } = await load(env, COMPLETE);
      expect(resolved.compression).toBe(true);
    });
  });

  /*
   * Better-Auth's JWT plugin as nest-server switches it for the configuration this file resolves (12.16.0+): off while
   * cookies are on, so the app signs in through the httpOnly session cookie alone; on when cookies are off
   * (NSC__COOKIES=false), because the lt web clients keep only a JWT, never the session token. An explicit
   * NSC__BETTER_AUTH__JWT wins either way (.env.example). Asked through the framework's own rule, so a `jwt` set in a
   * block of the matrix fails here as well.
   */
  describe('Better-Auth JWT', () => {
    const jwtOf = (resolved: Partial<IServerOptions>) =>
      isBetterAuthJwtEnabled((resolved.betterAuth as { jwt?: unknown } | undefined)?.jwt, resolved.cookies);

    it.each(['local', 'e2e', 'ci'])('%s leaves it off with cookies on', async (env) => {
      const { default: resolved } = await load(env);
      expect(jwtOf(resolved)).toBe(false);
    });

    it.each(DEPLOYED)('%s leaves it off with cookies on', async (env) => {
      const { default: resolved } = await load(env, COMPLETE);
      expect(jwtOf(resolved)).toBe(false);
    });

    it('NSC__COOKIES=false switches it on: the cookie-less runs of the frontend starters sign in with a JWT', async () => {
      const { default: e2e } = await load('e2e', { NSC__COOKIES: 'false' });
      expect(jwtOf(e2e)).toBe(true);
      const { default: production } = await load('production', { ...COMPLETE, NSC__COOKIES: 'false' });
      expect(jwtOf(production)).toBe(true);
    });

    it('NSC__BETTER_AUTH__JWT wins over the cookie setting in both directions', async () => {
      const { default: on } = await load('production', { ...COMPLETE, NSC__BETTER_AUTH__JWT: 'true' });
      expect(jwtOf(on)).toBe(true);
      const { default: off } = await load('production', {
        ...COMPLETE,
        NSC__BETTER_AUTH__JWT: 'false',
        NSC__COOKIES: 'false',
      });
      expect(jwtOf(off)).toBe(false);
    });
  });

  // config.env.ts applies resolveLogLevels() to Nest's logger while it loads. These cases ask Nest's own
  // ConsoleLogger which levels it then prints, so they hold exactly as far as Nest's filter does.
  describe('log levels', () => {
    const EVERY_LEVEL: LogLevel[] = ['verbose', 'debug', 'log', 'warn', 'error', 'fatal'];

    /** Nest's static logger state, which loading config.env.ts sets. Reset after every case. */
    const nestLogger = Logger as unknown as { logLevels?: LogLevel[] };
    afterEach(() => {
      nestLogger.logLevels = undefined;
    });

    /** The levels the default ConsoleLogger prints after Logger.overrideLogger(levels). */
    function printed(levels: LogLevel[] | undefined): LogLevel[] {
      const logger = new ConsoleLogger();
      if (levels) {
        logger.setLogLevels(levels);
      }
      return EVERY_LEVEL.filter((level) => logger.isLevelEnabled(level));
    }

    it.each(['local', 'e2e', 'ci'])('%s prints every level, debug and verbose included', async (env) => {
      delete process.env.NEST_LOG_LEVEL;
      const { default: resolved, resolveLogLevels } = await load(env);
      expect(printed(resolveLogLevels(resolved.env))).toEqual(EVERY_LEVEL);
    });

    it.each(DEPLOYED)('%s prints log and above, no debug and no verbose', async (env) => {
      delete process.env.NEST_LOG_LEVEL;
      const { default: resolved, resolveLogLevels } = await load(env, COMPLETE);
      expect(printed(resolveLogLevels(resolved.env))).toEqual(['log', 'warn', 'error', 'fatal']);
    });

    it('an env that is not local gets the deployed levels, not every level', async () => {
      delete process.env.NEST_LOG_LEVEL;
      const { resolveLogLevels } = await load('local');
      expect(printed(resolveLogLevels('staging'))).toEqual(['log', 'warn', 'error', 'fatal']);
    });

    it.each([
      ['production', 'debug', ['debug', 'log', 'warn', 'error', 'fatal']],
      ['production', '>=warn', ['warn', 'error', 'fatal']],
      ['local', 'warn', ['warn', 'error', 'fatal']],
    ] as const)('%s follows NEST_LOG_LEVEL=%s', async (env, value, expected) => {
      const { default: resolved, resolveLogLevels } = await load(env, env === 'local' ? {} : COMPLETE);
      process.env.NEST_LOG_LEVEL = value;
      expect(printed(resolveLogLevels(resolved.env))).toEqual(expected);
    });

    // CoreModule.forRoot() logs while server.module.ts loads, which is before NestFactory.create runs. The
    // levels have to be in place by then, so loading the config applies them.
    it('production applies them to the Nest logger while the config loads, before any module exists', async () => {
      delete process.env.NEST_LOG_LEVEL;
      await load('production', COMPLETE);
      expect(EVERY_LEVEL.filter((level) => Logger.isLevelEnabled(level))).toEqual(['log', 'warn', 'error', 'fatal']);
    });

    // COMPLETE is set before the first case, after this table is read: the deployed row adds it in the case
    it.each([
      ['local', {}],
      ['production', { NEST_LOG_LEVEL: 'debug' }],
    ])('%s leaves the Nest logger at its own default while the config loads', async (env, vars) => {
      delete process.env.NEST_LOG_LEVEL;
      await load(env, env === 'local' ? vars : { ...COMPLETE, ...vars });
      expect(nestLogger.logLevels).toBeUndefined();
    });
  });
});
