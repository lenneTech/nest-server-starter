# Production Dockerfile for nest-server-starter projects.
# Works in both standalone and monorepo (lt fullstack init) setups.
#
# Standalone:  docker build -t api .
# Monorepo:    docker build --build-arg API_DIR=projects/api -t api .
#              (build context = monorepo root)
#
# Needs BuildKit, the builder of `docker build` since Docker Engine 23, of `docker buildx` and of
# Compose v2: `FROM --platform=$BUILDPLATFORM`, `TARGETARCH` and `COPY --chmod` rely on it.

ARG API_DIR=.

# Cross-build: installing and building run on the BUILD platform, only the runner stage runs on the
# TARGET platform. `dist/` is JavaScript and does not depend on the architecture. The production
# node_modules do, through native modules, so the prod-deps stage installs them for the target
# (`--os/--cpu/--libc`), and the runner proves that bcrypt loads.
#
# Where build and target platform are the same (an amd64 CI runner building an amd64 image),
# nothing changes. Where they differ, only the runner stage is emulated any more. That covers a
# multi-arch build (`--platform linux/amd64,linux/arm64`) on one runner, and
# `docker build --platform linux/amd64` on an Apple Silicon Mac. Both used to run the install and
# `tsc` under qemu, many times slower than native.
#
# bcrypt, the starter's native module (it comes with nest-server), ships prebuilt binaries for
# linux-x64 and linux-arm64, each for glibc and musl, and loads the matching one at runtime.
# `--ignore-scripts` compiles nothing, so the prebuilt binary is the one used: no python3, make or
# g++, and no `pnpm rebuild bcrypt`.

# Stage 1: Install dependencies (build platform)
FROM --platform=$BUILDPLATFORM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS deps
WORKDIR /app

# Copy all manifests for dependency resolution.
# In monorepo mode pnpm needs workspace config + all project manifests;
# copying everything and then installing is the simplest cross-mode approach.
#
# `patches/` is copied too, but ONLY as provision for downstream projects: this
# starter declares no `patchedDependencies` and ships no `patches/` directory. A
# project generated from this template may add both, and pnpm reads the patch files
# during install — without them `pnpm install --frozen-lockfile` dies with
# `ENOENT: … patches/<pkg>.patch` inside the Docker build, long after the test suite
# reported green. The `[ ! -d ] ||` guard below keeps "absent" a normal case while
# still letting a real I/O error fail the build.
#
# KNOWN TRADE-OFF — `COPY . /tmp/src` costs the dependency-layer cache. COPY is its own
# layer, keyed on the content of every non-ignored context file, so editing one line in
# src/ invalidates it and re-runs `pnpm install` below.
# The manifest extraction controls what lands in /app, not what the cache key depends on,
# so it buys correctness across both modes but no caching.
# The clean fix is a manifest-only copy:
#   # syntax=docker/dockerfile:1.7-labs
#   COPY --parents package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc \
#        */package.json */*/package.json patches* /app/
# Deliberately NOT applied here: `--parents` requires pinning a *labs* Dockerfile
# frontend, which this template would then fetch over the network on every build in every
# downstream project — an unstable, remotely-resolved build dependency is a worse default
# for a template than a cold dependency layer. Revisit once `--parents` reaches the
# stable frontend. Note the `.dockerignore` additions (`uploads`, `.lt-dev`) already
# remove the most frequent trigger: `.lt-dev` gets a log line per served request, so any
# local dev session used to invalidate this layer.
#
# `set -e` is deliberate. The previous form chained `cmd || true` between every copy;
# because `&&` and `||` are left-associative at equal precedence, each `|| true`
# reset the status of everything to its left, so the RUN's exit code was that of the
# final `rm` alone. A failing `find` — the load-bearing step — was swallowed and only
# surfaced two layers later as `Cannot find module './package.json'`.
COPY . /tmp/src
RUN set -e; \
    find /tmp/src -maxdepth 3 -name "package.json" -not -path "*/node_modules/*" \
      -exec sh -c 'dir=$(dirname "$1" | sed "s|^/tmp/src|.|"); mkdir -p "/app/$dir"; cp "$1" "/app/$dir/"' _ {} \; ; \
    for f in pnpm-lock.yaml pnpm-workspace.yaml .npmrc; do \
      [ ! -f "/tmp/src/$f" ] || cp -f "/tmp/src/$f" /app/; \
    done; \
    [ ! -d /tmp/src/patches ] || cp -rf /tmp/src/patches /app/; \
    rm -rf /tmp/src

# Provision the exact pnpm declared in package.json (single source of truth).
# No corepack: Node >= 25 no longer ships it. The +sha512 suffix is stripped;
# npm enforces registry integrity for the tarball itself.
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"

# Install dependencies (--ignore-scripts skips lifecycle scripts such as the lt-monorepo
# root's `prepare: husky`; git hooks have no place in an image build). Nothing is compiled:
# `tsc` loads no native module, and the prod-deps stage installs the runtime's packages for
# the target platform, from the store this install fills.
RUN pnpm install --frozen-lockfile --ignore-scripts

# Stage 2: Build (build platform)
FROM deps AS builder
ARG API_DIR=.

COPY ${API_DIR}/ ./${API_DIR}/
RUN cd ${API_DIR} && pnpm run build

# Stage 3: Production dependencies for the target platform (build platform, next to the build)
#
# A fresh install, not a prune of the deps stage's tree: that tree holds the native packages of
# the BUILD platform. It comes from the pnpm store the deps stage filled, so nothing is downloaded
# twice; only platform packages of the target that the build platform did not need are fetched.
# `--package-import-method=copy` because that store sits in a lower image layer: pnpm's default,
# a hardlink, makes overlayfs copy every file up into this layer first, which took 57–126 s for
# the starter's 419 packages where copying took 25–35 s.
# `--os/--cpu/--libc` make pnpm pick the optional platform packages of the TARGET (musl, because
# the runner is Alpine), and `--ignore-scripts` keeps install scripts of target packages from
# running on the build platform.
#
# The approach differs by mode because pnpm lays out node_modules differently:
#   * Monorepo (API_DIR=projects/api): the project's dependency symlinks live in
#     its OWN node_modules (pointing into the shared .pnpm store); the
#     workspace-root /app/node_modules has 0 top-level entries. Copying the root
#     would ship an empty tree → boot crash "Cannot find module '@nestjs/apollo'".
#     `pnpm deploy` resolves the project's full prod tree into a standalone dir.
#   * Standalone (API_DIR=.): a single package whose prod deps (incl. transitive
#     framework peers like @nestjs/apollo) are flattened into /app/node_modules by
#     shamefully-hoist. `pnpm deploy` would DROP those hoisted transitive peers here,
#     so install the production tree in place and reuse it verbatim.
# --legacy is required for `pnpm deploy` on pnpm 9+/11; the package name is derived
# from the project package.json (never hardcoded) so the Dockerfile stays generic.
FROM deps AS prod-deps
ARG API_DIR=.
ARG TARGETARCH
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) cpu=x64 ;; \
      arm64) cpu=arm64 ;; \
      *) echo "Dockerfile: no production install for TARGETARCH='$TARGETARCH' (amd64 and arm64 only)" >&2; exit 1 ;; \
    esac; \
    if [ "$API_DIR" = "." ]; then \
      rm -rf node_modules; \
      CI=true pnpm install --frozen-lockfile --prod --ignore-scripts --os=linux --cpu="$cpu" --libc=musl --package-import-method=copy; \
      mkdir -p /app/deploy; \
      mv node_modules /app/deploy/node_modules; \
      cp package.json /app/deploy/package.json; \
    else \
      PKG=$(cd "$API_DIR" && node -p "require('./package.json').name"); \
      CI=true pnpm --filter="$PKG" deploy --prod --legacy --ignore-scripts --os=linux --cpu="$cpu" --libc=musl --package-import-method=copy /app/deploy; \
    fi

# Stage 4: Production runner (target platform)
FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
ARG API_DIR=.
WORKDIR /app
ENV NODE_ENV=production

# Bake the build's git commit SHA into the image so GET /meta and the health
# check can report exactly which build is running — letting App and API be
# compared to detect a mismatched / stale container after a partial rollout.
# Read at runtime (process.env), so it belongs in the final image. Fed from the
# CI commit SHA via docker build args; defaults to "unknown" for local builds.
ARG APP_VERSION_COMMIT=unknown
ENV APP_VERSION_COMMIT=$APP_VERSION_COMMIT
# Build number for people (the CI pipeline counter; the deploy pipeline passes it, e.g. the lt-monorepo CI).
# GET /meta and /health-check then report it and show the version as <Major>.<Minor>.<Build>.
# Empty for local builds: the version stays as in meta.json.
ARG APP_VERSION_BUILD=
ENV APP_VERSION_BUILD=$APP_VERSION_BUILD

# Non-root user
RUN addgroup -g 1001 -S nodejs && adduser -S nodejs -u 1001

# tini as PID 1. Without a real init, node itself becomes PID 1 — and a PID-namespace init is
# SIGNAL_UNKILLABLE, so a default-disposition signal sent from userspace is silently discarded by
# the kernel. The listening HTTP server keeps the event loop busy, so `docker stop` then waits out
# its whole grace period and SIGKILLs: in-flight requests dropped, every onModuleDestroy() skipped.
# tini forwards signals properly and reaps orphans. (`server.enableShutdownHooks()` in main.ts is
# the other half — it is what actually drains the loop.)
RUN apk add --no-cache tini

# Create writable directories for runtime files (TUS uploads, GraphQL schema)
RUN mkdir -p /app/uploads && chown -R nodejs:nodejs /app

# Copy built application and the self-contained production dependencies
# (package.json + node_modules come from the prod-deps stage, dist from build)
COPY --from=builder --chown=nodejs:nodejs /app/${API_DIR}/dist ./dist
COPY --from=prod-deps --chown=nodejs:nodejs /app/deploy/package.json ./
COPY --from=prod-deps --chown=nodejs:nodejs /app/deploy/node_modules ./node_modules
COPY --chown=nodejs:nodejs --chmod=755 ./${API_DIR}/docker-entrypoint.sh /app/docker-entrypoint.sh

# Agent Skills over MCP (`ai.mcp.skills`, nest-server 12.19.4) are read from a `skills/` folder at
# boot, and dist/ does not contain it. A project that turns them on copies the folder as well. The
# line stays commented out because a COPY of a folder that does not exist fails the build:
# COPY --chown=nodejs:nodejs ./${API_DIR}/skills ./skills

# The production node_modules were installed on the build platform for this one. Fail the
# build here, not at the first sign-in, if bcrypt's binary does not load on this platform.
# bcrypt is resolved the way the API loads it: from nest-server's own directory in npm
# mode, from the project in vendor mode (where it is a dependency of the project itself).
RUN node -e "const fs=require('node:fs');const {createRequire}=require('node:module');const ns='/app/node_modules/@lenne.tech/nest-server';const r=createRequire(fs.existsSync(ns)?fs.realpathSync(ns)+'/package.json':'/app/package.json');r('bcrypt').hashSync('probe',4);console.log('bcrypt loads: '+r.resolve('bcrypt'))"

# The same for sharp (`file.imageVariants` in config.env.ts), as long as the project depends on it. Without this check
# nothing fails: the API logs one error and delivers every image in its original size.
RUN node -e "const {createRequire}=require('node:module');const r=createRequire('/app/package.json');if(r('/app/package.json').dependencies?.sharp){r('sharp')({create:{width:8,height:8,channels:3,background:'red'}}).webp().toBuffer().then((b)=>console.log('sharp loads: '+b.length+' bytes of WebP'))}"

USER nodejs
EXPOSE 3000

# Health signal for a plain `docker run` / swarm deploy. The lt-monorepo compose file
# defines an equivalent probe at the orchestrator layer, but a standalone container
# had none — it reported "up" as soon as the process existed, even if Nest never
# finished booting or lost its Mongo connection.
# 127.0.0.1 rather than localhost: on dual-stack the latter can resolve to ::1 while
# the server listens on IPv4 only. No curl in the base image, so probe via node.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health-check').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--", "/app/docker-entrypoint.sh"]
