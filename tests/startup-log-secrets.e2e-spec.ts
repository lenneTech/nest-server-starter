/**
 * No credential of the configuration may reach the log while the application starts (e2e).
 *
 * What a deployment writes to stdout and stderr is kept by the container runtime, copied into log collectors and read
 * by more people than its secrets are meant for. nest-server up to 11.49.3 printed the whole configuration when
 * `ConfigService` was constructed a second time, and a `console.log(envConfig)` left in a project does the same.
 *
 * This suite starts `src/main.ts` as a process of its own, as `production` with every log level on, and searches
 * everything it prints from the first line to its exit. The credentials are invented, and no `.env` is read.
 *
 * WHICH values are searched for is read from the configuration, not from a list in here: every value the framework's
 * masker (`redactSecrets()`, plus `security.secretFields`) replaces. A credential a project adds to `config.env.ts` is
 * therefore covered as it is. One that comes from the environment gets an invented value when its variable is in
 * `REQUIRED_DEPLOYED_ENV_VARS` or, commented out or not, in `.env.example`. A credential under a name the masker does
 * not recognise belongs into `security.secretFields`; `GET /config` shows it otherwise.
 *
 * Red in this suite: the names in the message are the paths of the printed values in the configuration. Remove the
 * output, or print `redactSecrets(value)` instead.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  FRAMEWORK_SECRET_FIELDS,
  getEnvironmentObject,
  type IServerOptions,
  REDACTED_VALUE,
  redactSecrets,
} from '@lenne.tech/nest-server';
import { MongoClient } from 'mongodb';

import { type OwnTestDatabase, useOwnTestDatabase } from './test-db.js';
import { testDatabaseKind } from './test-database-server.js';

/** A credential of the configuration: where it stands, and the text that must not be printed */
interface Secret {
  path: string;
  value: string;
}

const PROJECT_DIR = process.cwd();
const BOOT_TIMEOUT_MS = 60_000;

/** Shorter values occur in ordinary log lines by chance; the invented ones are all longer */
const MIN_SECRET_LENGTH = 8;

/** Variables of the operating system the child needs. Nothing else is passed on: a shell may hold real credentials. */
const SYSTEM_ENV_VARS = [
  'APPDATA',
  'HOME',
  'LANG',
  'PATH',
  'Path',
  'SystemRoot',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
];

/**
 * Variables that need a value of a certain form, or that a credential from `.env.example` needs beside it. Redis and S3
 * are configured but switched off, so their credentials are in the configuration without a server to connect to.
 */
const FIXED_ENV: Record<string, string> = {
  NSC__BASE_URL: 'https://api.example.test',
  NSC__EMAIL__DEFAULT_SENDER__EMAIL: 'noreply@example.test',
  NSC__EMAIL__SMTP__HOST: 'smtp.example.test',
  NSC__REDIS__ENABLED: 'false',
  NSC__S3__ENABLED: 'false',
  NSC__SYSTEM_SETUP__INITIAL_ADMIN__EMAIL: 'admin@example.test',
};

const invented = () => `Invented-${randomBytes(24).toString('hex')}`;

function mask(value: unknown, config?: Partial<IServerOptions>): unknown {
  return redactSecrets(value, [...FRAMEWORK_SECRET_FIELDS, ...(config?.security?.secretFields ?? [])]);
}

/** Does the variable end up as a credential of the configuration? The framework's own mapping and masker decide. */
function isSecretVariable(name: string): boolean {
  const plain = 'plain-value';
  const target = name.startsWith('NSC__') ? getEnvironmentObject({ processEnv: { [name]: plain } }) : { [name]: plain };
  return !JSON.stringify(mask(target)).includes(plain);
}

/** The credentials `.env.example` documents, optional ones included; a number or a switch is none */
function documentedSecretVariables(): string[] {
  const file = join(PROJECT_DIR, '.env.example');
  const lines = existsSync(file) ? readFileSync(file, 'utf8').matchAll(/^#? ?([A-Z][A-Z0-9_]+)=(\S*)/gm) : [];
  return [...lines]
    .filter(([, name, example]) => !/^(\d+|true|false)$/i.test(example) && isSecretVariable(name))
    .map(([, name]) => name);
}

/** The parts of an address that are credentials: password (or a token as the only user info), long path and query parts */
function secretsOfAddress(address: string): string[] {
  const [, userInfo = '', rest = ''] = /^[a-z][a-z0-9+.-]*:\/\/(?:([^/?#]*)@)?[^/?#]*(.*)$/is.exec(address) ?? [];
  const password = userInfo.includes(':') ? userInfo.slice(userInfo.indexOf(':') + 1) : userInfo;
  // The path of a database address is the database name, which may be logged; behind http it can be a webhook secret
  const parts = /^https?:/i.test(address) ? rest.split(/[/?&=#]/).filter((part) => part.length >= 16) : [];
  return [password, ...parts];
}

/** Every credential in a configuration: whatever differs between a value and its masked copy */
function secretsOf(value: unknown, masked: unknown, path = ''): Secret[] {
  if (typeof value === 'string') {
    if (value === masked) {
      return [];
    }
    const texts = masked === REDACTED_VALUE ? [value] : secretsOfAddress(value);
    return texts.filter((text) => text.length >= MIN_SECRET_LENGTH).map((text) => ({ path, value: text }));
  }
  if (!value || typeof value !== 'object' || !masked || typeof masked !== 'object') {
    return [];
  }
  return Object.entries(value).flatMap(([key, child]) =>
    secretsOf(child, (masked as Record<string, unknown>)[key], path ? `${path}.${key}` : key),
  );
}

/** The paths of the credentials a text contains, as they are, URL-decoded or escaped inside JSON. Never their values. */
function printedSecrets(text: string, secrets: Secret[]): string[] {
  const forms = (value: string) => {
    const escaped = JSON.stringify(value).slice(1, -1);
    try {
      return [value, escaped, decodeURIComponent(value)];
    } catch {
      return [value, escaped];
    }
  };
  return secrets.filter(({ value }) => forms(value).some((form) => text.includes(form))).map(({ path }) => path);
}

/**
 * Give the MongoDB address credentials. The local MongoDB asks for none, but checks those it is given, so the user has
 * to exist. An address that carries credentials already (a CI service) stays as it is.
 */
async function addMongoUser(uri: string): Promise<{ remove: () => Promise<void>; uri: string }> {
  if (/^[^/]*\/\/[^/?#]*@/.test(uri)) {
    return { remove: async () => undefined, uri };
  }
  const user = `startup-log-${randomBytes(6).toString('hex')}`;
  const password = invented();
  const run = async (command: Record<string, unknown>) => {
    const client = await MongoClient.connect(uri);
    try {
      const db = client.db();
      await db.command(command);
      return db.databaseName;
    } finally {
      await client.close();
    }
  };
  const database = await run({ createUser: user, pwd: password, roles: ['dbOwner'] });
  const withUser = uri.replace('://', `://${user}:${password}@`);
  return {
    remove: async () => {
      await run({ dropUser: user });
    },
    uri: `${withUser}${uri.includes('?') ? '&' : '?'}authSource=${database}`,
  };
}

/** Import the configuration as the child resolves it: with exactly this environment and without a `.env` */
async function loadConfig(env: Record<string, string>, emptyDir: string) {
  const original = { ...process.env };
  const replaceEnv = (next: NodeJS.ProcessEnv) => {
    for (const key of Object.keys(process.env)) {
      if (!(key in next)) delete process.env[key];
    }
    Object.assign(process.env, next);
  };
  vi.resetModules();
  replaceEnv(env);
  process.chdir(emptyDir);
  try {
    return await import('../src/config.env.js');
  } finally {
    process.chdir(PROJECT_DIR);
    replaceEnv(original);
  }
}

/**
 * Start `src/main.ts` the way `start:nodemon` in package.json does, whose loader path differs between npm and vendor
 * mode. The loader needs the project directory, the application must not see its `.env`: the change of directory comes
 * between the two.
 */
function startApplication(env: Record<string, string>, emptyDir: string): ChildProcess {
  const { scripts } = JSON.parse(readFileSync(join(PROJECT_DIR, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  const [, loader, entry] = /^node -r (\S+) (\S+)$/.exec(scripts['start:nodemon'] ?? '') ?? [];
  if (!loader || !entry) {
    throw new Error('package.json: "start:nodemon" is expected to read `node -r <loader> <entry>`');
  }
  const changeDirectory = `data:text/javascript,process.chdir(${encodeURIComponent(JSON.stringify(emptyDir))})`;
  return spawn(
    process.execPath,
    ['-r', resolve(PROJECT_DIR, loader), '--import', changeDirectory, resolve(PROJECT_DIR, entry)],
    { cwd: PROJECT_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

/** Run the application until it listens, then stop it. Resolves to everything it printed. */
async function outputOfStart(
  env: Record<string, string>,
  emptyDir: string,
): Promise<{ output: string; ready: boolean }> {
  const child = startApplication(env, emptyDir);
  let output = '';
  let ready = false;
  const closed = new Promise<void>((done) => child.once('close', () => done()));
  const started = new Promise<void>((done) => {
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
      if (/Server started at/.test(output)) {
        ready = true;
        done();
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('error', (error) => {
      output += String(error);
      done();
    });
  });
  const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms).unref());
  try {
    await Promise.race([started, closed, wait(BOOT_TIMEOUT_MS)]);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([closed, wait(10_000)]);
    child.kill('SIGKILL');
  }
  return { output, ready };
}

describe('Credentials in the output of the application start (e2e)', () => {
  let config: Partial<IServerOptions>;
  let database: OwnTestDatabase;
  let emptyDir: string;
  let output: string;
  let ready: boolean;
  let removeMongoUser: (() => Promise<void>) | undefined;
  let secrets: Secret[];
  /** Variable and invented value of every credential that comes from the environment */
  let inventedSecrets: [string, string][];

  beforeAll(async () => {
    emptyDir = mkdtempSync(join(tmpdir(), 'startup-log-secrets-'));
    // Its own database: the initial administrator is only created where no user exists
    database = await useOwnTestDatabase('startup-log');

    const env: Record<string, string> = {
      NEST_LOG_LEVEL: 'verbose',
      NODE_ENV: 'production',
      NSC__PORT: '0',
      ...FIXED_ENV,
    };
    for (const name of SYSTEM_ENV_VARS) {
      if (process.env[name]) env[name] = process.env[name];
    }
    if (testDatabaseKind() === 'postgres') {
      for (const name of ['NSC__DATABASE__OWNER_URL', 'NSC__DATABASE__SQL_ENGINE', 'NSC__DATABASE__URL']) {
        if (process.env[name]) env[name] = process.env[name];
      }
      env.NSC__FILE__STORAGE = 'filesystem';
      env.NSC__FILE__STORAGE_DIR = join(emptyDir, 'files');
    } else {
      const mongo = await addMongoUser(process.env.NSC__MONGOOSE__URI as string);
      removeMongoUser = mongo.remove;
      env.NSC__MONGOOSE__URI = mongo.uri;
    }

    const { REQUIRED_DEPLOYED_ENV_VARS } = await loadConfig({ ...env, NODE_ENV: 'local' }, emptyDir);
    const required = REQUIRED_DEPLOYED_ENV_VARS.filter(({ condition }) => !condition).map(({ envVar }) => envVar);
    const generated = [...new Set([...required, ...documentedSecretVariables()])].filter(
      (name) => !(name in env) && !/^NSC__(DATABASE|MONGOOSE)__/.test(name),
    );
    // An address with a password where the name asks for an address, a plain value everywhere else
    for (const name of generated) {
      // A sign-in provider refuses the start with a secret and no client ID
      if (name.endsWith('__CLIENT_SECRET')) env[name.replace(/SECRET$/, 'ID')] ??= 'client-id';
      env[name] = /_UR[IL]$/.test(name) ? `https://app:${invented()}@service.example.test` : invented();
    }
    inventedSecrets = generated.filter(isSecretVariable).map((name) => [name, env[name]]);

    config = (await loadConfig(env, emptyDir)).default;
    secrets = secretsOf(config, mask(config, config));
    ({ output, ready } = await outputOfStart(env, emptyDir));
  });

  afterAll(async () => {
    await removeMongoUser?.();
    await database?.release();
    if (emptyDir) rmSync(emptyDir, { force: true, recursive: true });
  });

  it('starts, so the output is that of a complete start', () => {
    // Masked, because this message ends up in a CI log
    const shown = secrets.reduce((text, { value }) => text.replaceAll(value, REDACTED_VALUE), output);
    expect(ready, shown.slice(-4000)).toBe(true);
  });

  it('knows every credential of the configuration', () => {
    const paths = secrets.map(({ path }) => path);
    expect(paths).toContain('betterAuth.secret');
    expect(paths).toContain('email.smtp.auth.pass');
    expect(paths).toContain(testDatabaseKind() === 'postgres' ? 'database.url' : 'mongoose.uri');
    // Whatever the environment supplies has to arrive in the configuration and be recognised there. A variable listed
    // here is misspelled, or its value ends up under a name the masker does not know (security.secretFields).
    const missing = inventedSecrets
      .filter(([, value]) => !secrets.some((secret) => value.includes(secret.value)))
      .map(([name]) => name);
    expect(missing).toEqual([]);
  });

  it('would notice each of them in a printed configuration', () => {
    expect(printedSecrets(JSON.stringify(config, null, 2), secrets)).toEqual(secrets.map(({ path }) => path));
    expect(printedSecrets(JSON.stringify(mask(config, config), null, 2), secrets)).toEqual([]);
  });

  it('prints none of them', () => {
    expect(printedSecrets(output, secrets)).toEqual([]);
  });
});
