# gatekeepers/docker

Preset `cli`-kind Gatekeeper 接入包 (design doc §7.5, §7.10; docs/development-tasks.md S2.5) for
the host's own Docker Engine. Talks to the Docker Engine API via `dockerode` — **no `docker` CLI
binary in this image**. As of fix/gate-docker-socket-proxy this container no longer bind-mounts
`/var/run/docker.sock` directly: `docker-compose.yml` puts it behind its own dedicated
`docker-socket-proxy-gate` instance (`DOCKER_HOST=tcp://docker-socket-proxy-gate:2375` on the
`dockerapi-gate` network) — see that service's own compose comment for the endpoint inventory, and
`src/docker-client.ts`'s module doc comment for the `DOCKER_HOST` wiring. That proxy lets through the
seven requests this gate's client sends and nothing else (legacy 1164):
`deploy/docker-proxy-gate/haproxy.cfg.template`, held against the client by `src/proxy-rules.test.ts`.
An Operation that needs another Docker call needs its rule there, in the same change.
`DOCKER_SOCKET_PATH` (a plain Unix socket) survives as the fallback for tests and any non-compose
run that never sets `DOCKER_HOST`.

## Which build (task brief: "a small TS package … or a config-only instance … say which")

A small TS package with its own `src/index.ts`, **not** `@nexttime/gatekeeper-base`'s
env-driven `main()`/`startGatekeeperServer()`. Reason: `main()`'s `GATE_TRANSPORT_KIND=cli` path
always constructs the base package's own `CliTransport` (`kinds/cli.ts`), which renders each
Operation's `binding.command_template` and runs it with `execFile` against a real binary on
`$PATH` — i.e. it shells out to `docker`, which this task explicitly forbids. `GatekeeperBase`
itself is transport-agnostic (one `Transport` instance for the whole manifest, chosen by the
caller, not derived from `binding.kind`), so this package supplies its own `Transport`
(`src/transport.ts`) backed by `dockerode` instead — the "construct `GatekeeperBase`/
`createGatekeeperServer` directly" escape hatch `@nexttime/gatekeeper-base`'s own README
documents for a gate needing "anything more specific" than the common single-transport case.
Every Operation still declares `binding.kind: 'cli'` (so it validates against `@nexttime/shared`'s
`CliBindingSchema` and the manifest's wire shape stays consistent with what a `cli`-kind gate
looks like from the outside) — `binding.command_template` is documentary/`simulate`-fallback text
only; it is never executed.

## Manifest (`manifest.json`)

| Operation | mode | blast_radius | auto_approvable | await_decision | notes |
|---|---|---|---|---|---|
| `containers.list` | observe | low | true | false | → `Container` facts (all containers except agent containers, see below; `all:false` filters to running only); each container as a list item (below) |
| `container.inspect` | observe | low | true | false | → one `Container` fact; the one Operation that returns a container's labels |
| `compose.ls` | observe | low | true | false | groups containers by `com.docker.compose.project` label (`project` for one); each a list item without its project |
| `container.logs_tail` | observe | low | true | false | the last `tail` lines (200 by default) of stdout and stderr, each starting with its time; `since` limits them to a period (below); a platform service's log only when it is named (below) |
| `container.restart` | execute | medium | **false** | **false** | `simulate` returns the target container; idempotent `apply`; queued per container (`target`, see below); held to the change scope |
| `compose.up` | execute | high | **false** | true | starts existing stopped containers in the named project (see below); held to the change scope |
| `compose.down` | execute | high | **false** | true | stops running containers in the named project; held to the change scope |

`reads`/`writes` on every Operation carry `Container` — the S2.6 meta-ontology `reads`/`writes`
LinkTypes this Gatekeeper's Operation objects expose.

### What a result carries per container (legacy 966)

Every Operation but `container.inspect` returns each container as a list item: `id`, `name`,
`image`, `state`, `status`, and its compose `project` and `service` (each left out when the
container has no such label). Labels are `container.inspect`'s alone: a compose container carries a
dozen or more, and with them a list of eighteen containers ran past what a Worker's tool result
shows. `src/payload-budget.test.ts` holds the lists to 320 compact JSON characters a container on a
host of 40; a field that would break it goes into `container.inspect`.

### Queue target of `container.restart` (S11 GO12)

`container.restart` declares `"target": {"object_type": "Container", "params": ["id"]}`: the
platform orders a restart only behind earlier requests on the same `id` and behind requests on
the whole gate (`compose.up`, `compose.down`, which act on every container of a project and so
declare no target). A restart of one container no longer waits for a restart of another one that
is awaiting approval. See `docs/runbooks/add-gatekeeper.md` §6.1.

**Alias risk.** `id` accepts a full id, an id prefix or a name. The platform compares the values
as given, so `restart("web")` and `restart("3f2a…")` on the same container are two instances to
it, and the two requests may run at the same time: the container is restarted twice in quick
succession instead of once after the other. Callers that need a strict order on one container
should name it the same way every time, preferably by the full `id` that `containers.list` and
`container.inspect` return (the form the gate itself acts on after resolving the param).

The declaration takes effect in a workspace once its owner aligns the gate's Operations
(resync); an upgrade alone changes no published Operation.

### Log lines carry their time, and can be read since a moment (legacy 1187)

`container.logs_tail` returns `{id, tail, since?, readAt, lines, text}`. Every line of `text` starts
with the time Docker received it (RFC 3339, UTC, cut to the second), whether or not the program
writes a time of its own; the two may differ, since a program can write about an earlier moment.
Docker splits a line over 16 KiB into pieces; the gate joins them again.

`since` is optional: a duration back from now (`30m`, `24h`, `7d`) or an RFC 3339 time with its
zone. The result has only the lines from then on, still at most `tail` of them, and `since` in the
result is the moment it was read as. A value that is not a time, or a time still to come, is refused
with 403 `operation_refused` instead of returning an empty log, which would read as "nothing
happened". `lines` is how many Docker returned, counted the way it counts `tail` (each piece of a
split line is one): when it equals `tail`, there may be older lines in the period that were not read.

### Platform agent containers are out of reach (R-04)

This gate never lists or touches the platform's own **agent** containers — the entry and Task
containers worker-supervisor spawns, labelled `nexttime.role` (`entry` / `worker`). Their stdout
is pi RPC (prompts, tool calls, tool results) of whichever principal owns them, so tailing one
would read another user's agent session across workspaces.

- They are filtered out of every enumeration: `containers.list`, `compose.ls`, and
  `compose.up`/`compose.down`'s targets and results.
- Every per-container Operation (`container.inspect`, `container.logs_tail`,
  `container.restart`; `observe`, `simulate` and `apply` alike) first resolves its `id` — a full
  id, an id prefix or a name — to the container it names, refuses an agent container by that
  container's own labels with 403 `operation_refused` (`OperationRefusedError` from
  `@nexttime/gatekeeper-base`), and otherwise acts on the resolved full id.
- A refused `apply` releases its idempotency reservation: a retry with the same
  `actionRequestId` is refused again, not 409.
- An `id` is refused the same way, before any call to the daemon, unless it reads as a container
  id, id prefix or name: a letter or digit, then letters, digits, `_`, `.` or `-` (a name without
  its leading `/`). dockerode puts `id` into the request path as it is, and over tcp that path is
  resolved as a URL, so `x/../../info` would otherwise reach `GET /info/json` (legacy 196).

The platform's service containers (kernel, postgres, caddy, …) are listed and inspected like any
other — `container.inspect` returns only the summary above (no env) — but never changed, and the log
of one is read only when it is named (the next two sections).

### Which containers may be changed (legacy 1153)

`container.restart`, `compose.up` and `compose.down` act only on the compose projects a **platform
administrator allowed** on this gate's instance, and never on the platform's own. The socket proxy
in front of the Docker Engine lets through restart, start and stop, and no other change, but it knows
methods and paths, not containers — what may restart one container may restart any — so this check, in `src/change-scope.ts`, is what keeps an approved
change off the platform's kernel and database and every other service on the host. In order:

1. **The platform's own project** — the one this gate's own container is in, read from Docker by the
   container's host name — is always refused, whatever the list says. If the gate cannot tell which
   project that is, it refuses every change.
2. **A container in no compose project** is refused: a scope lists projects.
3. **Any other project** is refused unless it is on the list. The gate reads the list from the
   kernel for every single call (`GET /internal/gates/:gateId/change-scope`, with the credential it
   announces with) and keeps no copy: taking a name off works from the next call on. A list nobody
   has set yet, an empty one, and one that cannot be read all allow nothing.

The preview (`simulate`) and the `apply` are refused alike, with 403 `operation_refused`; the
message starts with the rule that stopped it (`change_scope_not_listed: …`; the rules are shared
`GATE_CHANGE_REFUSAL_RULES`) and lists what is allowed. The kernel records it as the reason the
request failed, and the console reads the rule to say who can do what about it. A refused `apply` frees its key.

With each heartbeat the gate reports the platform's project and the other projects on the host
(`changeScope`), so the console can offer them to pick from: Platform → Integrations → this gate
(`update_gate_instance` `changeScopeAllowed`). Reading does not go by this list; the logs of the
platform's own services go by another (next section).

### Which of the platform's logs may be read (legacy 1164)

Reading through a gate takes no grant: every member of a workspace that enabled this gate may. What
the platform's own services log belongs to no workspace, so `container.logs_tail` hands out the log
of one only when a **platform administrator named the service** on this gate's instance. The check is
in `src/log-scope.ts`, after the target is resolved and before Docker is asked for the log:

1. **The gate cannot tell which project is the platform's** (`platform_unknown`): every log is
   refused, because any container might be one of its services.
2. **The container is not in the platform's project**: read, as before. No list is asked for.
3. **It is, and its service is not on the list** — the list cannot be read (`list_unavailable`),
   nobody has set one (`list_unset`), or the name is not on it (`not_listed`): refused. The name is
   the container's own `com.docker.compose.service` label, matched exactly. A container without one,
   and a one-off container (`docker compose run`), count as not listed whatever they are called.

A refusal is 403 `operation_refused`, its message starting with the rule
(`log_scope_list_unset: …`, shared `GATE_LOG_REFUSAL_RULES`). Like the change scope, the list is read
from the kernel for every call (`GET /internal/gates/:gateId/log-scope`) and never kept: taking a
name off works from the next call on. What was read before stays where it was written.

The gate reports the platform's services with each heartbeat (`logScope`, next to `changeScope`), for
the console to offer: Platform → Integrations → this gate (`update_gate_instance` `logScopeAllowed`).
The report decides nothing. The two lists are apart on purpose, each with its own field, read and
refusals: naming a service for its log does not let anything change it.

**Next to a kernel from before this list**, the heartbeat's new field is refused with 400 and the
gate sends that heartbeat once more without it (one `announce: … sent once more without it` warning
each time, naming the field), so its health and change scope go on as usual; the list cannot be read,
so no platform service's log is. The same warning next to a kernel that does know the list means it
refused what the field holds: the gate still goes by the list, while the console says this gate does
not.

### `compose.up`/`compose.down` — reduced semantics (known deviation)

Only the Docker Engine API (via `dockerode`) is available in this image — no `docker compose`
binary (forbidden: "no docker CLI in the image") and no bundled Compose-file parser. `compose.up`
starts every **already-existing** stopped container labelled
`com.docker.compose.project=<project>`; `compose.down` stops every running one. Neither pulls
images, creates/recreates services, nor manages networks/volumes — this is not a full Compose
reconciliation. A future task wanting real `docker compose up`/`down` semantics would need either
a bundled Compose binary (which reopens "no CLI in the image") or a from-scratch TS
implementation of Compose's file-parsing + reconciliation logic; out of scope here.

## Credentials

None — the trust boundary is network reachability to the Docker Engine API itself (as of
fix/gate-docker-socket-proxy: the `dockerapi-gate`-network-only, allowlisted
`docker-socket-proxy-gate` service — see above), not a bearer token. `src/index.ts`'s
`NoCredentialResolver` always resolves to `{}`.

## Idempotent `apply`

Handled entirely by `@nexttime/gatekeeper-base`'s `GatekeeperBase`/`JsonFileIdempotencyStore` — a
repeat `apply` for `container.restart` with the same `actionRequestId` (the `/gate/apply` request
field — renamed from `idempotencyKey`, docs/wire-contract-conventions.md §1) returns the stored
result without calling `dockerode` again (`src/transport.test.ts` asserts `client.restartCalls`
stays at length 1 across two `apply` calls with the same key).

## Env

| Var | Default | Notes |
|---|---|---|
| `DOCKER_SOCKET_PATH` | `/var/run/docker.sock` | fallback `dockerode` `socketPath` — only used when `DOCKER_HOST` is unset/unparsable |
| `DOCKER_HOST` | (unset) | `tcp://docker-socket-proxy-gate:2375` in `docker-compose.yml` (fix/gate-docker-socket-proxy) — only a `tcp://host[:port]` value is recognized (`src/docker-client.ts`'s `parseDockerConnection`); anything else falls back to `DOCKER_SOCKET_PATH` |
| `GATE_ID`, `KERNEL_URL`, `GATE_INTERNAL_TOKEN_FILE` | set in `docker-compose.yml` | who this gate is and how it reaches the kernel (`packages/gatekeeper-base/src/announce.ts`): the announcement, and the two lists it reads: the change scope before every change, the log scope before every platform service's log. Without them it refuses every change and every such log |
| `GATE_KERNEL_TOKEN_FILE` | `/run/secrets/gate_token` | the shared secret every `/gate/*` route requires as `Authorization: Bearer <token>` (review lane 5, P1-1) — this gate refuses to start without a readable, valid file here |
| `GATE_DATA_DIR` | `./data` | idempotency store JSON file (`@nexttime/gatekeeper-base`'s `resolveGateDataDir`) — mount a persistent volume here in production |
| `GATE_MANIFEST_FILE` | (bundled `manifest.json`) | override the manifest without rebuilding the image |
| `GATE_PORT` | `8083` | |
| `GATE_BIND_ADDR` | `0.0.0.0` | |

## Testing

`src/change-scope.test.ts` covers what may be changed. `src/manifest.test.ts` validates `manifest.json` against `OperationSchema` and the task brief's
classification table above. `src/transport.test.ts` exercises the whole stack through
`GatekeeperBase` with a fake `DockerClient` (`src/test-support/fake-docker-client.ts`) — no real
socket. `src/docker-client.test.ts` unit-tests the log-frame de-multiplexer.
