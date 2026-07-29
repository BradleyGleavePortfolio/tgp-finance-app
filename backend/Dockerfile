# syntax=docker/dockerfile:1.6
#
# Multi-stage build for the TGP Finance backend.
#
# Prisma + npm note: package.json declares `postinstall: prisma generate`. In
# the production stage we install with `--omit=dev`, which would skip the
# `prisma` CLI (it lives in devDependencies) and break `postinstall` with
# `sh: 1: prisma: not found`. Both stages therefore use `--ignore-scripts` and
# we run `prisma generate` explicitly after the CLI is guaranteed to be on
# disk. This is the upstream-recommended pattern for Prisma in Docker.

# Stage 1: Build
FROM node:20-slim AS builder

WORKDIR /app

# OpenSSL is required by the Prisma engines on Debian slim. ca-certificates is
# required by sentry-cli (TLS to sentry.io) during the source-map upload below.
RUN apt-get update -y && apt-get install -y openssl ca-certificates && rm -rf /var/lib/apt/lists/*

# Copy manifests + Prisma schema first so the layer caches across source edits.
COPY package.json package-lock.json ./
COPY prisma ./prisma/

# Install ALL deps (including devDependencies) without running lifecycle
# scripts; we drive `prisma generate` explicitly below.
RUN npm ci --ignore-scripts

# Generate the Prisma client against the schema we just copied.
RUN npx --no-install prisma generate

# Bring in the rest of the source tree and build the Nest dist/.
COPY . .
RUN npm run build

# Upload sourcemaps to Sentry so production stack traces are readable.
#
# Inputs:
#   RELEASE_VERSION (build arg)        commit SHA / tag — propagated to the
#                                      runtime stage as ENV so instrument.ts
#                                      reads the same release the maps were
#                                      tagged with.
#   SENTRY_AUTH_TOKEN (build secret)   internal-integration token, never baked
#                                      into the image — exposed only to this RUN.
#   SENTRY_DSN / SENTRY_ORG /
#   SENTRY_PROJECT (build args)        Sentry routing.
#
# The script is a graceful no-op when any of the four secrets is unset, so
# `docker build` works without Sentry credentials in dev / CI.
ARG RELEASE_VERSION=""
ARG SENTRY_DSN=""
ARG SENTRY_ORG=""
ARG SENTRY_PROJECT=""

RUN --mount=type=secret,id=sentry_auth_token \
    SENTRY_AUTH_TOKEN="$( [ -f /run/secrets/sentry_auth_token ] && cat /run/secrets/sentry_auth_token || echo '' )" \
    SENTRY_DSN="$SENTRY_DSN" \
    SENTRY_ORG="$SENTRY_ORG" \
    SENTRY_PROJECT="$SENTRY_PROJECT" \
    RELEASE_VERSION="$RELEASE_VERSION" \
    bash ./scripts/sentry-upload-sourcemaps.sh dist

# Stage 2: Production runtime
FROM node:20-slim AS production

WORKDIR /app

# Persist RELEASE_VERSION into the runtime image so src/instrument.ts can tag
# captured Sentry events with the same release the sourcemaps were uploaded
# to in stage 1. Build args do not survive across stages without a re-declare.
ARG RELEASE_VERSION=""
ENV RELEASE_VERSION=$RELEASE_VERSION
ENV NODE_ENV=production

# Release provenance is mandatory, and this is the only place that can enforce
# it for every deploy path at once.
#
# This stage hardcodes NODE_ENV=production, and src/common/env.ts treats a
# production boot with neither RELEASE_SHA nor RELEASE_VERSION as fatal. So an
# image built without this arg is an image that cannot boot. The CI workflow
# passes it, but `flyctl deploy` run by hand from a workstation — the
# documented fallback when the remote builder is having a bad day — did not,
# and would have produced exactly that image partway through a rolling deploy.
#
# Failing here costs a build. Failing at boot costs an outage during the
# incident that sent someone to the local-only path in the first place.
RUN if [ -z "$RELEASE_VERSION" ]; then \
      echo "ERROR: RELEASE_VERSION build arg is empty." >&2; \
      echo "  This image sets NODE_ENV=production and would refuse to boot:" >&2; \
      echo "  release provenance is required (src/common/env.ts)." >&2; \
      echo '  Build with: --build-arg RELEASE_VERSION=$(git rev-parse HEAD)' >&2; \
      exit 1; \
    fi

RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

# Copy manifests + Prisma schema. The schema is needed at install time so
# `prisma generate` has something to read.
COPY package.json package-lock.json ./
COPY prisma ./prisma/

# Install production deps only, skipping the postinstall hook (which would
# call the `prisma` CLI before it exists in this layer). We then add the
# Prisma CLI as a pinned, no-save dep so `prisma generate` and the
# release-time `prisma migrate deploy` (see fly.toml release_command +
# scripts/release.sh) are both available without bloating dependencies.
RUN npm ci --omit=dev --ignore-scripts \
 && npm install --no-save --ignore-scripts prisma@5.22.0 \
 && npx --no-install prisma generate \
 && npm cache clean --force

# Copy compiled app, runtime data files, and the release script.
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/data ./data
COPY --from=builder /app/scripts ./scripts

EXPOSE 3000

# tsconfig has rootDir=./, so the entrypoint is dist/src/main.js (not
# dist/main.js). Pin the path explicitly.
CMD ["node", "dist/src/main"]
