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
  (or any other database compatible with [MikroORM](https://mikro-orm.io)):  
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

To create a new Module with model, inputs, resolver and service you can use the [CLI](https://github.com/lenneTech/cli):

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

## Docker

The project includes a production-ready multi-stage Dockerfile. It works both as a standalone project and inside a monorepo created with `lt fullstack init`.

### Build & Run

```bash
# Standalone
docker build -t api .
docker run -e NSC__MONGOOSE__URI=mongodb://host:27017/mydb -p 3000:3000 api

# Monorepo (build context = monorepo root)
docker build --build-arg API_DIR=projects/api -t api .
```

### What it does

1. **Stage 1 (deps):** Installs dependencies with pnpm, rebuilds bcrypt native addon
2. **Stage 2 (build):** Compiles TypeScript, removes devDependencies
3. **Stage 3 (runner):** Minimal Alpine image, non-root user, runs migrations on startup

### Files

| File | Purpose |
|------|---------|
| `Dockerfile` | Multi-stage production build |
| `docker-entrypoint.sh` | Runs DB migrations before server start |
| `.dockerignore` | Excludes node_modules, dist, tests, key material, `.env*`, and local runtime state (`uploads` — the TUS staging dir holding real user documents — plus `.lt-dev`) from the build context. Inert in an lt-monorepo: see the file's header. |

### Environment

The migration store reads the MongoDB URI from the `NSC__MONGOOSE__URI` environment variable, so it works in Docker production where `config.env.ts` is not available as TypeScript source.

| Variable | Default | Effect |
|----------|---------|--------|
| `MIGRATE_FAILURE_POLICY` | `abort` | What a migration that **ran and failed** does. `abort` refuses the start, so the container never serves against a possibly half-applied schema. `warn` starts the server anyway. An unknown value falls back to `abort`. |
| `MIGRATIONS_ALLOW_FAILURE` | unset | `true` is the per-deploy short form of `MIGRATE_FAILURE_POLICY=warn`. The long form wins when both are set. |

A failed schema migration is otherwise indistinguishable from a good deploy: health check 200, the right commit on `/meta`, `turbo deploy --wait` converging — over an app working against empty collections Mongoose created at boot. So `abort` is the default, the same as in `@lenne.tech/nest-server`'s own entrypoint, and allowing failures is a deliberate exception for one deploy: set `MIGRATIONS_ALLOW_FAILURE=true`, and unset it once the migration is fixed.

What never blocks the start: nothing bundled, no CLI in the image, and a recorded migration whose **file is gone** — migrations that ran everywhere are often pruned later, and the migrate CLI reports those as a warning (only `NSC__MIGRATE__STRICT=true` makes them an error).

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
| `preview` | deployed (outside the pipeline, e.g. a demo or review instance) | **must** come from `NSC__*` env vars | no — fails fast |

Local-only envs are independent stages, not a pipeline — each is configured for a specific scenario
(developer machine, test runs, CI runs). Deployed envs share the exact same baseline (`deployedConfig`)
and follow the pipeline `develop → test → production`, so any misconfiguration surfaces in `develop`
or `test` long before it reaches production. `preview` shares that baseline outside the pipeline; it
is the env `migrate:preview:up` migrates.

**A `NODE_ENV` without a block** in `src/config.env.ts` (e.g. `staging`, or a typo such as `prod`)
runs on the deployed baseline under its own name, and the log says so:
`NODE_ENV='staging' has no block in src/config.env.ts …`. It needs the same `NSC__*` vars as
`production` and gets the same defaults: no Swagger, no anonymous setup page, no auth links in the log,
no local-only shortcuts.
nest-server 11.x itself would run such an env on the `local` block, with its public dummy secrets in
place of every var the stage did not set; the check at the bottom of `src/config.env.ts` prevents that.
A local name in another spelling (`LOCAL`, ` ci `) is refused, because nest-server would treat it as
local while no block of that exact name exists.
A stage whose vars are set keeps starting, one whose vars are missing is refused and told which. Give a
stage you keep its own `deployedConfig(...)` entry. An **empty** `NODE_ENV` (`NODE_ENV=` or only
spaces, e.g. from `NODE_ENV=${NODE_ENV}` in a compose file) is refused, because there is no stage name
to run it under. Only an unset `NODE_ENV` means `local`. The 12.x line refuses every `NODE_ENV`
without a block (nest-server 12.7.0).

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

`src/config.env.spec.ts` checks the contract on every `pnpm test`: `develop`, `test`,
`production` and `preview` refuse to start while a required `NSC__*` var is missing and name every
missing one; `local`, `e2e` and `ci` start without any of them. It also pins the cases above: a
`NODE_ENV` without a block runs on the deployed baseline, an empty one is refused, an unset one is
`local`.

### API documentation (Swagger)

Since nest-server 11.45.0, `setupSwagger()` in `src/main.ts` serves `/swagger` and `/api-docs-json`
only in `local`, `e2e` and `ci`. On `develop`, `test`, `preview` and `production` both answer
404, because the document lists every route, the roles it requires and every input shape, and so does
a `NODE_ENV` without a block, which runs on the deployed baseline (see "Environments"). To show it on
one deployment, e.g. for a client generator that reads `/api-docs-json` there, set `NSC__SWAGGER=true`
for that deployment. `src/config.env.ts` leaves `swagger` unset on purpose. The API-token view
(`/swagger-api-tokens`) is not switched on in this starter; with `apiTokenView: true` in the same
call it follows the same switch.

### First admin on a deployed stage

Since nest-server 11.46.0 the frontend's setup page (`POST /system-setup/init`) works only in `local`,
`e2e` and `ci`. On `develop`, `test`, `preview` and `production` it answers 403 `LTNS_0053`, because on
a fresh instance whoever called it first became the administrator. A new deployed stage gets its first
admin in one of two ways, both in `.env.example` under "First admin":

1. `NSC__SYSTEM_SETUP__INITIAL_ADMIN__EMAIL` / `__PASSWORD` (`__NAME` optional): the admin is created at
   startup while no user exists. Remove the values once the admin exists.
2. `NSC__SYSTEM_SETUP__HTTP_INIT__TOKEN`: opens the setup page behind a token of at least 16 characters
   with letters, which the page sends as `X-System-Setup-Token`. Remove it after the setup.

`src/config.env.ts` leaves `systemSetup` unset on purpose. A stage whose database already has users is
not affected. After verifying their e-mail address, users sign in once with their password: since
11.46.0 the verification link no longer signs them in (`autoSignInAfterVerification` is `false`).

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
installed with `pnpm install --prod`, where ts-node is absent. Called without a build they stop with
a message instead of reporting a migration run that never happened.

On a developer machine use `pnpm run migrate:up` (and `migrate:down` / `migrate:list`) instead: those
run the TypeScript sources through ts-node and need no build.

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
