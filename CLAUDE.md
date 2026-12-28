# nest-server-starter

## Project Overview

Starter template for `@lenne.tech/nest-server` based NestJS applications. Used by `lt server create` and
`lt fullstack init` to scaffold new projects. One codebase for two databases: MongoDB (the default) and PostgreSQL,
switched by configuration (see "Database: MongoDB or PostgreSQL" below).

## Framework Mode (npm vs. vendor) — read first

This project consumes `@lenne.tech/nest-server` in one of two modes. Detect it:

- **vendor mode** if `src/core/VENDOR.md` exists → the framework core is vendored into
  `src/core/` as first-class project code (no npm dependency). Read framework code from
  `src/core/`, not `node_modules/`.
- **npm mode** otherwise → the framework is the `@lenne.tech/nest-server` dependency in
  `node_modules/`.

| Action | vendor mode | npm mode |
|---|---|---|
| Update framework | `/lt-dev:backend:update-nest-server-core` (also raises npm packages to at least the upstream baseline via `/lt-dev:maintenance:maintain`) | `/lt-dev:backend:update-nest-server` |
| Contribute a generally-useful core fix upstream | `/lt-dev:backend:contribute-nest-server-core` | open a PR on `@lenne.tech/nest-server` |

In vendor mode, `src/core/` mirrors upstream — edit it **only** for changes useful to
every consumer, and send them upstream so they survive the next sync. Project-specific
code stays outside `src/core/`. Full details in the "Framework: @lenne.tech/nest-server"
section below and in `src/core/VENDOR.md`.

## Structure

```
src/
├── main.ts                    # Bootstrap (Swagger setup in REST/Both mode)
├── config.env.ts              # Per-environment configuration
├── server/
│   ├── server.module.ts       # Root module (imports all feature modules)
│   └── modules/
│       ├── user/              # User module (CRUD, auth, avatar)
│       ├── file/              # File module (upload, download; GridFS on MongoDB, filesystem on PostgreSQL)
│       └── meta/              # Meta module (server info)
docker-compose.yml             # Optional PostgreSQL service for development (profile `postgres`)
docker/postgres/initdb/        # Creates the owner and the application role of PostgreSQL
migrations-utils/database-url.js # Migration store URL: MongoDB URI, or the PostgreSQL owner role
tests/
├── test-db.ts                 # Neutral database access for specs (MongoDB or PostgreSQL)
├── test-database-server.ts    # Run lifecycle: create / list / drop test databases on either server
├── postgres-roles.e2e-spec.ts # PostgreSQL only: the application role cannot bypass row-level security
├── iam.e2e-spec.ts            # IAM/Auth integration tests
├── common.e2e-spec.ts         # Common endpoint tests
├── project.e2e-spec.ts        # Project-level tests
├── common-graphql.e2e-spec.ts # GraphQL schema introspection
├── project-graphql.e2e-spec.ts # GraphQL project queries
└── modules/
    ├── user-graphql.e2e-spec.ts  # User GraphQL CRUD
    ├── user-rest.e2e-spec.ts     # User REST CRUD
    ├── file-graphql.e2e-spec.ts  # File GraphQL operations
    ├── file-rest.e2e-spec.ts     # File REST operations
    ├── image-variants.e2e-spec.ts # Stored images as WebP in the requested width (`?w=`)
    └── tus.e2e-spec.ts           # TUS upload tests
```

## API Mode System

This starter supports three API modes: **Rest**, **GraphQL**, and **Both**. The `lt` CLI processes the template after
cloning to remove mode-specific code.

### Region Markers

Mode-specific code is wrapped in `// #region <mode>` / `// #endregion <mode>` comments:

```typescript
// #region graphql
import { UserResolver } from './user.resolver';
// #endregion graphql

// #region rest
import { UserController } from './user.controller';
// #endregion rest
```

**Rules:**

- Only use block markers on own lines (NO inline markers - oxfmt breaks them)
- Markers are pure comments - the starter builds and runs with all markers present
- In "Both" mode, markers are stripped and all code remains

### api-mode.manifest.json

Declares mode-specific files, packages, and scripts:

- `modes.graphql.filePatterns` - Files deleted in REST mode (resolvers, GQL tests, schema.gql)
- `modes.rest.filePatterns` - Files deleted in GraphQL mode (controllers, REST tests)
- `modes.graphql.packages` / `modes.rest.packages` - Mode-specific packages
- `modes.graphql.scripts` - Scripts removed in REST mode

### Special Cases

- **file.controller.ts** stays in ALL modes (download endpoints needed - GraphQL can't stream binary)
  - Only REST admin methods (upload, info, delete) are in `// #region rest`
- **server.controller.ts** stays in ALL modes (infrastructure: `/`, `/meta`, `/config`)
- **user.service.ts** has `// #region graphql` around PubSub (subscription events)
- **user.service.ts** has `// #region rest` around `setAvatar()` (called only by avatar.controller.ts)
- **config.env.ts** has NO markers - CLI modifies it via ts-morph AST (replaces `graphQl: {...}` with `graphQl: false`
  in REST mode)
- **Models/DTOs** stay in ALL modes (`@ObjectType`, `@Field` are no-ops without GraphQL)

### Test File Convention

- `*-graphql.e2e-spec.ts` - Only GraphQL tests (deleted in REST mode)
- `*-rest.e2e-spec.ts` - Only REST tests (deleted in GraphQL mode)
- `*.e2e-spec.ts` (no suffix) - Shared tests (all modes)
- Shared tests use noop PubSub: `{ provide: 'PUB_SUB', useValue: { publish: async () => {} } }`
- A spec reads and prepares database state through `tests/test-db.ts` (`openTestDb(envConfig)`:
  `findUser`, `updateUser`, `deleteUsers`, `countUsers`, `findFile`, `deleteFile`), never through a
  `MongoClient` or `pg` client of its own: one spec then proves both databases. A spec that needs an
  empty database calls `useOwnTestDatabase(suffix)` before importing the configuration.

### strip-markers Script

`pnpm run strip-markers` removes all region markers (keeping all code), deletes the manifest, and cleans up. Use this
for manual "Both" mode setup without the CLI.

## Docker Production Build

The project includes a multi-stage Dockerfile that works in both standalone and monorepo setups:

```bash
# Standalone (this repo directly)
docker build -t api .

# Monorepo (lt fullstack init, build context = repo root)
docker build --build-arg API_DIR=projects/api -t api .
```

**Key files:**
- `Dockerfile` — four stages (deps → build and production dependencies side by side → runner), Node 24 Alpine pinned by digest, non-root user, `HEALTHCHECK` on `/health-check`. It cross-builds and needs BuildKit: deps, build and production dependencies run on the build platform (`FROM --platform=$BUILDPLATFORM`), only the runner runs on the target. The production dependencies are installed for the target from the store deps filled (`--os=linux --cpu=<target> --libc=musl`, amd64 and arm64), bcrypt comes from its prebuilt binary (no python3/make/g++, no `pnpm rebuild`), and the runner fails the build when bcrypt does not load or sharp does not convert an image. So `docker build --platform linux/amd64` on an Apple Silicon Mac, or a multi-arch build, emulates only the runner. A new production dependency with a native module needs prebuilt binaries for linux-x64 and linux-arm64 (musl); `tests/unit/dockerfile-cross-build.spec.ts` pins the stage contract
- `docker-entrypoint.sh` — Runs database migrations before server start via `migrate up`. A migration that **ran and failed** aborts the start by default; `MIGRATIONS_ALLOW_FAILURE=true` (long form `MIGRATE_FAILURE_POLICY=warn`) starts anyway, per deploy. The same policy covers an image that bundles migrations but holds no migrate CLI (npm bin, `dist/bin/migrate.js` from `copy:bin`, or in vendor mode the compiled core CLI, which the entrypoint loads like `bin/migrate.js` because an ES-module CLI started as `node <file>` exits 0 without migrating). No bundled migrations never block the start, and neither does a recorded migration whose file was pruned (the migrate CLI only warns unless `NSC__MIGRATE__STRICT=true`)
- `.dockerignore` — Keeps build context lean

**Environment:** The migration store (`migrations-utils/migrate.js` → `database-url.js`) reads the compiled
configuration, and the environment only where none is loadable: the MongoDB URI (`NSC__MONGOOSE__URI`), or on
PostgreSQL the owner role (`NSC__DATABASE__OWNER_URL`). On PostgreSQL the migrations therefore run as the owner and
keep their state in the table `lt_migrations`.

```bash
docker run -e NSC__MONGOOSE__URI=mongodb://host:27017/mydb -p 3000:3000 api
```

## Database: MongoDB or PostgreSQL

MongoDB is the default. PostgreSQL (nest-server 12.1.0+) is switched on by configuration, never by a branch or a
second copy of the code:

- **In code, for every env:** `PROJECT_SQL_ENGINE` in `src/config.env.ts` (`'typeorm'`, `'kysely'`, `'drizzle'`).
  The local envs then use `LOCAL_POSTGRES` (the `postgres` service of `docker-compose.yml`, 127.0.0.1:5433), the
  deployed envs the URLs from `NSC__DATABASE__URL` / `NSC__DATABASE__OWNER_URL`.
- **Per run or deployment:** `NSC__DATABASE__URL` and `NSC__DATABASE__OWNER_URL`; locally `NSC__DATABASE__SQL_ENGINE`
  alone switches to `LOCAL_POSTGRES`.

With PostgreSQL configured, `localConfig()` sets no `mongoose` block (a configured `mongoose` would connect a MongoDB
beside it), a local env drops a `NSC__MONGOOSE__URI` from the shell (`lt dev up` exports one; kept only when
`database.models` routes a model to `mongoose`), and the deployed envs require the two database URLs instead of
`NSC__MONGOOSE__URI`, plus a file store (`NSC__FILE__STORAGE` on a mounted volume, or an S3 bucket): without MongoDB
there is no GridFS, and the derived `filesystem` driver would keep uploads in the container. `lt dev up` (lt CLI >= 1.61.0) recognises the variant: the base stack keeps the database of
the `local` env, every ticket and test stack gets a database of its own, created as the owner role.
`POSTGRES_APP_DATABASES` in `docker-compose.yml` has to equal `dbName` of the `local` block (lt CLI >= 1.61.2
renames it with `dbName`). The local PostgreSQL is one server per machine for every lt project (compose project
`lt-postgres`, like the one mongod): only the first start on an empty volume creates the roles and its database, a
further project gets its own from `lt dev up` or creates it once (block below), and `down -v` drops the local
databases of every project. A server started from a file without `name:` (the starter 12.12.0) keeps 5433 under a
compose project of its own, so `up` fails with `port is already allocated`: run
`docker compose --profile postgres down` once in the folder it was started from, then `up` again. Two roles, always:
the owner owns the tables and runs the boot's schema evolution and the migrations; the application role owns nothing
and has neither SUPERUSER nor BYPASSRLS (`docker/postgres/initdb/10-roles.sh`). New SQL migrations:
`pnpm run migrate:create:sql <name>`. MySQL / MariaDB are not part of the template.

```bash
docker compose --profile postgres up -d --no-recreate   # leaves a server another project started running
# once, when this project's local database is missing (dbName of the `local` block):
docker compose --profile postgres exec postgres createdb -U nest_owner <dbName>
NSC__DATABASE__SQL_ENGINE=typeorm pnpm run check   # what the CI job `postgres` runs
```

Both package sets stay declared (`mongoose`, `@nestjs/mongoose`, `mongodb` and `pg`, `typeorm`); removing the unused
one is the lt CLI's job when it creates a project. The starter's own source imports `mongoose` for types only
(`import type`), so `tsc` needs it on PostgreSQL too: keep it at least as a devDependency there. Code here must
stay database-neutral: models through `CorePersistenceModule.forFeature()`, data access through `CrudService` / the
store, no `getNativeCollection()` in shared code paths.

**CI and releases:** `.github/workflows/test.yml` runs `check` twice, job `check` on MongoDB and job `postgres` on
PostgreSQL (without any MongoDB). Job `postgres` then runs the unit tests once more with `PROJECT_SQL_ENGINE =
'typeorm'` written into `src/config.env.ts`, the way a project switches: `config.env.spec.ts` removes every `NSC__*`
var, so only the constant puts its deployed cases on PostgreSQL. A change ships only when both jobs are green.

## Tooling

- **Formatter:** oxfmt (`pnpm run format`)
- **Linter:** oxlint (`pnpm run lint`), with `--deny-warnings`: every warning fails `lint` and `check`, among them an
  explicit `any`, a `@ts-expect-error` without a description of at least ten characters, `@ts-ignore` / `@ts-nocheck`,
  and `console.*` in `src/server/` (use Nest's `Logger`). The vendored core in `src/core/` is exempt from the first two
  (`.oxlintrc.json`). `lt server module` / `object` / `addProp` run `lint:fix` after generating and stop on a finding:
  use lt CLI >= 1.62.1, whose templates lint clean under these rules.
- **Tests:** vitest (`pnpm run test:e2e`)
- **Build:** tsc (`pnpm run build`)

## Module format: ES modules

The project is an ES module (`"type": "module"`, tsconfig `module`/`moduleResolution: nodenext`), like the
projects `nest new` generates since NestJS 12 (nest-server migration guide 11.43.x → 12.0.x §17). When writing code:

- Relative imports name the emitted file: `./user.service.js`, `./dir/index.js`, also in a dynamic `import()`.
- A type in a decorated signature that is not a class (`ServiceOptions`, `FileUpload`, mongoose's `Connection`)
  goes in `import type`. `isolatedModules` reports it as `TS1272`. A class that drives dependency injection stays a
  value import.
- A named import from a CommonJS package that Node cannot detect fails only at start-up (`does not provide an
  export named …`), not in the tests. Use `import type` for a type, otherwise the default import. `check` catches
  it in its `server-start` step.
- Two models that reference each other: type the decorated property as `WrapperType<X>` (from nest-server),
  otherwise ESM throws `Cannot access 'X' before initialization` at start-up.
- `import.meta.dirname` instead of `__dirname`; JSON through `import x from './x.json' with { type: 'json' }`.
- The dev start, `docs:ci` and the `migrate:*` scripts run TypeScript through nest-server's SWC loader
  (`node -r ./node_modules/@lenne.tech/nest-server/dist/core/modules/migrate/helpers/ts-compiler.js …`; vendor
  mode: `./src/core/modules/migrate/helpers/ts-compiler.js`). Keep exactly these paths: the lt CLI rewrites one
  into the other when it converts between the modes. There is no ts-node.

### `@UnifiedField`: declare the type where the compilers disagree

Without `type`, `@UnifiedField` takes a field's type from the `design:type` metadata. The build (`tsc`) writes it
with the type checker, the SWC loader of the dev start (`pnpm start`) file by file, and for some declarations the two
differ. **Since nest-server 12.9.0 a field without `type`, `isAny` or `enum` whose `design:type` is only `Object`
stops the boot** (`[@UnifiedField] "<Class>.<field>" has no explicit type …`), in the dev start and the deployed build
alike; 12.8.7 only warned. Before that, the dev API validated, documented and typed such a field as a nested object:
with `max?: null | number` it refused `max: 5` as "not an object", while the build accepted it.

| Declared type | SWC (dev start) | `tsc` (build) | Declare |
|---|---|---|---|
| `null \| number`, `boolean \| null` | `Object` | `Number`, `Boolean` | `type: () => Number` / `Boolean` |
| a type alias (`kind?: Kind`) | `Object` | what the alias resolves to | that runtime type, e.g. `type: () => String` |
| an enum of strings or of numbers (`status?: Status`) | the enum object | `String` / `Number` | `enum: Status` |
| an enum or `null` (`status?: Status \| null`) | `Object` | `String` / `Number` | `enum: Status` and `type: () => String` / `Number` |
| an enum mixing string and number members | `Object` | `Object` | `enum: Mixed` |
| an interface, a `Record`, `object` | `Object` | `Object` | `type: () => Object` (today's behaviour), or a class with `type: () => X` |
| `any`, `unknown`, a mixed union (`string \| number`) | `Object` | `Object` | `isAny: true` (any value), or `type: () => Object` |
| a class imported with `import type` | `Object` | `Object` | import it as a value, then `type: () => X` |

A plain enum needs only `enum` since nest-server 12.8.7: `@UnifiedField` reads the enum object SWC writes as
`String` / `Number`, like the build. A union with `null` is still `Object` under SWC.

`number`, `string`, `boolean`, `Date`, a class imported as a value and a union of string literals written in place
come out the same in both and need nothing. Code the lt CLI generates is safe already. A class field that still
fails the boot although the check passes is usually an import cycle: declare `type: () => X`.

`pnpm run check:unified-field-types` (part of `check`) finds every field the boot refuses and fails on it; `check:fix`
runs it with `-- --fix`, which writes the type the build already uses. A field it cannot fix (an interface, a
`Record`) it reports with what to declare. Its scope is `src`: run it once with `-- --include tests` for model
classes in test fixtures, which the boot refuses as well (the test run then fails). Under `strictNullChecks` a fixed
field is marked `[changes the deployed build]`: review it. Vendor mode runs the same check as
`node ./bin/check-unified-field-types.js`.

## Development

```bash
pnpm start                 # Start with migrations (local env)
pnpm run test:e2e          # Run E2E tests
pnpm run build             # Build for production
pnpm run check             # audit + format + lint + test + build + local-start
```

The last step (`check:server-start`) boots the built API, renders `/`, then sends SIGTERM and
requires exit code 0 within 10 s (`--graceful-shutdown=10`, Docker's default stop grace period). It runs with
`NSC__EXEC_AFTER_INIT=false`: the local block's `pnpm run docs:bootstrap` would otherwise keep the process alive
after the shutdown and time the docs build instead of the shutdown.
The server runs with a no-op SIGTERM listener preloaded, as node does as PID 1 in a container, so
the step goes red when `installGracefulShutdown()` in `src/main.ts` is missing or the shutdown hangs.
The port it starts the API on is free when allocated, not reserved. If another process binds it first, the
API dies with `EADDRINUSE` before it is up, and the step starts it again on a new port, up to three times. Only
when all three are taken does it fail, with `could not bind a port in 3 attempts (EADDRINUSE)`.

The fail-fast contract of the deployed envs (and that local envs need no `.env`) is a unit test in
`src/config.env.spec.ts`, so every `pnpm test` / `pnpm run check` verifies it.

`tests/startup-log-secrets.e2e-spec.ts` starts the application as `production` with invented credentials and fails when
one of them appears in stdout or stderr. It reads the credentials from the resolved configuration (whatever
`redactSecrets()` and `security.secretFields` mask), so a new one needs no change there: list its env var in
`REQUIRED_DEPLOYED_ENV_VARS` or `.env.example`, and a name the masker does not know in `security.secretFields`. Never log
`envConfig` or `ConfigService.config`; log `redactSecrets(value)`.

MongoDB must be running locally on default port (27017).

## Local Development (Parallel Projects)

This starter ships with env-aware URL configuration. To run multiple lt-projects on the same machine without colliding on `localhost:3000`/`localhost:3001` and without cross-wiring auth between projects:

```bash
lt dev init                    # once per project: idempotent ENV patches
                               # auto-runs `lt dev install` first if the machine
                               # isn't set up yet (one hop, no recursion)
lt dev install                 # one-time per machine: Caddy + local CA
                               # (inside a project it auto-runs init afterwards)
lt dev up                      # start API behind Caddy under https://api.<slug>.localhost
lt dev down                    # stop the detached process + remove Caddy block
lt dev status                  # show running PIDs + active URLs
lt dev status --all            # list all registered projects
lt dev doctor                  # diagnose Caddy / CA / DNS / port issues
```
First run in a fresh project: just `lt dev init` then `lt dev up`. (`lt dev migrate` still works as an alias for `init`.)

`lt dev up` exports the env vars the starter respects:

- `PORT` — internal API listen port (auto-allocated 4000+, never 3000)
- `BIND_ADDRESS` — bind hostname (default: 0.0.0.0)
- `BASE_URL` / `APP_URL` (also `NSC__BASE_URL` / `NSC__APP_URL`) — drive Better Auth `trustedOrigins` and `crossSubDomainCookies` automatically
- `NSC__MONGOOSE__URI` — MongoDB connection string (DB name comes from `lt.config.json` `dbName`)
- `NSC__DATABASE__URL` / `NSC__DATABASE__OWNER_URL` — on PostgreSQL the stack's own database (lt CLI >= 1.61.0); nest-server never reads `DATABASE_URL`
- `SMTP_HOST` / `SMTP_PORT` — optional mail relay overrides

Without `lt dev up`, the starter falls back to the hardcoded defaults (port 3000, `mongodb://127.0.0.1/<dbName>`). All env vars are optional — the starter runs without any of them set.

**Cross-subdomain cookies** are enabled in the local-baseline config when `BASE_URL` is set (e.g. `https://api.crm.localhost`). Better Auth auto-derives the cookie domain from `appUrl`/`baseUrl` (e.g. `.crm.localhost`), so cookies set on the API are visible to the App.

**Setting these manually** (e.g. in a non-lt-CLI environment) achieves the same result as `lt dev up`:

```bash
PORT=4010 BASE_URL=https://api.crm.localhost APP_URL=https://crm.localhost pnpm start
```

## Configuration model — `src/config.env.ts`

`src/config.env.ts` is the single source of truth for env-specific server options.
Read its JSDoc header before changing anything — it documents the design rules and
the "where to change what" guide. Quick map:

| Concern | Where to change |
|---------|-----------------|
| Defaults shared by every **deployed** env (`develop`/`test`/`production`) | `deployedConfig()` |
| Defaults shared by every **local** env (`local`/`e2e`/`ci`) | `localConfig()` |
| Per-env override (e.g. `local` disables roles, `e2e` drops cron jobs) | `options.config` argument when invoking the helper in the env matrix at the bottom |
| Required `NSC__*` env vars for deployed envs | `REQUIRED_DEPLOYED_ENV_VARS` table — single source for the runtime fail-fast guard AND the docs/error message |
| Operator knobs (booleans/numbers/CSV) | direct `process.env.X` reads in the helper bodies (`LEGACY_AUTH_ENABLED`, `CORS_ALLOWED_ORIGINS`, `SMTP_PORT`, `SMTP_SECURE`, `TWO_FACTOR_APP_NAME`, `BREVO_API_KEY`) |
| Log levels of the Nest logger (`log` and above when deployed, every level locally) | `resolveLogLevels()`, applied to the Nest logger while `config.env.ts` loads (before `CoreModule.forRoot()` runs); per deployment NestJS's own `NEST_LOG_LEVEL` |
| API documentation (`/swagger`, `/api-docs-json`): off when deployed, on locally (nest-server 12.7.0) | `swagger` stays unset in `deployedConfig()`; per deployment `NSC__SWAGGER=true` |
| Database: MongoDB (default) or PostgreSQL | `PROJECT_SQL_ENGINE` and `LOCAL_POSTGRES` at the top; per run or deployment `NSC__DATABASE__URL` / `__OWNER_URL` / `__SQL_ENGINE` |

### Secrets policy

- **Local-only envs** (`local`, `e2e`, `ci`): hardcoded public dummies inside `localConfig()` — the
  project must run completely without a `.env`. NEVER reuse these strings in deployments.
- **Deployed envs** (`develop`, `test`, `production`): NO secrets in this file. Operators set
  `NSC__*` env vars; missing values throw at startup with the full list of what is missing.

### Adding a new required deployed env var

1. Add an entry to `REQUIRED_DEPLOYED_ENV_VARS` (one line: `{ check, envVar }`).
2. Add the `NSC__*` line to `.env.example`.
3. Add a public dummy value for it to `WITHOUT_DATABASE` in `src/config.env.spec.ts`. The test
   "covers every unconditional requirement" stays red until you do; then `pnpm test` confirms that
   `develop`/`test`/`production` refuse to start without the var, name it in the error, and start
   once it is set. `COMPLETE` holds what a deployment WITHOUT opt-ins needs: every entry without a
   `condition`, and every one whose condition holds for the deployed baseline (`config.production`
   before any env var). That is `WITHOUT_DATABASE` plus the database the spec reads from
   `config.env.ts`: `MONGODB` (`NSC__MONGOOSE__URI`) by default, `POSTGRES` (both database URLs and the file store) with
   `PROJECT_SQL_ENGINE` set, so the spec holds for both settings. Any other conditional entry is not in
   `COMPLETE`; cover its opt-in case there (as the `PostgreSQL (database)` block does for the database
   URLs on a MongoDB project). The spec never names a `dbName`: the lt CLI renames them in
   `config.env.ts` only.

### Pipelines

- **Local-only envs are independent stages, not a pipeline.** Each is configured for one scenario
  (developer machine, `pnpm run test:e2e`, `pnpm run vitest:ci`).
- **Deployed envs follow the pipeline `develop → test → production`** — they share the exact
  same baseline so any misconfig surfaces in `develop`/`test` before reaching production.
- **`preview` is a deployed block outside that pipeline**, on the same baseline. It exists for
  `migrate:preview:up`, which the lt CLI writes into every project.
- **A `NODE_ENV` without a block in the matrix refuses to start**, and so does an empty one
  (`NODE_ENV=` or only spaces, e.g. from `NODE_ENV=${NODE_ENV}` in a compose file). Up to nest-server
  12.6.x it would have run on the `local` block, dummy secrets included; since 12.7.0 nest-server
  refuses both itself, and the starter's check still runs first and names `src/config.env.ts`. Keep its
  two messages unchanged: nest-server's migration guide (12.6.x → 12.7.x, §1) tells projects to search
  for them. Only an unset `NODE_ENV` means `local`. A new stage (e.g. `staging`) gets its own
  `deployedConfig(...)` entry; the required-var check covers every env that is not local. A refused
  start exits before the API listens; whether the stage goes down depends on the platform (README,
  "Deployment with deploy.party").

## Framework: @lenne.tech/nest-server

This starter is the canonical base used by `lt fullstack init` and
`lt server create` for **both** framework consumption modes:

- **npm mode (default):** `@lenne.tech/nest-server` is installed as
  an npm dependency; framework code lives in
  `node_modules/@lenne.tech/nest-server/`.
- **vendor mode:** after cloning this starter, the lt CLI runs
  `convertCloneToVendored()` which clones the nest-server repo into
  `/tmp`, copies its `src/core/` tree (+ flatten-fix) into
  `<project>/src/core/`, removes the `@lenne.tech/nest-server` npm dep,
  merges upstream transitive deps, rewrites all consumer imports from
  `'@lenne.tech/nest-server'` to relative paths, writes
  `src/core/VENDOR.md`, and wires vendor maintenance scripts. In
  vendor mode the CLI also prepends a `<!-- lt-vendor-marker -->`
  block at the top of this CLAUDE.md at init time.

**Auto-detect:** `test -f <api-root>/src/core/VENDOR.md` → vendor mode.
`lt status`, `lt fullstack update`, `lt server module/object/addProp/
test/permissions` all detect the mode via this check. Generated code
follows the project's mode automatically — no manual flag after init.

### Vendor Modification Policy

The vendored core exists so Claude Code can read framework internals
directly — it is a **comprehension aid**, not a fork. Only edit
`src/core/` when the change is **generally useful to every
nest-server consumer**:

- Bugfixes that apply to every consumer
- Broad framework enhancements
- Security vulnerability fixes
- Build/TypeScript compatibility fixes every consumer would hit

**Everything else stays out of `src/core/`.** Project-specific
business rules, customer enums, and proprietary integrations belong
in project code via modification, inheritance, extension, or
`ICoreModuleOverrides`.

**Generally-useful changes MUST be submitted as an upstream PR** to
`github.com/lenneTech/nest-server`. Run
`/lt-dev:backend:contribute-nest-server-core` to prepare the PR —
the agent filters cosmetic commits, categorizes each local change as
upstream-candidate vs. project-specific, and writes PR drafts for
human review. Letting useful fixes rot in a single project's vendor
tree is an anti-pattern: they belong upstream so every consumer
benefits and the local patch disappears on the next sync.

### Framework source files

Read the framework source at these paths. **Path prefix depends on mode:**

- **npm mode:** `node_modules/@lenne.tech/nest-server/<path>`
- **vendor mode:** `<path>` relative to the api root, where
  `src/core/` is the framework tree (so
  `src/core/common/services/crud.service.ts` instead of
  `node_modules/@lenne.tech/nest-server/src/core/common/services/crud.service.ts`)

| File                                                      | Purpose                                                                         |
|-----------------------------------------------------------|---------------------------------------------------------------------------------|
| `CLAUDE.md` (npm) / `src/core/VENDOR.md` (vendor)         | Framework rules (npm) / vendor baseline + patch log (vendor)                    |
| `FRAMEWORK-API.md` (npm only)                             | Compact API reference (interfaces, method signatures)                           |
| `src/core.module.ts`                                      | CoreModule.forRoot() — all module registration logic                            |
| `src/core/common/interfaces/server-options.interface.ts`  | ALL config interfaces (IServerOptions, IBetterAuth, ICoreModuleOverrides, etc.) |
| `src/core/common/interfaces/service-options.interface.ts` | ServiceOptions interface for service method calls                               |
| `src/core/common/services/crud.service.ts`                | CrudService base class — ALL services extend this                               |
| `src/core/modules/*/INTEGRATION-CHECKLIST.md`             | Per-module integration steps                                                    |
| `src/core/modules/*/README.md`                            | Per-module documentation                                                        |
| `docs/REQUEST-LIFECYCLE.md` (npm only)                    | Complete request lifecycle, interceptor chain, decorator reference              |
| `.claude/rules/` (npm only)                               | 11 rule files covering architecture, security, testing, modules                 |

### Updating the framework

- **npm mode:** `/lt-dev:backend:update-nest-server` (bumps
  `package.json`, walks migration guides).
- **vendor mode:** `/lt-dev:backend:update-nest-server-core` (clones
  upstream, computes delta vs baseline, applies hunks, re-runs
  flatten-fix).

The generic `nest-server-updater` auto-delegates to `-core` when it
detects a vendored project (`src/core/VENDOR.md` present). In
practice, users always run `/lt-dev:backend:update-nest-server` and
the right flow kicks in automatically.

**In THIS repository, the `version` field mirrors the framework
version.** `package.json` `version` must equal the
`@lenne.tech/nest-server` version in `dependencies` — the starter is
not a separately versioned product, it is the template for exactly one
framework release, so a bump raises BOTH fields:

```json
"version": "11.41.0",
"@lenne.tech/nest-server": "11.41.0"
```

`spectaql.yml` inherits `version` via the `spectaql:sync` step, so
leaving it behind also leaves the GraphQL docs advertising the old
release.

**The starter follows nest-server, release for release** (owner rule,
Kai, 2026-11-03):

1. **Same number.** `version` equals the `@lenne.tech/nest-server`
   version, as above.
2. **Every nest-server version gets its starter version.** Each version
   published to npm is followed by the bump commit `Updated to
   nest-server version <X.Y.Z>`, tagged `v<X.Y.Z>` by
   `.github/workflows/tag.yml`, also when the bump is the only change.
   That includes nest-server's maintenance line (`release/11.x`,
   dist-tag `latest-11`), which the starter follows on a branch of the
   same name. A downstream route that skips the starter leaves a gap
   in the tag series; close it before the next release.
3. **Nothing else changes the version.** Starter changes between two
   nest-server releases are committed and pushed with a normal message
   and leave `version` as it is: no patch bump, no starter-only
   release, no tag (`tag.yml` finds the tag in place and does nothing).
   They ship under the next nest-server version.
4. **Both databases green.** A release (and every push to `main`)
   needs both CI jobs of `.github/workflows/test.yml` green: `check`
   (MongoDB) and `postgres` (PostgreSQL). `tag.yml` does not wait for
   them, so this is checked before the push, not by the tag.

**This rule does NOT apply to projects generated from this starter.**
There the project carries its own version and upgrades the framework
independently — the two fields are expected to differ. That is also
why there is deliberately **no guard** for it in `scripts/check.mjs`:
the check script ships with the template, so a guard would travel into
every generated project and fail there on a perfectly correct state.
Verify by hand before committing a bump here:

```bash
node -e "const p=require('./package.json');process.exit(p.version===p.dependencies['@lenne.tech/nest-server']?0:1)" \
  && echo "version matches" || echo "MISMATCH"
```

### Native MongoDB Driver — Security Rules

**NEVER** use `model.collection.*` or `model.db.*` methods — these bypass all Mongoose plugins (Tenant, Audit,
RoleGuard, Password). Use Mongoose Model methods instead:

- `Model.insertMany([doc])` instead of `collection.insertOne(doc)`
- `Model.bulkWrite(ops)` instead of `collection.bulkWrite(ops)`
- `Model.updateMany(f, u)` instead of `collection.updateMany(f, u)`

If native access is unavoidable: use `this.getNativeCollection(reason)` or `this.getNativeDb(reason)` from CrudService.

`connection.db.collection()` is only allowed for schema-less collections (OAuth, BetterAuth, MCP) and read-only
aggregations. Never for write operations on tenant-scoped collections.

Details: `node_modules/@lenne.tech/nest-server/docs/native-driver-security.md`

### Mongoose Index Placement

**Rule:** Single-field indexes live on the property. `Schema.index()` is reserved for compound (multi-field) indexes only.

1. **Single-field indexes** → declare directly on the property via `@Prop({ index: true })` or `@UnifiedField({ mongoose: { index: true } })`. Keeps all property info in one place and visible during code review.

2. **Framework-managed indexes** → do NOT set manually. Example: `tenantId` is automatically indexed by the `mongooseTenantPlugin` in `@lenne.tech/nest-server`. Adding `index: true` on `tenantId` triggers Mongoose `"Duplicate schema index"` warnings.

3. **Compound (multi-field) indexes** → only these belong in `Schema.index({ field1: 1, field2: 1 })` after `SchemaFactory.createForClass(...)`. This is the only acceptable use of `Schema.index()`.

4. **TTL indexes** → declare inline: `@Prop({ required: true, index: { expireAfterSeconds: 3600 } })`. Do NOT add a separate `Schema.index()` call — it duplicates the index.

5. **`unique: true` implies an index** → no additional `Schema.index({ field: 1 }, { unique: true })` needed.

**Why:** Hidden `Schema.index()` calls at the bottom of the file are easy to miss, leading to duplicate definitions and Mongoose warnings when multiple developers touch the same model. Add a short comment next to framework-managed fields explaining the index is auto-created.

### CrudService process() — Memory Considerations

The `process()` pipeline adds memory overhead per call. Under high traffic or in service cascades this can cause memory
issues. If this happens, bypass `process()` while keeping Mongoose plugins active:

**Use CrudService** for user-facing APIs (authorization + field filtering needed).
**Use direct Mongoose** for system-internal code (processors, crons) where no user context exists:
- `Model.create(input)` instead of `CrudService.create(input)` — 3x faster, 9x less memory than `save()`
- `Model.findByIdAndUpdate(id, input).lean()` instead of `CrudService.update(id, input)` — fastest update
- `Model.findById(id).lean()` instead of `getForce(id)` — 5x less memory in high-frequency paths

For high-frequency paths (monitoring, metrics): defer complex logic (incidents, notifications) to cron/queue, avoid
service cascades, use lean queries for WebSocket data.

**NEVER** pass Mongoose SubDocument Arrays (e.g. `entity.logs`, `entity.comments`) through `CrudService.update()` — not even in controllers. The Proxy-wrapped subdocuments cause OOM when `clone()` (rfdc) and `processDeep()` trigger Proxy getters on every property. Use `CrudService.pushToArray()` / `pullFromArray()` instead (preferred), or direct `$push` / `$set` via `Model.findByIdAndUpdate()` for combined operations.

**NEVER** bypass Mongoose entirely via `collection.*` — see above. Details:
`node_modules/@lenne.tech/nest-server/docs/process-performance-optimization.md`

### Session tokens in IAM answers

Since nest-server 12.7.0, `GET /iam/list-sessions` names each session by `id` and carries no `token`, in every
mode (12.6.1 already took the session token out of the other IAM answers the framework forwards). A "signed-in
devices" screen revokes a session with `POST /iam/revoke-session` and `{ sessionId: session.id }`; `{ token }` still
works for a client that holds one. Better-Auth's `authClient.revokeSession({ token })` types only the token, so send
that request yourself. Tests read the session token from the Set-Cookie header (`TestHelper.extractSessionToken`),
never from a response body.

### Images in the size a page shows them (nest-server 12.24.1+)

`file.imageVariants` is on (`PROJECT_FILE` in `src/config.env.ts`, package `sharp`): `GET /files/id/:id?w=640` and
`GET /files/:filename?w=640` answer with a WebP at most that wide (160, 320, 640, 960, 1280, 1920; another width is a
400), after the same role and `checkRights()` decision as without `w`. Never deliver an original into a page: use `?w=`
in `src` / `srcset`, and offer the dimensions as an output field of type `CoreImageSize`
(`fileService.getImageSizeInTime(id, serviceOptions)`), so the page reserves the space. A download route of your own
calls `fileService.getImageVariant(id, width, serviceOptions)`. Do not build a second conversion with `sharp`.

### Route roles (nest-server 12.17.0+)

`@Roles()` on the controller or resolver class is the restrictive default; `@Roles()` on a handler adds to it
(`security.routeRoles.combine: 'extend'` in `src/config.env.ts`). A handler narrower than an opening class role
(`S_USER`, `S_EVERYONE`) is decided by the handler alone and named at boot (log context `RouteRoles`); state the
intent with `@Roles(RoleEnum.ADMIN, { combine: 'override' })`. A public route says `@Roles(RoleEnum.S_EVERYONE)`.
`S_SELF` on a route grants when the route's `id` (path parameter, GraphQL or agent/MCP argument, never the body) is
the caller's own id, decided alike by every guard.

Never guard a route with `@Restricted()` alone: it restricts fields. The guards read it only where no `@Roles()`
exists (`restrictedFallback`), and the boot names such routes. An AI tool that performs a route's action takes that
route's roles with `rolesOfRoute(Controller, 'method')`.

### Rules

1. **ALWAYS read actual source code** from `node_modules/@lenne.tech/nest-server/` before guessing framework behavior
2. **NEVER re-implement** functionality that nest-server already provides — check CrudService first
3. **When extending a Core* class**, read the parent class source first to understand protected helpers and super()
   calls
4. **Use `ICoreModuleOverrides`** parameter on `CoreModule.forRoot()` to customize modules — never call `forRoot()`
   twice
5. **When debugging framework errors**, start by reading the relevant source file, not by guessing
6. **Read `FRAMEWORK-API.md`** for a quick overview of all available interfaces, config options, and method signatures
