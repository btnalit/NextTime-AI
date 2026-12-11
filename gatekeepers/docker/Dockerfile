# syntax=ghcr.io/btnalit/nexttime-mirror-dockerfile@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# Multi-stage build for gatekeepers/docker (design doc §7.5, §7.10, §10.1, §10.2;
# docs/development-tasks.md S2.5) — the preset cli-kind Gatekeeper for the host's own Docker
# Engine. Talks to the Docker Engine API via dockerode (see README.md) — no docker CLI binary is
# installed in this image, matching the task brief's "no docker CLI in the image". As of
# fix/gate-docker-socket-proxy this container reaches the Engine API over DOCKER_HOST (docker-
# compose.yml: docker-socket-proxy-gate on the dockerapi-gate network), not a bind-mounted
# /var/run/docker.sock — see README.md.
#
# NOTE: image build is unverified on this machine — Docker is not installed here. It must be
# built and smoke-tested on the target host (docs/runbooks/host-gatekeepers.md) before use.
#
# Build context is the repo root: docker build -f gatekeepers/docker/Dockerfile .

# node:24-bookworm-slim by digest, from its GHCR copy (deploy/image-mirrors.json)
FROM ghcr.io/btnalit/nexttime-mirror-node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS build
RUN corepack enable
WORKDIR /workspace

# Dependency layer keyed only on the workspace manifests + lockfile, not the full source tree
# (STATUS leftover 93; full rationale in docs/runbooks/release.md §3.4). Every workspace
# package.json is copied — `pnpm install` always resolves the whole workspace graph (workspace:*
# cross-refs), regardless of which package this Dockerfile later --filters — so a source-only
# change anywhere else in the repo still hits this layer's cache. `pnpm fetch` reads only
# pnpm-lock.yaml (package manifests are ignored); the cache mount persists the downloaded store
# across separate builds/releases, so even a lockfile change reuses whatever it doesn't need to
# re-fetch. network-concurrency=4 (pnpm default 16): this host's outbound goes through an upstream
# gateway that cuts concurrent downloads (UND_ERR_SOCKET) — fewer simultaneous connections trades
# fetch speed for not tripping it.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/agent-host/package.json packages/agent-host/package.json
COPY packages/attachment-parser/package.json packages/attachment-parser/package.json
COPY packages/egress-proxy/package.json packages/egress-proxy/package.json
COPY packages/gatekeeper-base/package.json packages/gatekeeper-base/package.json
COPY packages/kernel/package.json packages/kernel/package.json
COPY packages/llm-proxy/package.json packages/llm-proxy/package.json
COPY packages/platform-extension/package.json packages/platform-extension/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/web/package.json packages/web/package.json
COPY packages/worker-supervisor/package.json packages/worker-supervisor/package.json
COPY gatekeepers/docker/package.json gatekeepers/docker/package.json
COPY gatekeepers/ragflow/package.json gatekeepers/ragflow/package.json
COPY collectors/host-inventory/package.json collectors/host-inventory/package.json
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    corepack pnpm fetch --frozen-lockfile --network-concurrency=4 --store-dir=/pnpm/store

COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    corepack pnpm install --offline --frozen-lockfile --store-dir=/pnpm/store
RUN corepack pnpm --filter @nexttime/gatekeeper-docker... build
RUN corepack pnpm --filter @nexttime/gatekeeper-docker deploy --prod --legacy /out/gatekeeper-docker

# node:24-bookworm-slim by digest, from its GHCR copy (deploy/image-mirrors.json)
FROM ghcr.io/btnalit/nexttime-mirror-node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS runtime
RUN groupadd --system --gid 10001 nexttime \
 && useradd --system --uid 10001 --gid nexttime --home-dir /app --shell /usr/sbin/nologin nexttime

WORKDIR /app
COPY --from=build --chown=nexttime:nexttime /out/gatekeeper-docker .

# GATE_DATA_DIR: idempotency store only (this gate uses no ConnectedAccount store — no per-user
# credentials, see README.md "Credentials"). docker-compose.yml mounts a persistent volume here
# (${NEXTTIME_DATA}/gatekeepers/docker).
RUN mkdir -p /data/gate && chown nexttime:nexttime /data/gate
ENV GATE_DATA_DIR=/data/gate
ENV GATE_PORT=8083

# Runs as non-root (uid 10001). fix/gate-docker-socket-proxy: no longer needs the host's docker
# group gid / `group_add` — this container never touches /var/run/docker.sock's file permissions
# at all, only docker-socket-proxy-gate's own network-reachable HTTP listener (DOCKER_HOST).
USER nexttime
ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
