# syntax=ghcr.io/btnalit/nexttime-mirror-dockerfile@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
#
# Agent runtime image (design doc §7.2, §7.3, §10.1; docs/development-tasks.md S1.5): the SAME
# image runs both the per-user resident entry container (NEXTTIME_MODE=entry, spawned by
# @nexttime/worker-supervisor's resident mode, this half) and, later, one-shot Worker containers
# (NEXTTIME_MODE=worker, S2.8/S2.9) — design doc §7.3 "入口与 Worker 同一镜像".
#
# NOTE: image build is unverified on this machine (no Docker on Windows dev host, per this
# task's dispatch) — built and smoke-tested on the target host; see
# docs/private/host-s1-5a-*.md and the PR body "主机验收结果".
#
# Verified against the pi 0.84.4 reference checkout (D:\NextTime AI\pi-0.84.4 — read-only
# reference project, never copied into this repo), and re-verified for the 0.87.1 upgrade against
# the published npm package's own `dist/` + `docs/` (the same modules, compiled: `dist/cli/args.js`,
# `dist/core/resource-loader.js`, `dist/config.js`, `dist/core/extensions/loader.js`,
# `dist/core/tools/index.js`, `dist/core/sdk.js`) plus a real `pi --mode rpc -e <extension>` run
# against deploy/fake-llm (docs/runbooks/pi-upgrade.md §2), and again the same way for the 0.99.2
# upgrade (§2.4), for 1.1.0 (§2.5, real runs on Linux + node 24 inside this image) and for 1.11.0
# (§2.7). Every bullet below still holds on 1.11.0. 0.87.1's only CLI change was that
# `--mode` rejects a missing/invalid value instead of silently ignoring it (`rpc` is valid); 0.99's
# are a new `pi mcp` subcommand and `-e builtin:<name>` / `-ne` now also covering pi's new built-in
# extensions (codemode, tool-search, mcp) — none of which this image relies on; 1.0.x–1.1.0 only
# added `--no-mcp`, `*` patterns and `+name`/`-name` entries for `--tools`, and 1.2.0–1.11.0
# `--agent-dir` (the flag form of `PI_CODING_AGENT_DIR`), none of which it uses:
#   - packages/coding-agent/docs/containerization.md "Plain Docker" recipe is the base for the
#     runtime stage below: `node:24-bookworm-slim`, apt `bash ca-certificates git ripgrep`,
#     `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`. This Dockerfile adds
#     curl/python3/python3-pip/python3-venv/build-essential on top, per this task's own toolchain
#     list — pi's own install needs none of them (no native compilation: 0.84.4's one optional
#     native dep, @mariozechner/clipboard, shipped prebuilt platform binaries, and 0.86.0 dropped
#     it for bundled clipboard helpers); they exist for the agent's own bash/python tool use
#     inside the container.
#   - packages/coding-agent/package.json `engines.node: ">=22.19.0"` — node:24 satisfies it.
#   - packages/coding-agent/src/cli/args.ts: `--mode rpc`, `--session-dir <dir>`,
#     `--system-prompt <text-or-path>`, `--extension`/`-e <path>` (repeatable) are the real CLI
#     flags. There is NO `--system-prompt-file` flag.
#   - packages/coding-agent/src/core/resource-loader.ts `resolvePromptInput`: `--system-prompt`'s
#     value is read as a *file's contents* when `existsSync(value)` is true, otherwise used as
#     literal text — so `--system-prompt /opt/nexttime/platform/system-prompt.md` (entrypoint.sh)
#     does exactly what a `--system-prompt-file` flag would, without one existing.
#   - packages/coding-agent/src/config.ts: the installed package's `piConfig.name` is unset, so
#     `APP_NAME` defaults to `"pi"` and `ENV_AGENT_DIR` = `PI_CODING_AGENT_DIR`. `getAgentDir()`
#     honors that env var, and `getModelsPath()` = `<agentDir>/models.json` — so entrypoint.sh's
#     link from `${PI_CODING_AGENT_DIR}/models.json` to the read-only `/opt/nexttime/models.json`
#     mount (worker-supervisor's spawn spec) is exactly the path pi itself reads.
#   - packages/coding-agent/src/core/extensions/loader.ts: `-e <path>` loads via jiti, which
#     serves `@earendil-works/pi-{coding-agent,ai,agent-core,tui}` and `typebox/{compile,value}`
#     imports from pi's own copies, never the extension's own `node_modules` — so
#     @nexttime/platform-extension's own `@earendil-works/pi-coding-agent` dependency (needed for
#     its TS types) is redundant at runtime but harmless. Since 0.99.2 `bin.pi` is
#     `dist/bundle/cli.js`, a self-contained esbuild bundle with pi-ai / pi-agent-core / pi-tui
#     inlined, and those copies are the bundle's `virtualModules` (bundle/chunks/jiti-loader-*.js),
#     not files under /opt/pi/node_modules. `@nexttime/shared` is NOT one of them, so it DOES need
#     to resolve from the extension's own `node_modules`, which `pnpm deploy --prod` (build stage)
#     provides.
#   - packages/coding-agent/src/core/tools/index.ts: built-in tools are bash/edit/find/grep/ls/
#     powershell/read/write; pi's own default *active* set is only `read`/`bash`/`edit`/`write`
#     (`core/sdk.js` `defaultActiveToolNames`, identical in 0.84.4 and 0.87.1; 0.99.2 moved it to
#     `core/settings-manager.js` `DEFAULT_TOOL_NAMES`, same four). 0.99's built-in `codemode` and
#     `tool_search` tools register with `defaultActive: false`, so they stay off. Since 2026-09-27
#     (STATUS leftover 95) entrypoint.sh writes `defaultTools` = read/bash/edit/write/grep/find/ls
#     into pi's global settings, so every built-in this image can run is active (design doc
#     §7.2/§7.3/§11 "内置工具全开"); `powershell` stays off (no pwsh here). Never `--tools`: it is
#     an allowlist over extension tools too and would drop the platform extension's kernel tools.
#
# Build context is the repo root: `docker compose build worker-runtime` (docker-compose.yml
# `worker-runtime` service, profile `build-only` — it exists only to produce the
# `nexttime-ai-worker-runtime` image @nexttime/worker-supervisor references by name; that
# service is never itself `up`).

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
RUN corepack pnpm --filter @nexttime/platform-extension... build
RUN corepack pnpm --filter @nexttime/platform-extension deploy --prod --legacy /out/platform-extension

# node:24-bookworm-slim by digest, from its GHCR copy (deploy/image-mirrors.json)
FROM ghcr.io/btnalit/nexttime-mirror-node@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS runtime

# Toolchain the entry/Worker agent's own bash/python tool use needs (docs/development-tasks.md
# S1.5 task brief) — not a pi runtime requirement (see header). One apt layer, cleaned after.
# `ripgrep` is also what pi's own `grep` tool runs (`rg`); `fd`, which its `find` tool runs, comes
# from the next layer.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git curl ca-certificates python3 python3-pip python3-venv build-essential ripgrep \
 && rm -rf /var/lib/apt/lists/*

# fd for pi's `find` tool (STATUS leftover 698). pi looks for a copy under its agent directory,
# then for `fd` / `fdfind` on PATH, and otherwise downloads one from GitHub — which PI_OFFLINE=1
# (below) switches off, so with no fd every `find` call failed. Not Debian's `fd-find`: bookworm
# ships fd 8.6.0, and outside a git repository pi passes `--no-require-git`, which fd added in
# 8.7.0 — 8.6 rejects it, so `find` would still fail in every Worker directory that is not a
# clone. Instead fd's own static (musl) release build at a pinned version, checked against the
# SHA-256 recorded here; amd64 and arm64 only, any other architecture stops the build. Bumping fd
# means changing the version and both digests together (docs/runbooks/pi-upgrade.md 2.2); no bot
# watches this pin, so it is checked in each dependency wave. fd's two license files (MIT / Apache
# 2.0) go to /usr/local/share/doc/fd beside it. The self-check after `ENV PI_OFFLINE=1` runs pi's
# `find` and `grep`, so a binary pi cannot use fails the build.
RUN set -eu; \
    fd_version=10.5.2; \
    case "$(dpkg --print-architecture)" in \
      amd64) fd_target=x86_64-unknown-linux-musl; \
             fd_sha256=7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694 ;; \
      arm64) fd_target=aarch64-unknown-linux-musl; \
             fd_sha256=63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a ;; \
      *) echo "no pinned fd build for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    fd_name="fd-v${fd_version}-${fd_target}"; \
    curl -fsSL --retry 3 -o /tmp/fd.tar.gz \
      "https://github.com/sharkdp/fd/releases/download/v${fd_version}/${fd_name}.tar.gz"; \
    echo "${fd_sha256}  /tmp/fd.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/fd.tar.gz -C /tmp \
      "${fd_name}/fd" "${fd_name}/LICENSE-MIT" "${fd_name}/LICENSE-APACHE"; \
    install -m 0755 "/tmp/${fd_name}/fd" /usr/local/bin/fd; \
    install -d /usr/local/share/doc/fd; \
    install -m 0644 "/tmp/${fd_name}/LICENSE-MIT" "/tmp/${fd_name}/LICENSE-APACHE" \
      /usr/local/share/doc/fd/; \
    rm -rf /tmp/fd.tar.gz "/tmp/${fd_name}"

# Pinned exact version (docs/development-tasks.md §0.3 "pi 锁 @earendil-works/pi-coding-
# agent@<pi.version>", currently 1.11.0). --ignore-scripts matches pi's own containerization.md
# recipe (header above; unchanged through 1.11.0 — none of pi's dependencies needs an install
# script).
#
# The whole dependency tree is pinned, not just pi: up to 0.99.2 pi published an
# npm-shrinkwrap.json, so `npm install -g pi@<v>` was reproducible; 1.0.1 dropped it ("Use the
# pi.dev installer for pinned installations"), after which a global install resolves pi's own
# `^1.x` ranges to whatever is newest at build time. The code `pi --mode rpc` runs does not drift
# that way — the CLI is the self-contained bundle (header, loader.ts note), with pi-ai etc.
# inlined — but the rest of /opt/pi would: the bundle's real externals (photon-node, typebox, the
# optional aws-sdk crt signer), the files a later pi could start loading from node_modules if
# upstream stops bundling, and the tree an image scan or audit sees. deploy/worker-runtime/pi/
# holds a package.json naming pi at exactly pi.version plus its package-lock.json, and `npm ci`
# installs exactly that tree into /opt/pi, so two builds of one commit get the same file tree
# (docs/runbooks/pi-upgrade.md §3).
#
# Single source of truth (docs/runbooks/pi-upgrade.md "升级契约"): the root `pi.version` file.
# npm needs literal versions in package.json / package-lock.json (and pnpm in
# packages/platform-extension/package.json), so those copies are kept honest against pi.version by
# scripts/check-pi-version-consistency.sh (`pnpm ci:guards`), and this RUN refuses to build an image
# whose installed pi is not pi.version — see the runbook for why a Dockerfile ARG wired through
# docker-compose.yml's build args was not used instead (these COPYs need no change to the build
# invocation `docker compose build worker-runtime` already uses).
COPY pi.version /tmp/pi.version
COPY deploy/worker-runtime/pi/package.json deploy/worker-runtime/pi/package-lock.json /opt/pi/
# This layer's own cache key is only `pi.version` and the two pin files (the COPYs right above it,
# on top of the stable apt/user layers above that) — bumping pi invalidates exactly this RUN and
# nothing earlier, so a release that doesn't touch pi still skips this download entirely. The cache
# mount is the STATUS leftover 93 fix's other half: even a *version bump* reuses whatever of the new
# version's dependency tree npm already has tarballs for, instead of re-downloading it whole
# against this host's gateway (see docs/runbooks/release.md §3.4).
RUN --mount=type=cache,id=npm-cache,target=/npm-cache \
    cd /opt/pi \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --cache=/npm-cache \
 && PI_VERSION="$(cat /tmp/pi.version)" \
 && INSTALLED="$(node -p "require('/opt/pi/node_modules/@earendil-works/pi-coding-agent/package.json').version")" \
 && if [ "$INSTALLED" != "$PI_VERSION" ]; then echo "worker-runtime: deploy/worker-runtime/pi installs pi $INSTALLED, pi.version says $PI_VERSION" >&2; exit 1; fi \
 && ln -s /opt/pi/node_modules/.bin/pi /usr/local/bin/pi \
 && rm /tmp/pi.version

# Same non-root uid:gid every other @nexttime/* image uses (kernel/agent-host/worker-supervisor/
# llm-proxy/egress-proxy Dockerfiles; scripts/host-env-init.sh CONTAINER_UID/CONTAINER_GID) —
# design doc §7.3/§11 "非 root". --home-dir /workspace: at runtime /workspace is always the
# per-user bind mount (worker-supervisor spawn spec), not image content, so HOME just needs to
# name that mount point, not pre-exist with real content.
RUN groupadd --system --gid 10001 nexttime \
 && useradd --system --uid 10001 --gid nexttime --home-dir /workspace --shell /usr/sbin/nologin nexttime \
 && mkdir -p /workspace && chown nexttime:nexttime /workspace

COPY --from=build /out/platform-extension /opt/nexttime/platform-extension
COPY --chmod=755 deploy/worker-runtime/entrypoint.sh /opt/nexttime/entrypoint.sh
# Whitelist start (entrypoint.sh header, STATUS leftover 422): pi's settings and the default system
# prompt are image content, root-owned and read-only like the rest of /opt/nexttime — and so is
# the settings variant of a Worker limited to reading files (`pi-settings-read-only.json`, S11 GO18a
# P3: a goal reviewer; entrypoint.sh picks it by NEXTTIME_BUILTIN_TOOLS). The two
# mount points worker-supervisor binds read-only (host-paths.ts) exist in the image, so neither
# Docker nor gVisor has to create one on the read-only root filesystem: `platform/` (the
# published system prompt and Skills) and `models.json`.
COPY --chmod=644 deploy/worker-runtime/pi-settings.json deploy/worker-runtime/pi-settings-read-only.json deploy/worker-runtime/default-system-prompt.md /opt/nexttime/
# The `rg` and `fd` such a Worker searches with: no ignore rules (entrypoint.sh header).
COPY --chmod=755 deploy/worker-runtime/read-only-bin /opt/nexttime/read-only-bin
RUN mkdir -p /opt/nexttime/platform && touch /opt/nexttime/models.json

# pip installs as the non-root user under the read-only root filesystem (design doc §7.3 "只读根
# 文件系统只写工作目录与 /tmp"): PYTHONUSERBASE under /workspace, which is always writable (the
# per-user bind mount) — never the default `~/.local` resolution some pip versions derive
# differently across HOME-handling edge cases. PATH picks up console-script entry points pip
# --user installs there, after the image's own programs (STATUS leftover 1159). entrypoint.sh sets
# its own PATH in this same order; this one is what `docker exec` gets.
ENV PIP_USER=1
ENV PYTHONUSERBASE=/workspace/.local
ENV PATH=$PATH:/workspace/.local/bin

WORKDIR /workspace
USER nexttime
ENV NODE_ENV=production
ENV HOME=/workspace
# pi (0.84.4; unchanged through 1.11.0, whose `dist/main.js` still skips the RPC-mode catalog refresh
# under it) performs "startup network operations" of its own — a release check
# (dist/utils/version-check.js → https://pi.dev/api/latest-version) and a remote model-catalog
# refresh (DEFAULT_CATALOG_BASE_URL = https://pi.dev, written to <agentDir>/models-store.json) —
# observed on the host as unexplained `pi.dev` entries in Turns' activities.metadata.egress.
# PI_OFFLINE=1 is pi's own documented switch for exactly this ("--offline: Disable startup
# network operations (same as PI_OFFLINE=1)"; it also covers the version check). The image is
# pinned and models.json is generated by the platform, so nothing is lost — and every agent
# container's outbound traffic should be the agent's own, not the runtime's. Image-level ENV: it
# does not depend on worker-supervisor's env allowlist, which deliberately passes nothing else.
ENV PI_OFFLINE=1

# Self-check (STATUS leftover 698): pi's own `find` and `grep` tools, from the pi installed above,
# run as this image's user, offline, against a scratch directory under /tmp (removed afterwards). A
# tool that cannot run fails the build here instead of failing every Worker call; so does a search
# tool of a Worker limited to reading files that leaves a file out. The script says
# why running the tools beats checking the binaries; it is bind-mounted, not copied into the image.
RUN --mount=type=bind,source=deploy/worker-runtime/selfcheck-search-tools.mjs,target=/tmp/selfcheck-search-tools.mjs \
    node /tmp/selfcheck-search-tools.mjs

# Self-check (STATUS leftover 1159): this image's own entrypoint, started with same-named files in
# the workspace, runs only the image's programs, and a tool installed in the workspace is still
# found. Bind-mounted like the one above; it cleans up after itself.
RUN --mount=type=bind,source=deploy/worker-runtime/selfcheck-startup-path.sh,target=/tmp/selfcheck-startup-path.sh \
    /bin/sh /tmp/selfcheck-startup-path.sh

# S7-E (docs/platform-admin-design.md §6.5 "镜像 label"; docs/development-tasks.md §5d S7-E):
# `worker-supervisor`'s `GET /images` (packages/worker-supervisor/src/docker-client.ts
# `IMAGE_PI_VERSION_LABEL`) lists only images carrying these three labels — the kernel's
# `runtime_inventory`/`pi_drift` capabilities read them back over that HTTP call, never by
# reaching into the image build itself.
#
# Same "build arg -> image metadata, value supplied by the *build* shell's environment" shape
# `packages/kernel/Dockerfile`'s own `KERNEL_VERSION` already uses (see that file's header comment
# for the full "why not derive it inside the Dockerfile" reasoning — `.git/` is excluded from the
# build context here too, and this image has no equivalent way to read
# `packages/platform-extension/package.json`'s own version after `pnpm deploy` flattens it away).
# `pi.version` stays the single source of truth for the *pinned dependency* (the `COPY pi.version`
# + `npm ci` of deploy/worker-runtime/pi/ above, which asserts the installed pi equals it) —
# `PI_VERSION` here is only the transient carrier that copies
# that same file's content into this label, computed by the build invoker immediately before
# `docker compose build worker-runtime`:
#
#   export PI_VERSION="$(cat pi.version)"
#   export PLATFORM_EXTENSION_VERSION="$(node -p "require('./packages/platform-extension/package.json').version")"
#   export BUILT_FROM="$(git describe --tags --abbrev=0) ($(git rev-parse --short HEAD))"
#
# (docs/runbooks — "运行层" operations section). Unset -> "dev", matching KERNEL_VERSION's own
# fallback for a local/CI build that never exported these.
ARG PI_VERSION=dev
ARG PLATFORM_EXTENSION_VERSION=dev
ARG BUILT_FROM=dev
LABEL ai.nexttime.pi-version="${PI_VERSION}" \
      ai.nexttime.platform-extension-version="${PLATFORM_EXTENSION_VERSION}" \
      ai.nexttime.built-from="${BUILT_FROM}"

# The mount layout this image's entrypoint.sh expects from worker-supervisor, which refuses to
# start an image without the version it speaks (packages/worker-supervisor/src/runtime-contract.ts).
# 2 = the whitelist start (STATUS leftover 422): platform directory and models.json under
# /opt/nexttime, nothing of pi's under /workspace. 3 = NEXTTIME_BUILTIN_TOOLS (S11 GO18a P3):
# `read_only` starts pi with only the built-in tools that read files. A literal, not a build arg:
# it describes this file's entrypoint, so every build from it carries it. Bump both together.
LABEL ai.nexttime.runtime-contract="3"

ENTRYPOINT ["/opt/nexttime/entrypoint.sh"]
