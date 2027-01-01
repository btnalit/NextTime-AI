# `@nexttime/collector-host-inventory`

Structural host-inventory collector (design doc §7.8 采集器, §10.1, §10.2; `docs/development-tasks.md`
S3.3). Observes Docker/systemd/git structural facts on one Host and writes them into the graph
through the kernel's `register_source`/`submit_observations` capabilities. Read-only: this
collector never restarts, starts, stops, or otherwise mutates anything it observes — no approval
gate applies to it (S3.3's own acceptance: "批准：否（只读）").

For the operator-facing deploy/verify walkthrough, see `docs/runbooks/host-collector.md`. This file
covers the package's own internals.

## Data sources

| Source | Module | Notes |
|---|---|---|
| Docker Engine API | `docker-client.ts` | `dockerode` over `DOCKER_HOST` (a dedicated `docker-socket-proxy-collector` instance — no `docker.sock` mount, no docker CLI in the image). Containers, images, networks, volumes, host info. That proxy lets through the six requests this client sends and nothing else (legacy 1281): `deploy/docker-proxy-collector/haproxy.cfg.template`, held against the client by `src/proxy-rules.test.ts`; a new request needs its path there. |
| systemd | `systemd.ts` | `systemctl list-units --type=service`, only when `/run/systemd` is mounted (optional — skips cleanly otherwise). |
| Process tree | `process-tree.ts` | Limited to the agent-runtime process's own subtree. **Current default deployment has no `pid: host`**, so this collector's own `/proc` never shows a different container's processes — `collectProcessTree` legitimately returns `skipped: true` every run in that shape; this is documented, not a bug. See that module's own doc comment for the full reasoning and the (declined) alternative. |
| git remotes | `repository.ts` | `git remote -v` for each path in `HOST_INVENTORY_REPOSITORY_PATHS` (optional, empty by default). **Disabled in the shipped compose** (not forwarded, no repo mounted — decision D-27); remote URLs are stripped of userinfo, query and fragment before use (R-25). |
| RAGFlow KnowledgeBase/Document (S3.4) | `ragflow.ts` | `observe_operation(kb.list)` / `observe_operation(kb.documents)` on a RAGFlow Gatekeeper, only when `RAGFLOW_GATEKEEPER_ID` is set (optional, off by default). |

## Ontology mapping

Every ObjectType/LinkType this collector writes for phases 1-3 comes from `ontology/ops-assets-
v1.yaml` (S3.1); phase 4's `KnowledgeBase`/`Document`/`part_of`/`served_by` come from `ontology/
ops-assets-v2.yaml` (S3.4, a superset of v1 — same family, next version). `observation-builder.ts`
(phases 1-3) and `ragflow.ts`'s `buildRagflowObservations` (phase 4) are the pure modules that map
raw collected data onto those schemes. Some identity fields (`ComposeProject.hostId`,
`Container.composeProjectId`, `KnowledgeBase.gatekeeperId`, …) must hold *another Object's own graph
id* (`ops-assets-v1.yaml`'s own header comment) — a value this collector cannot invent ahead of
time. It resolves this with dependency-ordered `submit_observations` phases, all sharing one
Activity (`run.ts`'s own doc comment has the full phase table):

1. **Phase 1** — Host, Repository, Image, Process (no dependency on any resolved id). The response's
   `objects[]` gives back Host's real graph id.
2. **Phase 2** — ComposeProject, Volume, Network, SystemdService (need Host's resolved id from
   phase 1). The response gives back each ComposeProject's real graph id.
3. **Phase 3** — Container (needs its ComposeProject's resolved id from phase 2), with every link
   hanging off it (`uses_image`, `mounts`, `attached_to`, `exposes`, `depends_on`, `part_of`,
   `runs_on`).
4. **Phase 4** (S3.4, optional) — KnowledgeBase/Document, only when `RAGFLOW_GATEKEEPER_ID` is set.
   Independent of Host/Container (`gatekeeperId` here is a *configured* value, not one resolved from
   an earlier phase), so it needs no previously-resolved id and runs after phase 3 unconditionally
   of whether phase 3 ran. Non-fatal: unlike Docker, a RAGFlow Gatekeeper being unreachable only
   skips this one phase (logged as a warning) — it never fails the run. All or nothing (R-70): the
   phase carries an S5.2 window over KnowledgeBase/Document, so it is submitted only after every
   page of `kb.list` and of every KnowledgeBase's `kb.documents` was read; any failed or
   inconsistent read (including RAGFlow's own non-zero `code` in a 200 body) skips the phase, window
   included, and leaves the existing Facts as they are. See `ragflow.ts`'s own doc
   comment for the two-independent-write-paths note (the gate's own `observe_operation` call also
   writes its own low-fidelity `{id}`-identified facts, unconditionally — documented in
   `ontology/ops-assets-v2.yaml`'s header comment, not something this collector reconciles).

## Sanitization (`redact.ts`)

Every process command line is sanitized **before** it is ever placed into an Observation — never
after. Two tiers, both fail closed:

1. Structural redaction: `--token=X` / `password=X` / `key=X` / `Bearer <token>` → `***`.
2. A broad "still looks like a live secret" sniff (JWT-shaped tokens, or any other long opaque
   32+ character run) applied to the *already-redacted* text — catches anything tier 1 missed.

If **either tier fails for any single process**, this collector drops the **whole batch** for this
run — no partial submission, no network call to the kernel at all for this cycle — and the process
exits non-zero (`run.ts`'s own ordering: sanitization happens before `register_source`, the very
first kernel call this collector ever makes). `environ` (`/proc/<pid>/environ`) is never read
anywhere in this package.

## Identity across runs

`register_source` is idempotent on (kind, name) since S5.3 (kernel migration core 0028): this
collector calls it on every run with `HOST_INVENTORY_SOURCE_KIND` / `HOST_INVENTORY_SOURCE_NAME`
and gets the same Source back (`created: false`), so it keeps no local state at all — the pre-S5.3
state file and `HOST_INVENTORY_SOURCE_STATE_FILE` are gone. A stable Source is not cosmetic: it
is what keeps every run's Facts resolving to the *same* origin (`resolveFactOrigin`, S3.2's
`substrate/epistemic/conflicts.ts`) — the mechanism behind the acceptance criterion "两遍无重复无
Conflict" — and what the S5.2 observation window means by "this Source's Facts". A 409
`source_identity_conflict` on start means the name is already another owner's Source in this
workspace: choose another `HOST_INVENTORY_SOURCE_NAME`.

## Configuration

See `src/config.ts` for the authoritative list; summary:

| Env var | Required | Default | Meaning |
|---|---|---|---|
| `KERNEL_URL` | yes | — | Kernel HTTP base URL, e.g. `http://kernel:8080`. |
| `NEXTTIME_HANDLE_TOKEN_FILE` | no | `/run/secrets/collector_host_inventory_token` | This collector's Handle bearer token (minted by `bootstrap.js issue-service-handle`), read fresh on every call. |
| `DOCKER_HOST` | no | (Unix socket fallback) | `tcp://docker-socket-proxy-collector:2375` in compose. |
| `HOST_INVENTORY_RUN_SYSTEMD_PATH` | no | `/run/systemd` | Presence check gating `systemctl` calls. |
| `HOST_INVENTORY_REPOSITORY_PATHS` | no | (none) | `:`-separated list of git repo paths to observe `git remote` for. |
| `HOST_INVENTORY_INTERVAL_MS` | no | `900000` (15 min) | Loop interval when not run with `--once`. |
| `HOST_INVENTORY_FAILURE_STREAK_ALERT` | no | `3` | Interval mode (S6, leftover 41): after this many consecutive failed cycles the per-cycle log line becomes `level: "error", message: "collector failing repeatedly"` (every failed cycle already carries `consecutiveFailures` and, for a refused kernel call, `kernelStatus` / `kernelErrorCode` — a string of `401 unauthorized` means the Handle no longer works: re-mint it). The process keeps looping; the kernel-side twin is `ops.collector_silent` in `GET /internal/metrics`. |
| `HOST_INVENTORY_SOURCE_NAME` / `HOST_INVENTORY_SOURCE_KIND` | no | `host-inventory` / `host-inventory-collector` | `register_source`'s own `name`/`kind` — this collector's identity across runs (see above). |
| `RAGFLOW_GATEKEEPER_ID` | no | (unset — phase 4 skipped) | S3.4: the RAGFlow Gatekeeper instance's own graph object id (`docs/runbooks/host-gatekeepers.md`). Requires this collector's own Handle to also hold `observe_operation` in its capability scope (`docs/runbooks/host-collector.md`). |

CLI: `--once` runs a single cycle and exits with that cycle's own exit code (for a host cron/
systemd-timer-driven invocation); omitted, this process loops until `SIGTERM`/`SIGINT`.

## Testing

`pnpm --filter @nexttime/collector-host-inventory test` — pure-function/fake-backed unit tests only
(no real Docker/`/proc`/kernel needed; this machine has neither Docker nor a real `/proc`). Every
IO boundary (`DockerClient`, `KernelClient`, `ProcFsReader`, `SystemctlRunner`, `GitRunner`) is an
injectable interface for exactly this reason.
