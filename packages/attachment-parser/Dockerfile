# syntax=ghcr.io/btnalit/nexttime-mirror-dockerfile@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# @nexttime/attachment-parser (C-005 AT4; docs/attachment-parser-design-2026-12-11.md §6, §10).
#
# Build context is the repo root: docker build -f packages/attachment-parser/Dockerfile .

# node:24-bookworm-slim by digest, from its GHCR copy (deploy/image-mirrors.json)
FROM ghcr.io/btnalit/nexttime-mirror-node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS build
RUN corepack enable
WORKDIR /workspace

# Dependency layer keyed only on the workspace manifests + lockfile (as in every other Dockerfile
# here; docs/runbooks/release.md §3.4). network-concurrency=4: see packages/egress-proxy/Dockerfile.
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
RUN corepack pnpm --filter @nexttime/attachment-parser... build
RUN corepack pnpm --filter @nexttime/attachment-parser deploy --prod --legacy /out/attachment-parser
# The build compiles the package's tests and test helpers too (its tsconfig, like every package's
# here, only leaves out dist and node_modules); none of them belongs in the image.
RUN find /out/attachment-parser/dist \( -name '*.test.*' -o -name testing -o -name __snapshots__ \) -prune -exec rm -rf {} +
# pdf.js's optional native canvas is never installed (pnpm-workspace.yaml
# `ignoredOptionalDependencies`), and nothing else here is native: the child runs under Node's
# permission model, which refuses native addons (design §5). Fail the build if one ever appears.
RUN if find /out/attachment-parser -name '*.node' | grep -q .; then \
      echo 'attachment-parser: a native addon (*.node) reached the image' >&2; exit 1; \
    fi
# The permission model follows links: a link under /app to a file outside it would let the child
# read that file. pnpm's hoisted `.pnpm/node_modules` keeps one link back to the package's own
# source in /workspace, which is not in the image — removed; any other link that resolves outside
# the application directory fails the build (the probe checks the image again, §11).
RUN rm -f /out/attachment-parser/node_modules/.pnpm/node_modules/@nexttime/attachment-parser && \
    find /out/attachment-parser -type l | while read -r link; do \
      case "$(readlink -f "$link")" in \
        /out/attachment-parser/*) ;; \
        *) echo "attachment-parser: $link resolves outside the application directory" >&2; exit 1 ;; \
      esac; \
    done

# node:24-bookworm-slim by digest, from its GHCR copy (deploy/image-mirrors.json)
FROM ghcr.io/btnalit/nexttime-mirror-node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS runtime

# Root-owned and readable by everyone, writable by no one but root (design §10.1): the parent runs
# as root with SETUID, SETGID and KILL only (docker-compose.yml `user: "0:0"`, `cap_add`), and the
# child it starts for each file runs as 10002 — no account, no capabilities — and reads its own
# code from here, nothing else (`--allow-fs-read=/app`). The root filesystem is read-only at
# runtime; nothing under /app is written.
WORKDIR /app
COPY --from=build /out/attachment-parser .
RUN chmod -R a+rX,go-w /app
# The child is started through util-linux's choom, which sets its oom_score_adj and execs Node
# (server.ts `readerCommand`, no shell): fail the build if the base image ever drops it.
RUN test -x /usr/bin/choom

ENV NODE_ENV=production
# No USER: see above. No HEALTHCHECK: a process `docker exec` starts in this container does not
# outlive the next request, and then the service restarts (design §6.4); the kernel probes the
# socket from outside (§7.6).
CMD ["node", "dist/index.js"]
