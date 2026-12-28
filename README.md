# Starter for lenne.Tech Nest Server

This is the starter kit for the [lenne.Tech Nest Server](https://github.com/lenneTech/nest-server).

It contains everything you need to get started right away and a few code examples to help you create your own modules.

In combination with Angular (see [lenne.Tech Angular example](https://github.com/lenneTech/angular-example)
incl. [ng-base](https://github.com/lenneTech/ng-base/tree/main/projects/ng-base/README.md)) the Nest Server is an ideal
basis for your next project.

For efficient handling we recommend using the [lenne.Tech CLI](https://github.com/lenneTech/cli) 
to initialize a new project and create modules and module elements.

This starter is regularly updated to the latest version of the Nest server. This makes it ideal for viewing the changes 
and applying them to your own project (see [Update Notes](update)).

[![License](https://img.shields.io/github/license/lenneTech/nest-server-starter)](/LICENSE)

## Requirements

- [Node.js](https://nodejs.org):
  the runtime environment for your server

- [pnpm](https://pnpm.io):
  the package manager for your dependencies

- [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git):  
  the version control system for your source code

- [MongoDB](https://docs.mongodb.com/manual/installation/#mongodb-community-edition-installation-tutorials)
  (the default) or [PostgreSQL](https://www.postgresql.org) 15+ (see [Database](#database-mongodb-or-postgresql)):  
  the database for your objects

## 1. Install the starter kit via [CLI](https://github.com/lenneTech/cli)

```
$ pnpm add -g @lenne.tech/cli
$ lt server create <ServerName>
$ cd <ServerName>
```

## 2. Start the server

```
$ pnpm run start:dev
```

## 3. Extend the server

Since the server is based on [Nest](https://nestjs.com/), you can find all information about extending your server
in the [documentation of Nest](https://docs.nestjs.com/).

To create a new Module with model, inputs, resolver and service you can use the [CLI](https://github.com/lenneTech/cli)
(lt CLI >= 1.62.1: `pnpm run lint` fails on every warning, and older versions generate code it rejects):

```
$ lt server module <ModuleName>
```

We are currently working on a documentation of the extensions and auxiliary classes that the
[lenne.Tech Nest Server](https://github.com/lenneTech/nest-server) contains. As long as this is not yet available,
have a look at the [source code](https://github.com/lenneTech/nest-server/tree/master/src/core).
There you will find a lot of things that will help you to extend your server, such as:

- [GraphQL scalars](https://github.com/lenneTech/nest-server/tree/master/src/core/common/scalars)
- [Filter and pagination](https://github.com/lenneTech/nest-server/tree/master/src/core/common/args)
- [Decorators for restrictions and roles](https://github.com/lenneTech/nest-server/tree/master/src/core/common/decorators)
- [Authorisation handling](https://github.com/lenneTech/nest-server/tree/master/src/core/modules/auth)
- [Ready to use user module](https://github.com/lenneTech/nest-server/tree/master/src/core/modules/user)
- [Common helpers](https://github.com/lenneTech/nest-server/tree/master/src/core/common/helpers) and
  [helpers for tests](https://github.com/lenneTech/nest-server/blob/master/src/test/test.helper.ts)
- ...

## Further information

### Running the app

```bash
# Development
$ pnpm start

# Watch mode
$ pnpm run start:dev

# Production mode
$ pnpm run start:prod
```

### Test

```bash
# e2e tests
$ pnpm run test:e2e
```

Configuration for testing:
```
Node interpreter: /user/local/bin/node
Vitest package: FULL_PATH_TO_PROJECT_DIR/node_modules/vitest
Working directory: FULL_PATH_TO_PROJECT_DIR
Vitest config: vitest-e2e.config.ts
```
see [E2E-Tests.run.xml](.run/E2E-Tests.run.xml)

## Database: MongoDB or PostgreSQL

MongoDB is the default and needs nothing: the local environments expect it on `127.0.0.1:27017`. The same codebase
also runs on **PostgreSQL** (nest-server 12.1.0+). The modules register their models through
`CorePersistenceModule.forFeature()`, so the configuration decides where they are stored. Nothing else changes:
the same services, controllers, resolvers and tests run on both databases.

### Switching to PostgreSQL

| Scope | How |
|-------|-----|
| Every environment, in code | `const PROJECT_SQL_ENGINE = 'typeorm'` in `src/config.env.ts` (or `'kysely'` / `'drizzle'`, each with its package) |
| One deployment | `NSC__DATABASE__URL` and `NSC__DATABASE__OWNER_URL`, optionally `NSC__DATABASE__SQL_ENGINE` |
| One local run | `NSC__DATABASE__SQL_ENGINE=typeorm` alone: the local envs then use the PostgreSQL of `docker-compose.yml` |

Locally:

```bash
docker compose --profile postgres up -d --no-recreate   # PostgreSQL 18 on 127.0.0.1:5433, shared by every project
NSC__DATABASE__SQL_ENGINE=typeorm pnpm start
NSC__DATABASE__SQL_ENGINE=typeorm pnpm run test:e2e
```

Like mongod on 27017, this is one server per machine: every lt project uses the same container and volume (compose
project `lt-postgres`), each with databases of its own. `POSTGRES_APP_DATABASES` in `docker-compose.yml` names the
database of the `local` env and has to equal `dbName` of the `local` block in `src/config.env.ts`; a project created
from this starter sets its own name there. Only the first start on this machine creates it. Every further project
gets its database from `lt dev up` (lt CLI >= 1.61.0), or creates it once by hand:
`docker compose --profile postgres exec postgres createdb -U nest_owner <dbName>`. Started from a further project,
`docker compose --profile postgres up -d --no-recreate` leaves a running server alone; a plain `up` recreates the
container from that project's file (the data stay). `down -v` drops the local databases of all projects.

A server started from a copy of `docker-compose.yml` without `name:` (the starter 12.12.0 and projects created from
it) runs under a compose project of its own and keeps 5433, so `up` fails with `port is already allocated`. Stop it
once in the folder it was started from (`docker compose --profile postgres down`), then start the shared one. Its
databases stay in that project's old volume: a project then gets its local database on the shared server as above.

With PostgreSQL configured, the local environments connect to no MongoDB at all, also when the shell exports
`NSC__MONGOOSE__URI` (as `lt dev up` does). `lt dev up` (lt CLI >= 1.61.0) gives every ticket and test stack a
database of its own; the base stack keeps the one of the `local` env. The e2e suite creates a database per run and worker as the owner role
and drops it again, exactly as it does on MongoDB.

Single models can stay in MongoDB: `database.models` lists them, with `NSC__MONGOOSE__URI` set beside it. The
commented `database` block in `deployedConfig()` of `src/config.env.ts` shows it.

### Two roles

| Role | Variable | Rights |
|------|----------|--------|
| owner | `NSC__DATABASE__OWNER_URL` | Owns the tables. nest-server uses it only to create and evolve the schema at boot; the migrations run with it. |
| application | `NSC__DATABASE__URL` | Every request. Owns nothing, neither superuser nor `BYPASSRLS`, so row-level security binds it. The boot refuses a role that could get around it. |

`docker/postgres/initdb/10-roles.sh` creates both, locally and in CI. For a deployment, run it with
`POSTGRES_TEST_RIGHTS=false` and passwords of your own in `POSTGRES_OWNER_PASSWORD` and `POSTGRES_APP_PASSWORD`: the
owner then gets no `CREATEDB` and no `pg_signal_backend`, which only the e2e suite needs, and the script refuses the
public dummy passwords of `docker-compose.yml`. `tests/postgres-roles.e2e-spec.ts` checks that the application role cannot bypass row-level security.

The short form `database: 'postgres://…'` names only the application role. Without the owner, nest-server creates and
evolves no table and the migrations have no role to run as, so the deployed envs refuse it and ask for
`NSC__DATABASE__OWNER_URL`.

### What differs

- **Required in deployed envs:** `NSC__DATABASE__URL` and `NSC__DATABASE__OWNER_URL` instead of `NSC__MONGOOSE__URI`
  (`REQUIRED_DEPLOYED_ENV_VARS` in `src/config.env.ts`).
- **Migrations:** `pnpm run migrate:create:sql <name>` writes a migration that runs SQL as the owner role. The state
  lives in the table `lt_migrations` instead of the collection `migrations` (`migrations-utils/database-url.js`).
  The schema itself needs no migration as long as nest-server can apply a change safely; it stops the boot with
  suggested statements when it cannot.
- **File storage:** the derived driver is `filesystem` (`uploads/files`) instead of GridFS. That directory is pod-local,
  and in a container the next deploy replaces it, so a deployed env refuses to start until it names its store:
  `NSC__FILE__STORAGE=filesystem` with `NSC__FILE__STORAGE_DIR` on a mounted volume, or `s3` (`NSC__S3__BUCKET`).
- **Packages:** the starter declares both sets, `mongoose`, `@nestjs/mongoose` and `mongodb` as well as `pg` and
  `typeorm`, so either variant runs without an install step.

Moving an existing MongoDB deployment is a data migration; nothing is copied by itself. MySQL 8.4 and MariaDB 11.8 run
on nest-server too, but are not part of this template: they have no row-level security. Details: nest-server
migration guide 12.0.x → 12.1.x, §3.

## Docker

The project includes a production-ready multi-stage Dockerfile. It works both as a standalone project and inside a monorepo created with `lt fullstack init`.

### Build & Run

```bash
# Standalone
docker build -t api .
docker run -e NSC__MONGOOSE__URI=mongodb://host:27017/mydb -p 3000:3000 api

# On PostgreSQL (plus the other required NSC__* variables of a deployed env)
docker run -e NSC__DATABASE__URL=postgres://app_role:…@host:5432/mydb \
  -e NSC__DATABASE__OWNER_URL=postgres://owner_role:…@host:5432/mydb -p 3000:3000 api

# Monorepo (build context = monorepo root)
docker build --build-arg API_DIR=projects/api -t api .
```

### What it does

1. **deps** (build platform): installs the dependencies with pnpm once, compiles nothing
2. **builder** (build platform): compiles TypeScript
3. **prod-deps** (build platform, next to the build): installs the production dependencies for the target
   platform (`--os=linux --cpu=<amd64|arm64> --libc=musl`); bcrypt comes from its prebuilt binary
4. **runner** (target platform): minimal Alpine image, non-root user, checks that bcrypt and sharp load, runs migrations on
   startup

Only the runner runs on the target platform, so a multi-arch build, or `docker build --platform linux/amd64` on an
Apple Silicon Mac, emulates nothing but that stage. The build needs BuildKit (the default builder of Docker Engine 23+,
`docker buildx` and Compose v2) and targets amd64 and arm64. A native module you add to the production dependencies
needs prebuilt binaries for linux-x64 and linux-arm64 (musl); nothing is compiled in the image.

### Build identity

Two build args identify the running build. The CI sets both; locally they stay empty:

| Build arg | Value | Reported as |
|---|---|---|
| `APP_VERSION_COMMIT` | the CI commit SHA | `commit` in `GET /meta` and the `/health-check` build indicator (machines compare it) |
| `APP_VERSION_BUILD` | the CI pipeline counter (`CI_PIPELINE_IID`) | `build`, and `version` becomes `<Major>.<Minor>.<Build>` |

Major.Minor come from `src/meta.json` and are raised by hand in the change that warrants it; the build number
takes the patch position. The deploy pipeline passes both, the lt-monorepo CI on TurboOps for example. Nothing is
committed back for a version: no release commit, no tag, no token.

```bash
docker build --build-arg APP_VERSION_COMMIT=$CI_COMMIT_SHA --build-arg APP_VERSION_BUILD=$CI_PIPELINE_IID -t api .
```

### Files

| File | Purpose |
|------|---------|
| `Dockerfile` | Multi-stage production build |
| `docker-entrypoint.sh` | Runs DB migrations before server start |
| `docker-compose.yml` | The optional PostgreSQL service for development (profile `postgres`) |
| `docker/postgres/initdb/10-roles.sh` | Creates the owner and the application role of PostgreSQL |
| `.dockerignore` | Excludes node_modules, dist, tests, key material, `.env*`, and local runtime state (`uploads` — the TUS staging dir holding real user documents — plus `.lt-dev`) from the build context. Inert in an lt-monorepo: see the file's header. |

### Environment

The migration store reads the compiled configuration, and the environment where none is loadable: the MongoDB URI from `NSC__MONGOOSE__URI`, or on PostgreSQL the owner role from `NSC__DATABASE__OWNER_URL`. The migrations therefore run as the owner, before the server starts.

| Variable | Default | Effect |
|----------|---------|--------|
| `MIGRATE_FAILURE_POLICY` | `abort` | What a migration that **ran and failed** does, and an image that bundles migrations but **holds no migrate CLI**. `abort` refuses the start, so the container never serves against a possibly half-applied or unmigrated schema. `warn` starts the server anyway. An unknown value falls back to `abort`. |
| `MIGRATIONS_ALLOW_FAILURE` | unset | `true` is the per-deploy short form of `MIGRATE_FAILURE_POLICY=warn`. The long form wins when both are set. |

A failed schema migration is otherwise indistinguishable from a good deploy: health check 200, the right commit on `/meta`, `turbo deploy --wait` converging — over an app working against empty collections Mongoose created at boot. So `abort` is the default, the same as in `@lenne.tech/nest-server`'s own entrypoint, and allowing failures is a deliberate exception for one deploy: set `MIGRATIONS_ALLOW_FAILURE=true`, and unset it once the migration is fixed.

What never blocks the start: nothing bundled, and a recorded migration whose **file is gone** — migrations that ran everywhere are often pruned later, and the migrate CLI reports those as a warning (only `NSC__MIGRATE__STRICT=true` makes them an error).

Migrations bundled but no migrate CLI in the image is a broken build, and the entrypoint refuses the start like a failed migration. It looks for the CLI in three places: `node_modules/.bin/migrate` (npm mode, the bin of `@lenne.tech/nest-server`), `dist/bin/migrate.js` (vendor mode, copied by `copy:bin`), and the framework's compiled CLI `dist/src/core/modules/migrate/cli/migrate-cli.js` (vendor mode, also without `copy:bin`). Rebuild the image, or set `MIGRATIONS_ALLOW_FAILURE=true` to start one deploy without the migrations. Earlier versions of the entrypoint skipped them silently and started.

## Debugging

Configuration for debugging is:
```
Node interpreter: /user/local/bin/node
Node parameters: node_modules/@nestjs/cli/bin/nest.js start --debug --watch
Working directory: FULL_PATH_TO_PROJECT_DIR
JavaScript file: src/main.ts
```
see [Debug.run.xml](.run/Debug.run.xml)

## Configuration

The configuration of the server is done via `src/config.env.ts`. The file is structured into two
helper functions and an environment matrix; the full philosophy and a "where to change what" guide
sit in the file's JSDoc header. Read that first when you're not sure where a value comes from.

### Environments

| Env | Type | Secrets | Runs without `.env` |
|-----|------|---------|---------------------|
| `local` | local-only — developer machine | hardcoded public dummies | yes |
| `e2e` | local-only — used by `pnpm run test:e2e` | hardcoded public dummies | yes |
| `ci` | local-only — used by `pnpm run vitest:ci` | hardcoded public dummies | yes |
| `develop` | deployed (first stage) | **must** come from `NSC__*` env vars | no — fails fast |
| `test` | deployed (staging stage) | **must** come from `NSC__*` env vars | no — fails fast |
| `production` | deployed (final stage) | **must** come from `NSC__*` env vars | no — fails fast |

Local-only envs are independent stages, not a pipeline — each is configured for a specific scenario
(developer machine, test runs, CI runs). Deployed envs share the exact same baseline (`deployedConfig`)
and follow the pipeline `develop → test → production`, so any misconfiguration surfaces in `develop`
or `test` long before it reaches production.

### Environment variables

Three ways to override or extend the resolved config:

1. **`NSC__`-prefixed env vars** *(recommended for secrets/URLs)* — auto-merged into the config tree
   by `getEnvironmentConfig`. Path mapping: `NSC__FOO__BAR` → `config.foo.bar`; single underscore =
   camelCase boundary (so `NSC__BETTER_AUTH__SECRET` → `config.betterAuth.secret`).
2. **`NEST_SERVER_CONFIG` JSON** — a multiline JSON string that is parsed and deep-merged into the
   config (lodash `mergeWith`, arrays are replaced not concatenated).
3. **Direct `process.env` reads in `config.env.ts`** — only used for values that need parsing
   (booleans, numbers, comma-separated lists). Examples: `LEGACY_AUTH_ENABLED`, `CORS_ALLOWED_ORIGINS`,
   `SMTP_PORT`, `SMTP_SECURE`.

### Secrets policy

For deployed envs, `src/config.env.ts` contains **no secrets, no fallback values, no `process.env.*`
reads for sensitive paths**. Operators set them via `NSC__*` env vars; if any required value is
missing, the server throws at startup with a list of all missing variables. The full list is
maintained in a single place (`REQUIRED_DEPLOYED_ENV_VARS` in `config.env.ts`) and is the source of
truth for both the runtime guard and the inline documentation.

See `.env.example` for the complete catalog of required and optional env vars.

### Verifying configurations

`src/config.env.spec.ts` checks the contract on every `pnpm test`: `develop`, `test` and
`production` refuse to start while a required `NSC__*` var is missing and name every missing one,
on MongoDB and on PostgreSQL; `local`, `e2e` and `ci` start without any of them.

`tests/startup-log-secrets.e2e-spec.ts` starts the application with invented credentials and fails when one of them
appears in its output. Credentials you add to `config.env.ts` or `.env.example` are covered without a change to the test.

### API documentation (Swagger)

Since nest-server 12.7.0, `setupSwagger()` in `src/main.ts` serves `/swagger` and `/api-docs-json`
only in `local`, `e2e` and `ci`. On `develop`, `test`, `preview` and `production` both answer 404,
because the document lists every route, the roles it requires and every input shape. To show it on
one deployment, e.g. for a client generator that reads `/api-docs-json` there, set `NSC__SWAGGER=true`
for that deployment. `src/config.env.ts` leaves `swagger` unset on purpose. The API-token view
(`/swagger-api-tokens`) is not switched on in this starter; with `apiTokenView: true` in the same
call it follows the same switch.

## Test & debug the NestServer package in this project
Use `pnpm link` to include the local NestJS server in the project.

1. clone [NestServer](https://github.com/lenneTech/nest-server): `git clone https://github.com/lenneTech/nest-server.git`
2. go to the nest-server folder (`cd nest-server`), install the packages via `pnpm install` and start the nest server in watch mode: `pnpm run watch`
3. link the nest server live package to this project via `pnpm run link:nest-server` and start the server: `pnpm start`
4. unlink the nest-server live package and use the normal package again when you are done: `pnpm run unlink:nest-server`

## Deployment with deploy.party

This project is prepared for deployment with deploy.party.

Example configuration for deploy.party (productive):

| Key                  | Value                                              |
|----------------------|----------------------------------------------------|
| Source               | GitLab                                             |  
| Repository           | my-repo                                            |
| Branch               | main                                               |
| Registry             | localhost                                          |
| Name                 | api                                                |
| URL                  | api.my-domain.com                                  |
| Type                 | Node                                               |
| Base image           | node:24.24.0                                       |
| Custom image command | RUN apt-get install -y tzdata curl                 |
|                      | ENV TZ Europe/Berlin                               |
| Base directory       | ./projects/api                                     |
| Install command      | pnpm install                                       |
| Build command        | pnpm run build                                     |
| Start command        | pnpm run dp:prod                                   |
| Healthcheck command  | curl --fail http://localhost:3000/meta \|\| exit 1 |
| Port                 | 3000                                               |
| Enable SSL           | true                                               |

`dp:prod` runs `migrate:prod:up` before it starts the server, and the deployed migrate scripts
(`migrate:{develop,test,preview,prod}:up`) apply the **compiled** migrations from `dist/` — the same
way `docker-entrypoint.sh` does. So they need the build above to have run, and they work in a tree
installed with `pnpm install --prod`, where `@swc/core` (the TypeScript loader's compiler) is absent. Called without a build they stop with
a message instead of reporting a migration run that never happened.

On a developer machine use `pnpm run migrate:up` (and `migrate:down` / `migrate:list`) instead: those
run the TypeScript sources through nest-server's SWC loader and need no build.

**When the API refuses to start.** It does so when a required `NSC__*` variable is missing (see
`.env.example`), and when `NODE_ENV` is empty or names an env without a block in `src/config.env.ts`.
The `dp:*` scripts set `NODE_ENV` themselves (`develop`, `test`, `production`), so the variables are
the usual cause. The process exits before it listens, and deploy.party still reports the build as
successful, because it checks nothing after the deploy. With a healthcheck command, Docker Swarm keeps
the previous version running (read from deploy.party's source, not verified live); without one, a
refused start takes the stage down, and so does the first deploy of a new stage, which has no previous
version. Check the stage's variables against `.env.example` before you deploy, and open the
application afterwards.

## Documentation
The GraphQL API documentation (SpectaQL) can be generated automatically; the REST API documents itself
under `/swagger` (see "API documentation (Swagger)" above).

```bash
# generate the GraphQL documentation and open it in the browser
$ pnpm run docs
```

## Update
An update to a new Nest Sever version can be done as follows:

1. set the new Nest Server version in the package.json under `{dependencies: {"@lenne.tech/nest-server": "NEW_VERSON" }}`.
2. run `pnpm run update`
3. adjust project according to changes in git history from nest server
4. run tests via `pnpm run test:e2e`, build via `pnpm run build` and start the server with `pnpm start` to check if everything is working

Since this starter is regularly updated, it is ideal as a template for the changes to be made in your own project. 
Simply compare the current version in the Git history of this starter with the version that was previously used in 
the project and adapt your own project accordingly.

## Planned enhancements:

- Documentation of extensions and auxiliary classes

## Thanks

Many thanks to the developers of [Nest](https://github.com/nestjs/nest)
and all the developers whose packages are used here.

## License

MIT - see LICENSE
