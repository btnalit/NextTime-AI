# @nexttime/platform-extension

The single shared pi extension (design doc §7.4). `NEXTTIME_MODE` picks the behavior: `entry`
(resident entry agent), `worker` (one-shot Worker container) and `interactive` (a pi client outside
the platform) are all implemented.

## Env vars

| Var | Required | Meaning |
|-----|----------|---------|
| `NEXTTIME_MODE` | yes | `entry`\|`worker`\|`interactive`; anything else throws on activation. |
| `KERNEL_URL` | all modes | Base URL of the kernel, no trailing slash. |
| `CAPABILITY_HANDLE` | interactive | Bearer credential (the member's `issue_handle` JWT); never logged. In an entry / worker container it is only the `source-bound` marker pi's `models.json` resolves, and this extension never reads it (see below). |
| `WORKSPACE_ID` | entry, worker | Informational; the kernel derives the real workspace from the Handle. Not read in `interactive`. |
| `TASK_ID` | worker | The Task this one-shot Worker runs (injected by worker-supervisor). |
| `NEXTTIME_CORRELATION_ID` | no (worker) | Correlation id inherited from the delegating call; the kernel mints one when absent. |
| `NEXTTIME_TURN_ID` | no (entry) | Seeds the turn id before the first `input` event supplies a fresher one. |
| `PI_CODING_AGENT_DIR`, `NEXTTIME_PI_SETTINGS`, `NEXTTIME_PI_MODELS` | no (entry, worker) | Set by the runtime image's `entrypoint.sh`, never by worker-supervisor: pi's config directory and the settings / `models.json` it is rebuilt from. With all three set, `src/pi-agent-dir.ts` puts the directory back on every `session_shutdown`; with `NEXTTIME_PI_MODELS` set, `src/model-address.ts` checks before every model request that it goes to the address that file gives. Either stops the runtime (`src/runtime-stop.ts`) when it cannot (whitelist start, `docs/runbooks/pi-upgrade.md` §2.6). |

## Modes

- **entry**: registers the entry agent's tools from `@nexttime/shared`'s registry
  (`ENTRY_TOOL_CAPABILITY_NAMES` in `modes/entry.ts`: the graph reads, `find_workers` /
  `invoke_worker`, `find_operations` / `find_procedures`, the goal tools and the rest) plus one
  `<gate>.<op>` tool per observe-class Operation, refreshed every turn; writes the live context
  (`get_entry_context`) into the session as messages, in full once and then what changed, and never
  touches what was already sent (`modes/session-context.ts`, legacy 1191); correlates each pi run with a platform Turn
  (`agent_start`/`agent_end`/`agent_settled`) and reports it (`report_turn`) once settled.
  Per-prompt turn id: the caller prefixes the prompt text with
  `<!--nexttime:turn_id=<id>-->\n`, which the `input` event strips (the RPC `prompt` command has
  no metadata field).
- **worker** (`modes/worker.ts`): drives its own single turn inside a one-shot Worker container.
  On `session_start` it fetches the Handle's allowed Operations (`list_allowed_operations`) and
  registers one pi tool per Operation, injects the Task input and related Facts via `context`, and
  posts the result contract to the kernel (`report_task_result`, via the synchronous `report_result`
  tool) before exiting.
- **interactive** (`modes/interactive.ts`): the same tool set as `entry` for a pi / Claude-Code-like
  client outside the platform, holding a Handle minted by the human-channel `issue_handle`. No Turn
  correlation (no `report_turn`) and no `WORKSPACE_ID`. The live context follows entry's
  rules but is kept in the pi process, not in the session file, which is on the person's own
  computer; pi restarted on a session writes it in full once more. A refused Handle does not
  count as a failed read: nothing read with it is sent again (`modes/live-context.ts`).

In every mode a call the model refuses because its earlier reasoning no longer fits the conversation
is made once more without that reasoning (`modes/reasoning-cut.ts`).

## Where conversations are compacted

`models.json` says for each model how long a context it takes and where its conversations are
compacted (`compactAtTokens`, worked out by llm-proxy; legacy 1193). `src/pi-settings.ts` turns that
into pi's per-model compaction settings: `entrypoint.sh` runs it (`dist/write-pi-settings.js`) before
pi starts, `pi-agent-dir.ts` again whenever pi replaces its session. Each compaction is one log line,
`nexttime-<mode> check=compaction result=…`.

pi sends what it compacts to the model as one request, however long. When that would not fit — the
conversation went on with a model of a much shorter context window, or `models.json` says more than
the model takes — `src/compaction-fit.ts` cuts it first and says so in the text (log line
`check=compaction_fit`). What fits is left as it is.

The same file decides what stays as it is after the summary. The image's settings have pi keep the
least there is (`keepRecentTokens: 1`), because pi counts four characters a token, a quarter of what
Chinese takes. `keepRecent` puts back, by the provider's own count, what the model has not answered
yet whenever it fits, and what came before that up to a third of the compaction line.

Of an old tool result pi shows the summary the first 2,000 characters; the same file hands it the
start and the end instead. And one Turn of a conversation is compacted 20 times at most (log line
`check=compaction_fit result=no_more`): a model that keeps reading what the summary left out would
otherwise compact for as long as someone pays. A Worker has no such limit: its Task is one Turn, and
its token budget ends it.

## HTTP convention

`POST /api/cap/<name>` (`capabilityRoute`, `packages/shared/src/http.ts`), JSON body →
`{ok:true,result}`/`{ok:false,error:{code,message}}`. Interactive mode sends
`Authorization: Bearer <CAPABILITY_HANDLE>`. Entry and worker mode send **no credential**: the
container holds no Handle (design doc I19) — worker-supervisor binds it to the container's address
on the `workers` network, the kernel authenticates the request by that address, and it refuses a
request from that network that carries an `Authorization` header of its own.
