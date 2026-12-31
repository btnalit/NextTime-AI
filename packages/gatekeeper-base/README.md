# @nexttime/gatekeeper-base

Gatekeeper protocol, four transport kinds (`http`/`mcp`/`cli`/`ssh`), manifest model, credential
resolution, idempotent apply storage. See design doc §5.1.4 and §7.5 for the full model; this
README covers what a concrete接入包 (`gatekeepers/<system>/`, S2.5+) needs to know to use this
package.

## Protocol

An HTTP server (`createGatekeeperServer`, Fastify) exposes seven operations under `/gate/<op>`:

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/gate/describe_operations` | — | Returns the whole manifest. |
| GET | `/gate/health` | — | `{status: 'ok'\|'degraded'\|'down'}`. `degraded` with `unusableOperations: string[]` when the gate's own configuration refuses some of the Operations it lists, whatever their params are (`Transport.unusableOperations`); the kernel shows such a gate as `misconfigured`. |
| POST | `/gate/observe` | `{operation, params, onBehalfOf?, operationDigest}` | Only `mode: 'observe'` Operations. `result.absent` only for a declared "not there" answer (see "Manifest format"). |
| POST | `/gate/simulate` | `{operation, params, onBehalfOf?, operationDigest}` | Dry-run description, never executes. |
| POST | `/gate/apply` | `{operation, params, onBehalfOf?, actionRequestId, operationDigest}` | Only `mode: 'execute'`; idempotent by `actionRequestId`. |
| POST | `/gate/apply_lookup` | `{operation, params, onBehalfOf?, actionRequestId}` | Legacy 287: what this gate holds for that `apply`, read from the idempotency store only — never the transport. See below. |
| POST | `/gate/revert` | `{operation, params, onBehalfOf?, actionRequestId?, operationDigest}` | Only `reversibility: true` Operations whose transport implements `revert`. |

Every response is `{ok: true, result}` or `{ok: false, error: {code, message}}` — the kernel's
`adapters/gatekeeper-client` (`packages/kernel/src/adapters/gatekeeper-client`) parses this shape.

`operationDigest` (legacy K) is the digest of the definition the kernel approved
(`operation-digest.ts`: `sha256:` over the canonical JSON of `name`, `binding`, `params_schema`,
`result_mapping`, `mode`, `reversibility`, plus `blast_radius` for `ssh`). The gate compares it with
the definition it runs and refuses a missing or different one with 409
`operation_definition_mismatch` before the transport or the credential is touched — so what was
approved is what runs. The one exception is an `apply` whose key already holds a stored answer:
that answer is returned, because the call did run. The schema marks the field optional only so a
missing one gets that readable 409 rather than a 400.

`apply_lookup` (legacy 287) is the kernel reaper's question about an `apply` it never got an answer
to (the connection broke or timed out after the request may have been sent). It reads the
idempotency store only — no transport, no credential, no definition check — and answers what the
`apply` would answer now: the stored result (`replayed: true`), the stored failure (502
`transport_error`), 409 `apply_outcome_unknown`, 409 `idempotency_conflict` while the call still
runs, or 404 `apply_not_received` when no call for the key ran here. A gate records a key durably
before it runs anything (D-11), so "no record" means nothing ran; the same lookup closes the key, so
an `apply` for it that only arrives afterwards is refused, never run. It is a route of its own, not
a flag on `/gate/apply`, because `ApplyRequestSchema` ignores unknown fields: a gate built before
the route answers 404 here instead of running the call, and the kernel then records "outcome
unknown" for a person to reconcile rather than asking again.

## Auth

Every `/gate/*` route requires `Authorization: Bearer <token>`, checked in constant time
(`gate-auth.ts`). The token is read from `GATE_KERNEL_TOKEN_FILE` (default
`/run/secrets/gate_token`, `gate-token.ts`'s `DEFAULT_GATE_TOKEN_FILE`) — `createGatekeeperServer`
and `startGatekeeperServer`/`main()` both refuse to start without a readable, valid one. A missing
or wrong token gets 401 `{ok:false,error:{code:'unauthorized',message:'unauthorized'}}`, and the
guard never echoes the presented or expected token anywhere (body or logs). The kernel's
`HttpGatekeeperClient` reads its own copy of the same secret from `NEXTTIME_GATE_TOKEN_FILE` (same
default path) and sends the header automatically — a concrete接入包 (`gatekeepers/<system>/`)
that composes `GatekeeperBase`/`createGatekeeperServer` directly (rather than using this package's
own `main()`) must load its own token via `loadGateKernelToken` and pass it as
`createGatekeeperServer`'s `token` option, same as `gatekeepers/docker`/`gatekeepers/ragflow` do.

**Which token** (R-01, maintainer decision D-01): the platform `gate_token` belongs only to gates
the platform provisioned — the packaged gates on the compose network and gate-host instances, i.e.
the platform gate-instance catalog. A **self-connected** gate (one a workspace owner registers with
`create_connection`, wherever it runs) is never sent the platform token: the kernel presents that
gate's own connection secret instead. The owner gets it once — the console's 直接注册门 / Register a
gate form shows it, or `mint_connection_secret` — writes it into a file, points
`GATE_KERNEL_TOKEN_FILE` at it, (re)starts the gate, and then connects it (passing the same secret
as `create_connection`'s `connectionSecret`). Nothing else changes for the gate: it just holds a
different token. `rotate_connection_secret` issues a new one (the old one stops working at once).

## Manifest format

A manifest is an array of `Operation` (`@nexttime/shared`'s `OperationSchema`):
`{name, binding, params_schema, mode, blast_radius, reversibility, auto_approvable,
await_decision, reads, writes, result_mapping?}`. `binding.kind` matches the gate's own transport
kind:

- `http`: `{kind:'http', method, path, absent_statuses?}` — `{name}` segments in `path` are
  substituted from `params`.
- `mcp`: `{kind:'mcp', tool_name}`.
- `cli`: `{kind:'cli', command_template, absent_exit_codes?}` — `{name}` tokens substituted, one
  argv element each.
- `ssh`: `{kind:'ssh', command_template?, command_pattern?, absent_exit_codes?}` — a fixed template,
  or a regex class the **whole** of a literal `params.command` must match (see "Command policy
  table" below). The gate holds the pattern at both ends as `^(?:…)$` (legacy 195): the line goes to
  the remote shell as is, so a pattern that only had to occur somewhere would let `show x; reboot`
  through `^show\b`. Write the whole line, and let the arguments hold only characters the remote
  shell reads as plain text: `show( [A-Za-z0-9_./:@%+=,-]+)*` (the set `shellQuote` passes through
  unquoted). `.*`, `\S+`, `[^ ]+` or any class that admits `;`, `&`, `|`, `$`, a backtick, `<`, `>`
  or a quote lets a second command ride along — `show x; reboot`, `show $(reboot)`, `show x | sh`.
  The policy table below classifies each part of the line (legacy 148), so it stops the rider only
  where that part classifies above what the Operation declared: an `observe` Operation refuses
  `show x; reboot` unless the table lets `reboot` through as observe, but an `execute` Operation
  that declared `high` runs it unclassified. Avoid nested quantifiers such as `(\w+\s?)+`: held at both ends, a
  command that almost matches makes the match backtrack exponentially. A pattern that does not
  compile on its own is a plain failure (legacy 310); an empty one matches no command.

  A `command_template` fills each `{name}` with its param's value as one word, POSIX
  single-quoted unless it is made only of the set above (`shellQuote`); write placeholders
  unquoted — a template word that quotes or escapes a placeholder itself (`"{a}"`, `\{a}`) is
  refused. A device CLI such as RouterOS does not read single quotes — there `'a; reboot'` is two
  commands and `'x disabled=yes'` two words of one — so the gate refuses, on every Operation
  whatever its mode, a value holding a command boundary (the characters listed under "Command
  policy table"), a quote, a backslash, another control character or whitespace, and names the
  param but not the value (legacy 1006). What is left is one word on any remote: it cannot start
  another command or open a quote. Like `cli`, a word that does not start with `-` in the template
  may not start with `-` once filled in (`ping {host}` with `--help`): put the option's own name
  before the placeholder (`--count={n}`) when an option is meant. One word can still change what
  the command does — on RouterOS `count=100000` in a positional slot is a named argument, and
  `a,b,c` a list — so narrow a positional param with a `pattern` or an `enum` in `params_schema`.
  An Operation whose values need spaces or such characters takes a `command_pattern` binding,
  whose pattern says exactly what it allows.

### Answers that mean "not there" (`absent_statuses` / `absent_exit_codes`)

S11 「门确认不存在」: an `observe` Operation may declare which of the target's own answers mean
"the thing this call names does not exist" — `absent_statuses` (only `404` and `410`) on an `http`
binding, `absent_exit_codes` (1–125, at most 8) on a `cli` or `ssh` one. When the target answers
one of them, `/gate/observe` returns `{ok: true, result: {data: null, observedFacts: [], absent:
{status} | {exitCode}}}` instead of a failed call. That is the only way a gate says absent:

- only on the envelope, never read from the target's body (an `http` body is not read at all for
  such an answer, so a body that claims absence is just data on a 2xx and a failure otherwise);
- only for a declared answer — an undeclared 404, a 403, a 500, exit 0/126/127, a signal, ssh's own
  255, a timeout or a connection failure stay what they were;
- only for `observe` — an `execute` call that gets a declared answer back still failed, and an
  `execute` Operation cannot declare one (the manifest is refused).

**Declare only an answer the target gives when, and only when, the thing does not exist** — under
the credentials this gate uses. An answer it also gives for "you may not see it", "wrong place" or
"something else failed" turns those into a recorded "not there", and a check that relies on it
(a goal's acceptance that something was deleted) into a false proof. Common answers that do not
qualify:

- `ls`, `stat` and `test -e` exit with the same status (1 or 2) for "no such file" and "permission
  denied"; `kubectl get` exits 1 on any error; `sudo -n` exits 1 when it needs a password;
- an API that answers 404 for a resource the caller may not see (to hide that it exists); a 404
  from a wrong base URL or path, or from a reverse proxy in front of the target that does not know
  the host.

For `cli` / `ssh`, use a command that tells the two apart, or a small wrapper that checks and exits
with a dedicated status (say `3`) only when the thing is confirmed absent. On a `command_pattern`
binding the declaration must hold for every command the pattern allows. For `http`, declare 404 /
410 only on a path the gate's credentials can read whenever the resource exists.

The declaration is part of `binding`, so it changes the Operation's digest: it is reviewed when the
Operation is published, and a gate whose definition says otherwise is refused (409
`operation_definition_mismatch`). The kernel accepts `absent` only when the published definition
declares that answer and the result carries no data and no Facts (`gateAbsenceOf`). An `mcp`
binding cannot declare one; the `docker` gate's own transport never reports one.

**A person confirms it when publishing** (S11 「门确认不存在」 B-a). An Operation declaring such
answers is published only with `publish_operation`'s `absentAnswersReviewed: true` — the person
confirming that the gate's credentials can see what it looks up, so the target gives those answers
only when the thing is not there (400 `absent_answers_review_required`, `details.absentAnswers`,
otherwise; the console catalog asks with a checkbox in front of Publish). `publish_operation` is a
human-channel capability, and the published version records who confirmed and when
(`absentAnswersReview` on the result and on `list_operations`). The bulk paths
(`publish_manifest`, `enable_gate_instance`) leave such drafts unpublished and list them as
`absentAnswerDrafts`. A manifest or a proposal never carries a confirmation (the kernel drops it),
so a proposed revision is confirmed again when it is published; a ChangePlan's Operation revision
keeps its live version's definition and so its confirmation, or none.

`importOpenApi(document)` and `importMcpTools(toolsListResponse)` produce a manifest **draft**
from an OpenAPI 3.x document / an MCP `tools/list` response: `GET`/`readOnlyHint` → `observe`,
everything else → `execute`; every imported `execute` Operation is `auto_approvable: false,
await_decision: true` — an owner must review and publish before it takes effect (I17).
An OpenAPI document fetched from a `manifestSource` — by the kernel (`create_connection`) or the
gate host — is read up to 16 MiB (`MAX_OPENAPI_DOCUMENT_BYTES`, `readOpenApiDocument`): a larger one
fails the fetch (502 `manifest_fetch_failed`) or the instance's build, saying so, and is not read
any further. An MCP `tools/list` answer is read up to the same 16 MiB (`MAX_MCP_TOOLS_LIST_BYTES`),
by both and from the MCP target alike; a `tools/call` answer is not bounded here.
`importOpenApi` reads a path item's own `parameters` (an Operation's own one of the same name and
`in` replaces it) and follows every `$ref` into the same document (`#/components/…`), writing it
out in place: the gate's validator has no document to resolve one against. A schema that contains
itself becomes `{}` where it recurs. A reference it cannot follow — another document's, a pointer
that leads nowhere — is not guessed at: the Operation's `params_schema` takes only what it could
read (`{"type":"object","properties":{…}}`, so nothing else passes), never `{}`. What references
copy is bounded: 10,000 units for one Operation and 100,000 for the whole document (following a
reference is one unit, so is each schema value copied out of one, and text one more per 64
characters; what an Operation writes in place does not count), and a schema at most 512 levels
deep. The document's budget is spent in path order, so a large Operation early in the document
leaves less for those after it. An Operation past one of them gets `params_schema:
{"$ref":"#/x-nexttime-inline-limit"}`: ajv cannot compile it and calls are refused (400
`invalid_operation_schema`) — import a smaller document, or write the gate's manifest by hand. A
`$ref`'s sibling that would replace one of the target's own constraints, or change what one of them
means (`properties` beside a target's `additionalProperties: false`, anything beside the target's
own `unevaluatedProperties`, a keyword not listed in `http.ts`), is kept beside it under `allOf`,
never written into it. A sibling that only adds a constraint of its own (`pattern`, `required`, …)
is written in, and so is `unevaluatedProperties` — OpenAPI 3.1's way to close what a `$ref` points
at. An annotation (`description`, `example`, `discriminator`, an `x-` extension) replaces. Note that
`additionalProperties: false` beside a target that has `properties` does not see them, so under
`allOf` that use takes only `{}`, and a request body written that way is not read: write it into the
referenced schema, or write the Operation's `params_schema` by hand. OpenAPI 3.0's `nullable: true`
beside a `$ref` lets that use be null where the target has a `type`, and is left out where it has
none (ajv refuses it there). The gate checks params in the schema's own JSON Schema dialect
(legacy 803): the one its `$schema` names (2020-12, 2019-09 or draft-07, `http` or `https`).
Without a `$schema`, by the keywords it uses: 2020-12 for `prefixItems` or `$dynamicRef` /
`$dynamicAnchor`; else 2019-09 for `unevaluated*`, `dependentRequired`, `dependentSchemas`,
`minContains`/`maxContains` or `$recursiveRef`/`$recursiveAnchor` (the same meaning in both, and
2019-09 keeps draft-07's array-form `items`); else draft-07, as before. A key inside an annotation
such as `discriminator` or `externalDocs` is not a keyword. Checked as draft-07,
`unevaluatedProperties` has no effect, and a schema with `properties` still refuses unexpected
keys by default. `discriminator` stays in the schema but is not checked.
A request body
that combines schemas at its top (`allOf`, `anyOf`, `oneOf`, `not`, also one such a sibling makes)
or is nothing but a reference to itself is not read: the Operation takes only its parameters.
Neither is one that is not a JSON object — the call sends what is left of its params as one JSON
object with `content-type: application/json`, so a body of another media type (`multipart/…`, a
`+json` type such as `application/merge-patch+json`), an array or a string is not offered either;
`application/json; charset=…` counts as JSON. To call such an endpoint with a body, write the
gate's manifest by hand. An object body that names no properties, and `application/json` with no
schema, still take any params, as before.

## Command policy table (`ssh`/`cli`)

`classifyCommand(command, policyTable)` (`src/kinds/ssh.ts`) matches an ordered list of
`{pattern, mode, blastRadius, autoApprovable}` rules against a literal command string; the first
match wins. No match → the unclassified default (`mode: 'execute', blastRadius: 'medium',
autoApprovable: false, unclassified: true`) — I17's "unclassified操作一律 require_approval".

The line is classified as a whole, and so is each part of it between command boundaries — `;`,
`&`, `|`, a backtick, `(`, `)`, `{`, `}`, `[`, `]`, `<`, `>` and a line break (`\r`, `\n`, a
vertical tab, a form feed, U+0085, U+2028, U+2029) — legacy 148. The result is the strictest of
them in every field: `execute` if any part is, the largest blast radius, auto-approvable only if
every part is, unclassified if any part is. No line classifies looser than before.

- A rule that **lets a command through** — `observe`, `low`, or `autoApprovable`, any field looser
  than the unclassified default — lets a part through only when it matches at the part's start,
  as if it began with `^`. So an `uptime` rule no longer classifies `reboot; uptime` as observe,
  nor `reboot #uptime`, `reboot uptime` or `rm -rf /srv/uptime` (the word in a comment, an
  argument or a path). Write such a rule for the whole command, from its first word:
  `^uptime\b`, `^show interface\b`, `^systemctl status\b` — not `status`, which no longer lets
  `systemctl status nginx` through.
- A rule that **holds a command back** (`execute`, `medium` or `high`, not auto-approvable) is
  searched for anywhere in the line and in each part, so `^rm -rf\b` classifies `rm -rf /data` and
  `cd /; rm -rf x` as high, and an unanchored `rm -rf` finds it after other words too. A rule that
  does both (`reboot` → `execute`, `high`, auto-approvable) holds back wherever it is found.
- A rule is not held at both ends like an Operation's `command_pattern`: `^` is the part's start,
  and nothing holds the end unless you write `$` or `\b`.
- A boundary cuts wherever it stands, inside quotes or after a backslash too: the gate does not
  know the remote's quoting rules. A `command_template` param value cannot hold one at all — the
  gate refuses it before the line is built (legacy 1006, under "Manifest format" above), even a
  harmless one such as `uplink (wan)`; narrow the param in `params_schema` (a `pattern` without
  boundary characters) so the caller learns that before the call.
- A piped or chained read (`show log | include error`) needs a rule for each part: on an
  `observe` Operation, `include error` must classify as observe too.

## Credential resolution

Exactly one `CredentialResolver` per gate instance (a gate backs one target system/account):

- `SharedEnvCredentialResolver` — reads `GATE_CREDENTIAL_<NAME>` (`NAME` defaults to `DEFAULT`)
  from the gate's own env. Every caller gets the same credential — for infrastructure/inventory
  systems, never systems that must act as a specific person.
- `ConnectedAccountCredentialResolver` (+ `ConnectedAccountStore`) — one AES-256-GCM-encrypted
  credential per `on_behalf_of` Principal, stored in a JSON file under `GATE_DATA_DIR`. The
  encryption key is read from `GATE_STORE_KEY_FILE` (a file, never an env var value — so it never
  appears in `docker inspect`); the key file's raw bytes are used directly if exactly 32 bytes,
  else SHA-256-hashed to derive one.

`startGatekeeperServer()` picks one by `GATE_CREDENTIAL_MODE`: `shared` (also when unset or empty)
or `connected_account`. Any other value refuses to start rather than run as a shared gate.

The kernel never receives credential material — every `request_action` call carries only
`on_behalf_of`; the gate resolves the actual credential itself.

## Idempotent apply store

`JsonFileIdempotencyStore` (default in `main()`/`startGatekeeperServer`) keeps every `apply` key
in a single JSON file under `GATE_DATA_DIR`, loaded fully into memory and rewritten atomically
(write-to-temp-then-`rename`, writes serialized) on every change. A key is reserved on disk
*before* the transport runs, then ends as a stored result (a repeat `apply` replays it), a stored
failure (a repeat gets the same 502, never a second run), or is released when nothing ran (a
refusal, 403 `operation_refused`; an unresolvable credential, 424). A key still reserved when the
gate process stopped is loaded back as outcome-unknown: every later `apply` for it answers 409
`apply_outcome_unknown` and the call is never re-run automatically — the kernel marks the
ActionRequest `failed: outcome_unknown` for a person to reconcile. The same answer follows an
`ssh`/`cli` command killed by the exec timeout (50 s, below the kernel's 60 s `apply` budget).
**Durability limits**: safe for one gate
process; not safe for multiple gate processes sharing the same data directory (no cross-process
locking); no compaction — an operator wanting bounded growth should prune old entries
out-of-band, within the limit below. `InMemoryIdempotencyStore` is available for tests or a gate
that deliberately opts out of on-disk idempotency.

**"No record" rests on this file being complete** (legacy 287). `apply_lookup` answers 404
`apply_not_received`, and the kernel records "nothing ran", only because every `apply` that ran
left its key here first. A key pruned, or a file deleted, emptied or replaced by an older copy,
turns that answer into a wrong "nothing ran" — and the request may then be made again. So, while
any ActionRequest on this gate is still `executing` (`list_action_requests` with
`status: "executing"` and the gate's id; the console shows one in doubt as 「结果不明，平台向门查询中」):
never prune its key, and never delete, empty, replace or restore `GATE_DATA_DIR`. Prune only keys
of requests the kernel has finished (`executed` / `failed`). If the file was lost or rolled back
anyway, read every request on that gate that was executing at the time as outcome unknown and
check the target by hand.

## Data directory

`GATE_DATA_DIR` (default `./data`) holds the idempotency store and the ConnectedAccount store —
mount it as a persistent volume in a concrete gate's compose service (S2.5).

## Building a concrete gate

The common single-transport case (`http`/`mcp`/`cli`/`ssh`) is entirely env-driven —
`startGatekeeperServer()` / `main()` in `src/index.ts` build the transport, credential resolver,
and manifest from env vars (`GATE_TRANSPORT_KIND`, `GATE_TARGET_BASE_URL` / `GATE_TARGET_ENDPOINT`
/ `GATE_SSH_HOST` etc., `GATE_MANIFEST_FILE`, `GATE_CREDENTIAL_MODE`). A gate that needs anything
more specific (a non-file manifest source, multiple transports, custom credential logic)
constructs `GatekeeperBase` / `createGatekeeperServer` directly instead — see
`src/gatekeeper-base.ts` and any of the `kinds/*.test.ts` files for the shape.

## SSH command policy (`ssh`)

`GATE_SSH_POLICY_FILE` names a JSON array of `{ pattern, mode, blastRadius, autoApprovable }`. Before
anything runs, the rendered command is classified by the first rules that match it, and:

- an `observe` Operation runs only when its command matches an `observe` rule, at a blast radius no
  higher than the Operation declares. **Without the file no command matches, so every read is
  refused** (`command classifies as unclassified`);
- an `execute` Operation may run unmatched, but an unmatched or composed command counts as at least
  `medium`, so one that declares `low` is refused.

A gate that lists Operations its policy can never let run says so: a warning in its log at start,
`unusableOperations` in its health answer and its announcement, and `misconfigured` on the platform.
It reports only what is certain from the policy alone: a command with placeholders counts only when
no rule could allow it, whatever the values are.

The file is checked when the gate starts. A rule with an unknown `mode` or `blastRadius`, a `pattern`
that is empty or not a regular expression, or an `autoApprovable` that is not a boolean stops the
start with the rule's number and field; a file that cannot be read or is not JSON stops it with the
variable's name. What the file holds is never logged.

A value that starts with `[` is read as the JSON itself. Write each `pattern` for the whole command
(`^uptime$`). The deployment the console shows, with a policy that fits its sample manifest, is
`packagedGateDeployment` in `@nexttime/shared`.

## SSH host keys (`ssh`)

The `ssh` transport shells out to the system `ssh` client with `BatchMode=yes`, so an unknown or
changed host key fails closed instead of prompting. Two env vars control the policy:

| Var | Effect |
|---|---|
| `GATE_SSH_KNOWN_HOSTS_FILE` | `-o UserKnownHostsFile=<path>` — the pinned host key(s) for the target. Put it under the gate's data dir. |
| `GATE_SSH_STRICT_HOST_KEY_CHECKING` | `yes` (pinned key required — production), `accept-new` (pin on first contact, refuse changes), or `no` (test fixtures only, e.g. `deploy/accept-s2`). Unset → OpenSSH default, which under BatchMode refuses unknown hosts. |

A failed command surfaces `ssh`'s own stderr in the error message (host-key refusal, permission
denied, unprotected private key file) so the ActionRequest's failure reason is diagnosable.

## TLS to the target (`http`/`mcp`)

A target behind a private or self-signed certificate is trusted explicitly, never by disabling
verification (`src/tls.ts`):

| Var | Effect |
|---|---|
| `GATE_TLS_CA_FILE` | PEM file whose certificates become the trust anchors for this gate's target connections (for a self-signed target: that certificate itself). Unreadable file → the gate refuses to start. |
| `GATE_TLS_SERVERNAME` | Name the certificate is verified against (and sent as SNI) when the target is reached by an address that is not in its SAN list — e.g. a LAN IP for a certificate issued to a DNS name. |

Either may be set alone; neither set → the plain global `fetch` with the system trust store. A
gate started with `NODE_TLS_REJECT_UNAUTHORIZED=0` logs a startup warning pointing at these two
vars — that switch disables verification for every outbound TLS connection of the process and is
not a supported configuration. `buildTlsFetch`/`gateTlsOptionsFromEnv` are exported for gates
that compose `HttpTransport` themselves (e.g. `gatekeepers/ragflow`).
