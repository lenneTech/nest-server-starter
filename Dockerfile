# Production Dockerfile for nest-server-starter projects.
# Works in both standalone and monorepo (lt fullstack init) setups.
#
# Standalone:  docker build -t api .
# Monorepo:    docker build --build-arg API_DIR=projects/api -t api .
#              (build context = monorepo root)

ARG API_DIR=.

# Stage 1: Install dependencies
FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS deps
WORKDIR /app

# Build tools for bcrypt native addon
RUN apk add --no-cache python3 make g++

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
# src/ invalidates it and re-runs `pnpm install` AND the native bcrypt compile below.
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
# root's `prepare: husky`; git hooks have no place in an image build)
# Rebuild bcrypt native addon separately
RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm rebuild bcrypt

# Stage 2: Build
FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS builder
ARG API_DIR=.
WORKDIR /app

COPY --from=deps /app ./
COPY ${API_DIR}/ ./${API_DIR}/

# Provision the exact pnpm declared in package.json (single source of truth).
# No corepack: Node >= 25 no longer ships it. The +sha512 suffix is stripped;
# npm enforces registry integrity for the tarball itself.
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"

RUN cd ${API_DIR} && pnpm run build

# Produce a self-contained production node_modules. The approach differs by mode
# because pnpm lays out node_modules differently:
#   * Monorepo (API_DIR=projects/api): the project's dependency symlinks live in
#     its OWN node_modules (pointing into the shared .pnpm store); the
#     workspace-root /app/node_modules has 0 top-level entries. Copying the root
#     would ship an empty tree → boot crash "Cannot find module '@nestjs/apollo'".
#     `pnpm deploy` resolves the project's full prod tree into a standalone dir.
#   * Standalone (API_DIR=.): a single package whose prod deps (incl. transitive
#     framework peers like @nestjs/apollo) are already flattened into
#     /app/node_modules by shamefully-hoist. `pnpm deploy` would DROP those hoisted
#     transitive peers here, so prune in place and reuse the tree verbatim.
# --legacy is required for `pnpm deploy` on pnpm 9+/11; the package name is derived
# from the project package.json (never hardcoded) so the Dockerfile stays generic.
RUN if [ "$API_DIR" = "." ]; then \
      CI=true pnpm install --frozen-lockfile --prod --ignore-scripts \
      && mkdir -p /app/deploy \
      && cp -a node_modules /app/deploy/node_modules \
      && cp package.json /app/deploy/package.json; \
    else \
      PKG=$(cd "$API_DIR" && node -p "require('./package.json').name") \
      && pnpm --filter="$PKG" deploy --prod --legacy /app/deploy; \
    fi

# Stage 3: Production runner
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
# (package.json + node_modules come from the `pnpm deploy` output, dist from build)
COPY --from=builder --chown=nodejs:nodejs /app/${API_DIR}/dist ./dist
COPY --from=builder --chown=nodejs:nodejs /app/deploy/package.json ./
COPY --from=builder --chown=nodejs:nodejs /app/deploy/node_modules ./node_modules
COPY --chown=nodejs:nodejs --chmod=755 ./${API_DIR}/docker-entrypoint.sh /app/docker-entrypoint.sh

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
