# syntax=ghcr.io/btnalit/nexttime-mirror-dockerfile@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# Multi-stage build for @nexttime/kernel (design doc §7.1, §10.1, §10.2).
#
# Build context is the repo root: docker build -f packages/kernel/Dockerfile .
#
# KERNEL_VERSION (docs/console-completion-plan.md §5.8 "版本号", B1): the version string the
# platform overview shows (`application/gateway/platform-handlers.ts` reads `process.env.
# KERNEL_VERSION`) is baked into the image at build time as a build arg → ENV, never hand-
# maintained in the host's `.env` (that is exactly how the overview drifted to "0.10.0" while the
# host ran v0.13.2). docker-compose.yml passes `${KERNEL_VERSION:-dev}` from the *build* shell's
# environment; `.git/` is excluded from the build context (.dockerignore), so the Dockerfile cannot
# derive it from `git describe` itself — docs/runbooks/release.md §3 has the one-line export to
# run before `docker compose build`. Unset → "dev", which is what a local/CI build should show.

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
RUN corepack pnpm --filter @nexttime/kernel... build
RUN corepack pnpm --filter @nexttime/kernel deploy --prod --legacy /out/kernel
# Legacy 414 / 765: the runtime stage copies the application and these four root-owned, so
# `nexttime` reads them through the "other" bits — which `COPY . .` above took from the build
# checkout. So did the application's own package.json and migrations/: `pnpm deploy` copies them
# with those bits, and only dist/ is written by the build itself (legacy 771). A checkout made under
# umask 027 / 077 has them 640 / 600 (the kernel could not read its ontology and packs and would
# not start, `dist/cli/migrate.js` could not read the migrations, and an unreadable pi.version
# reads as no file), and one made under umask 000 has them world-writable. Set here, they are
# readable by everyone and writable by no one but root, whatever the checkout's umask.
RUN chmod -R a+rX,go-w /out/kernel /workspace/ontology /workspace/packs /workspace/connectors \
 && chmod a+r,go-w /workspace/pi.version

# node:24-bookworm-slim by digest, from its GHCR copy (deploy/image-mirrors.json)
FROM ghcr.io/btnalit/nexttime-mirror-node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS runtime
RUN groupadd --system --gid 10001 nexttime \
 && useradd --system --uid 10001 --gid nexttime --home-dir /app --shell /usr/sbin/nologin nexttime

WORKDIR /app
# Legacy 414 / 765: everything under /app — the application below, the four content COPYs after it
# (ontology/, packs/, connectors/, pi.version) and /app itself — is root-owned, no `--chown`: the
# kernel only reads it, so the runtime user (`USER nexttime`) can neither change it in place nor
# rename or replace it. The kernel writes nothing under /app at runtime (docker-compose.yml runs it
# `read_only` with only /tmp writable); this holds where the image runs without that too.
COPY --from=build /out/kernel .
# S2.6: repo-root ontology/ (platform-meta.yaml, entry-agent.yaml, ops-runner.yaml — design doc
# §7.10 "内容以两种包交付...ontology/<domain>/") is *not* part of the @nexttime/kernel package
# itself (`pnpm deploy` above only carries that package's own files), so it needs its own COPY
# here. ONTOLOGY_DIR tells `substrate/ontology/loader.ts`'s `resolveOntologyDir` exactly where to
# find it — see that file's own doc comment for why its relative-path fallback (correct in local
# dev) cannot resolve inside this flattened image.
COPY --from=build /workspace/ontology ./ontology
# S11 P1-C: repo-root packs/ (Pack Contract v1 manifests, `application/packs/registry.ts`) — the
# same reason as ontology/ above; PACKS_DIR is its `resolvePacksDir`. The ontology components a
# manifest names are read from ONTOLOGY_DIR.
COPY --from=build /workspace/packs ./packs
# S11 P1-F: repo-root connectors/ (connector presets, `application/gates/presets.ts`) — the same
# reason again; CONNECTOR_PRESETS_DIR is its `resolveConnectorPresetsDir`. The gate host reads a
# preset instance's Operations from the kernel's pull, never from this directory.
COPY --from=build /workspace/connectors ./connectors
# The pi version this release expects (the same repo-root file deploy/worker-runtime/Dockerfile
# installs pi from) — the console's "pi 运行时" card compares it with the active runtime image's
# own ai.nexttime.pi-version label (application/platform/runtime.ts `pi_drift`).
COPY --from=build /workspace/pi.version ./pi.version

USER nexttime
ENV NODE_ENV=production
ENV ONTOLOGY_DIR=/app/ontology
ENV PACKS_DIR=/app/packs
ENV CONNECTOR_PRESETS_DIR=/app/connectors
ENV PI_VERSION_FILE=/app/pi.version
# Declared in this (runtime) stage, not at the top of the file: an ARG only lives in the stage
# that declares it, and placing it after every COPY keeps a version bump from invalidating any
# cached layer above — only this metadata-only ENV layer changes between two builds of the same
# tree. See the header comment for where the value comes from.
ARG KERNEL_VERSION=dev
ENV KERNEL_VERSION=${KERNEL_VERSION}
EXPOSE 8080
CMD ["node", "dist/index.js"]
