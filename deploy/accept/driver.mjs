// deploy/accept/driver.mjs — the one JSON-RPC / HTTP driver behind every acceptance and drill
// script (scripts/accept_s1.sh, accept_s2.sh, accept_s3.sh, drill-add-gatekeeper.sh; W6, STATUS
// leftover 7 / retrospective-2026-09-09.md §5.2). Before W6 each script embedded its own
// near-identical copy as a heredoc; a fix (the stdout flush below, a changed capability
// parameter) had to be applied four times and was untestable. Now the scripts only orchestrate:
// scripts/lib/accept-common.sh's `run_driver` bind-mounts this file read-only into a throwaway
// kernel-image container on the control network and runs `node /tmp/driver.mjs <subcommand>
// ...`. The host has no node/corepack (docs/runbooks/accept-s1.md §1), which is why the driver
// runs inside the kernel image; it talks to the kernel directly (http://kernel:8080, ws://
// kernel:8080/ws) rather than through caddy's self-signed TLS.
//
// Deliberately a plain .mjs that is mounted, not a TS CLI baked into the kernel image: every
// harness edit would otherwise need a kernel image rebuild on the host, and the `eval`-based
// extraction below has no place under the kernel's lint/depcruise rules. It is exercised by
// packages/kernel/src/interfaces/accept-driver.test.ts against an in-process fake kernel.
//
// Output contract (unchanged from the four originals): every subcommand prints `KEY=value` lines
// on stdout — never JSON, the calling POSIX shell has no JSON parser — and exits 0. Any thrown
// error prints `ERROR=<message>` and exits 1. Keys are documented per subcommand below; the shell
// side reads them with `parse_kv` (last matching line wins, so noise on stderr is harmless).
//
// Subcommands:
//   cap <token> <capabilityName> <paramsJson> [extractExpr]
//     POST /api/cap/<capabilityName> with `Authorization: Bearer <token>` (omitted when token is
//     empty). Prints HTTP_STATUS= then BODY=<raw json, one line>, then the optional extraction.
//   send-and-wait <token> <chatId|""> <text> <timeoutMs> [strict | auto-approve=<ids>] [attach=<ids>]
//     Chat WS (design doc §9.4): authenticate -> new_chat if chatId is empty -> subscribe_chat ->
//     send_chat_message(text) -> wait for that Turn's end (a chat.metadata turnStatus that is an
//     end: a Turn that waits for another Chat's pushes `queued`, then `running`, legacy 1180) or
//     timeoutMs -> get_chat_history. Prints CHAT_ID/TURN_ID/TURN_STATUS/ECHO_SEEN/HISTORY_COUNT,
//     TURN_QUEUED (1 when the Turn waited for another Chat's before it began) plus (W7) the
//     Turn's tool-call outcomes counted from the ephemeral chat.stream deltas: TOOL_CALLS
//     (toolCallStarted), TOOL_ENDED (toolCallEnded), TOOL_ERRORS (toolCallEnded with
//     isError:true), TOOL_ERRORS_KNOWN (toolCallEnded that carried an isError at all — 0 on a
//     runtime that predates the field), TOOL_NAMES and TOOL_ERROR_NAMES (comma-joined). Legacy 160:
//     once the Turn has ended, also what the kernel stored of those calls (`get_turn_tool_calls`,
//     the `role: 'tool'` records a reload shows): TOOL_RECORDS (how many; empty when not read —
//     the Turn did not end, or the read was refused, TOOL_RECORDS_ERROR= then says why) and
//     TOOL_RECORD_MISMATCH (empty when every call seen live has one record with its name and an
//     outcome that matches how it ended live — `failed` for isError:true, `done` for any other end,
//     `not_finished` for no end — and no record is of a call not seen live; otherwise the first
//     few disagreements, `;`-joined). A call with no record is read again, up to three times a
//     second apart, before it is reported. On timeout
//     the default is to report TURN_STATUS= (empty) and exit 0 — accept_s2's entry-mode-gap
//     scenarios deliberately never settle and the caller needs to observe that; pass `strict` as
//     the fifth argument (accept_s1.sh) to make a timeout an ERROR= + exit 1 instead. Pass
//     `auto-approve=<gatekeeperId>[,<gatekeeperId>...]` instead (W7 real-model mode) to approve,
//     as the caller, every ActionRequest that lands on one of those Gatekeepers while the Turn is
//     in flight — driven by the caller's own `action.pending` push, with a `list_pending` sweep
//     every 3s as the fallback — and print APPROVED=<csv of ActionRequest ids>. A real entry
//     agent may call invoke_worker with wait:true, in which case the Turn itself blocks on the
//     approval the shell could not give while it is blocked on this command. `attach=<attachmentId>
//     [,<attachmentId>...]` (C-005 AT3) sends the message carrying those files (`attachmentIds`),
//     each one the caller uploaded into this Chat (`upload`) and that is ready.
//   new-chat <token>
//     (C-005 AT3) authenticate -> new_chat (an ordinary Chat). Prints CHAT_ID=. A file goes into a
//     Chat before the message that carries it is sent (`upload`, then `send-and-wait ... attach=`).
//   upload <token> <chatId> <filename> <content>
//     (C-005 AT3) POST /api/attachments?chatId=&filename= with the file's raw bytes, as the
//     console's attach button sends them. <content> says what the bytes are. A picture made here,
//     `png:<width>x<height>:<rrggbb>`: a PNG that size, all that one colour, whose only chunks are
//     IHDR, IDAT and IEND (so what a model is given of it is these very bytes: the kernel keeps
//     only the parts that draw a picture, design 4.16). Or a PDF, `pdf:<page>|<page>…` (AT4e), of
//     those pages: a line of text each, `(long)<text>` for that line halfway down a page of routine
//     ones, `(scan)` for a page with no text layer. Prints HTTP_STATUS=, SIZE_BYTES= (what was
//     sent), ATTACHMENT_ID= (empty unless 200), ERROR_CODE=
//     and ERROR_REASON= (a refusal's code and its details.reason; empty otherwise).
//   wait-task <token> <taskId> <timeoutMs>
//     (W7) Poll list_tasks until the Task reaches a terminal status (completed / failed /
//     cancelled) or timeoutMs. Prints TASK_STATUS= (empty on timeout, exit 0) and WORKER_RUN_ID=.
//   send-only <token> <chatId> <text>
//     authenticate -> send_chat_message, print CHAT_ID/TURN_ID without waiting (accept_s1's
//     egress step overlaps a container-internal curl with the running Turn).
//   isolation-check <token> <otherChatId>
//     authenticate as a second principal -> get_chat_history on someone else's chat (expect a
//     JSON-RPC error; -32004 = NOT_FOUND) -> list_chats. Prints HISTORY_ERROR_CODE and
//     LIST_CONTAINS_OTHER (1/0).
//   get-history <token> <chatId> [extractExpr]
//     authenticate -> get_chat_history. Prints RESULT=<json array of messages> plus extraction.
//   explorer <apiKey> <path>
//     GET <path> with `x-api-key` (the Explorer API key). Prints HTTP_STATUS= and BODY=.
//   mcp <token> <method> <paramsJson> [extractExpr]
//     One MCP JSON-RPC request to POST /mcp. Prints HTTP_STATUS=, BODY= and the extraction.
//   login <login> <password>
//     (S11 AA4d) POST /api/auth/login as a person signs in to the console. Prints HTTP_STATUS= and
//     SESSION=<the console session cookie, `name=value`> (empty unless 200) — a credential, held by
//     the caller like an API key: pass it back inside a console credential (below), print it only
//     redacted, end it with `logout`.
//   logout <consoleCredential>
//     POST /api/auth/logout with that session (its user_sessions row is revoked). Prints HTTP_STATUS=.
//   gate-health <gateUrl> [tokenFile]
//     GET <gateUrl>/gate/health with the kernel container's own /run/secrets/gate_token as
//     Bearer (every gate route needs it since the gate-protocol hardening). Prints OK=true|false.
//     `tokenFile` (R-01): read the Bearer from that file instead — a self-connected gate holds its
//     own connection secret, never the platform gate token (scripts/accept_s2.sh mounts it).
//   gate-host-credential <token> <gateId> <credentialJson>
//     (S11 AA5c) What the console's 集成 page does when a platform administrator enters a gate-host
//     instance's shared credential (packages/web/src/lib/gate-host.ts): `issue_gate_host_token
//     {gateId}` as <token>, then POST `{onBehalfOf, credential}` to the gate host with that 5-minute
//     token — straight to GATE_HOST_HTTP (default http://gate-host:8083, the control network) plus
//     the path the kernel returns without its caddy prefix `/gate-host`. The kernel never sees the
//     credential. Prints TOKEN_STATUS= (the kernel's HTTP status), CREDENTIAL_MODE=, POST_STATUS=
//     (the gate host's, empty when no token came back) and POST_ERROR= (its error code, if any) —
//     never the token or the credential.
//   transcript-stats <path>
//     (W7) Tool-call outcomes of one Worker run, read from its pi session JSONL (mounted
//     read-only by the caller; no kernel call). Prints ASSISTANT_MESSAGES=, MODEL= and the same
//     TOOL_* fields as send-and-wait. See cmdTranscriptStats for the pinned pi entry shape.
//   session-cuts <path>
//     (legacy 1191) What an entry agent's session JSONL (mounted the same way) says about a model
//     that checks the history it is sent: SIGNED_THINKING=, REFUSED=, CUTS=, CUT_REASONS=,
//     ANSWERED_AFTER_CUT=. And (legacy 1193) of its compactions: COMPACTIONS=,
//     ANSWERED_AFTER_COMPACTION=. Counts only, no text. See cmdSessionCuts.
//   provider-line <token> <providerId> <tokens|null|file|show>
//     (legacy 1193) A platform administrator's console credential sets where conversations with a
//     provider's models are compacted, the rest of its row sent back as read; `file` instead takes
//     the stored row away from a provider llm-providers.yaml has, and is refused for one it does not
//     have, which that would delete; `show` changes nothing. Prints HTTP_STATUS=, LINE= (what it
//     is now), LINE_WAS=. The short-lived llm-admin token stays in this process.
//
// Console credential (S11 AA4d): wherever a subcommand takes a <token>, it may instead be
// `console:<workspaceId>:<session>` — a console session from `login` (`<session>` is the cookie
// pair it printed) acting in <workspaceId>, or in no workspace with `-` (a platform capability).
// HTTP calls then carry the session cookie, the workspace selector (header and cookie) and the
// CSRF header the console sends; `/ws` gets the cookie on the upgrade and authenticates with
// `{workspaceId}`, as the console does. A person's membership is never issued an API key, so this
// is how the driver acts as a platform administrator (the admin agent's Chats are a person's).
// In send-and-wait, a <chatId> of `new:admin_agent` starts the Turn in a new admin agent Chat.
//
// Secrets (R-34): any argument may be given as `env:<NAME>` (upper-case name), meaning "the value
// of <NAME> in my environment". accept-common.sh's run_driver passes tokens and capability params
// that way, never as literal arguments — see resolveArg below.
//
// Extraction: when `extractExpr` is given it is evaluated as a JS expression with `d` bound to the
// parsed response (or the messages array for get-history) and printed as EXTRACTED=<value>
// (strings verbatim, everything else JSON-stringified; undefined/null or any failure prints an
// empty EXTRACTED= line, plus EXTRACT_ERROR= on failure, never a thrown error). The expression is
// authored by the calling script, never untrusted input.
//
// Endpoints come from the environment so the test can point the driver at a local fake kernel:
// KERNEL_HTTP (default http://kernel:8080) and WS_URL (default ws://kernel:8080/ws).
// GATE_TOKEN_FILE (default /run/secrets/gate_token) is read only by gate-health.
// RECORD_READ_INTERVAL_MS (default 1000) is send-and-wait's wait between reads of a Turn's records.

import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const KERNEL_HTTP = process.env.KERNEL_HTTP || 'http://kernel:8080';
const LLM_PROXY_HTTP = process.env.LLM_PROXY_HTTP || 'http://llm-proxy:8082';
const WS_URL = process.env.WS_URL || 'ws://kernel:8080/ws';
const GATE_TOKEN_FILE = process.env.GATE_TOKEN_FILE || '/run/secrets/gate_token';
const GATE_HOST_HTTP = process.env.GATE_HOST_HTTP || 'http://gate-host:8083';
const RPC_TIMEOUT_MS = Number(process.env.RPC_TIMEOUT_MS || 30000);
/** send-and-wait's wait between reads of a Turn's tool-call records (legacy 160). */
const RECORD_READ_INTERVAL_MS = Number(process.env.RECORD_READ_INTERVAL_MS || 1000);

function connect(url, headers) {
  return new Promise((resolve, reject) => {
    // Node's WebSocket (undici) takes upgrade headers; only a console credential sends any.
    const ws = headers ? new WebSocket(url, { headers }) : new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', () => reject(new Error(`ws connect failed: ${url}`)));
  });
}

function idCounter() {
  let n = 0;
  return () => {
    n += 1;
    return n;
  };
}

const CONSOLE_CREDENTIAL = 'console:';
const CSRF_HEADER_VALUE = 'nexttime';
const WORKSPACE_COOKIE = 'nexttime_workspace';

/** `console:<workspaceId|->:<session>` → `{workspaceId, cookie}`; `undefined` for any other token
 *  (an API key or a Handle). See the header comment. */
function consoleCredential(token) {
  if (typeof token !== 'string' || !token.startsWith(CONSOLE_CREDENTIAL)) return undefined;
  const rest = token.slice(CONSOLE_CREDENTIAL.length);
  const sep = rest.indexOf(':');
  if (sep < 0 || sep === rest.length - 1) {
    throw new Error('console credential: expected console:<workspaceId|->:<session cookie>');
  }
  const workspaceId = rest.slice(0, sep);
  return {
    workspaceId: workspaceId === '-' ? undefined : workspaceId,
    cookie: rest.slice(sep + 1),
  };
}

/** The headers one HTTP capability call authenticates with: `Authorization: Bearer` for a key or
 *  a Handle; the session cookie, workspace selector and CSRF header for a console credential. */
function authHeaders(token) {
  const consoleAuth = consoleCredential(token);
  if (!consoleAuth) return token ? { authorization: `Bearer ${token}` } : {};
  const { workspaceId, cookie } = consoleAuth;
  return {
    cookie: workspaceId ? `${cookie}; ${WORKSPACE_COOKIE}=${workspaceId}` : cookie,
    'x-requested-with': CSRF_HEADER_VALUE,
    ...(workspaceId ? { 'x-workspace-id': workspaceId } : {}),
  };
}

/** Opens `/ws` and authenticates it as `token` (§9.4 first-frame `authenticate`): `{token}` for an
 *  API key; for a console credential the cookie rides on the upgrade and the frame names the
 *  workspace. */
async function openChatSocket(token) {
  const consoleAuth = consoleCredential(token);
  const ws = await connect(WS_URL, consoleAuth ? { cookie: consoleAuth.cookie } : undefined);
  const nextId = idCounter();
  await call(
    ws,
    nextId(),
    'authenticate',
    consoleAuth ? { workspaceId: consoleAuth.workspaceId } : { token },
  );
  return { ws, nextId };
}

/** One JSON-RPC request/response pair over an already-open socket (§9.4). Ignores push
 *  notifications (frames with no `id`) and replies for any other in-flight id — several `call()`s
 *  and one `onPush()` listener can coexist on the same socket. */
function call(ws, id, method, params) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMessage);
      reject(new Error(`rpc timeout: ${method}`));
    }, RPC_TIMEOUT_MS);
    function onMessage(ev) {
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      if (msg.error) {
        reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      } else {
        resolve(msg.result);
      }
    }
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }));
  });
}

/** Registers a listener for every push notification (a frame with no `id` — §9.4
 *  chat.message/chat.stream/chat.metadata) for the socket's lifetime. */
function onPush(ws, handler) {
  ws.addEventListener('message', (ev) => {
    const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.id !== undefined) return; // request/response frame, not a push
    if (typeof msg.method === 'string') handler(msg);
  });
}

function print(fields) {
  for (const [k, v] of Object.entries(fields)) console.log(`${k}=${v}`);
}

function printExtraction(parsed, expr) {
  if (!expr) return;
  try {
    const d = parsed;
    // expr is authored by the calling script, never untrusted input; see the header comment.
    // eslint-disable-next-line no-eval
    const v = eval(expr);
    if (v === undefined || v === null) {
      console.log('EXTRACTED=');
    } else {
      console.log(`EXTRACTED=${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
  } catch (err) {
    console.log('EXTRACTED=');
    console.log(`EXTRACT_ERROR=${err?.message || String(err)}`);
  }
}

function parseJsonOrUndefined(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function cmdCap(args) {
  const [token, capabilityName, paramsJson, extractExpr] = args;
  const res = await fetch(`${KERNEL_HTTP}/api/cap/${capabilityName}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders(token) },
    body: paramsJson && paramsJson.length > 0 ? paramsJson : '{}',
  });
  const text = await res.text();
  console.log(`HTTP_STATUS=${res.status}`);
  console.log(`BODY=${text}`);
  printExtraction(parseJsonOrUndefined(text), extractExpr);
}

/** The statuses a Turn ends in; `queued` and `running` are on the way there (legacy 1180). */
const TURN_END_STATUSES = new Set(['completed', 'failed', 'interrupted']);

/** send-and-wait's <chatId> that starts a new admin agent Chat (S11 AA4d). */
const NEW_ADMIN_AGENT_CHAT = 'new:admin_agent';

async function cmdSendAndWait(args) {
  const [token, chatIdArg, text, timeoutMsArg, ...options] = args;
  const timeoutMs = Number(timeoutMsArg || 120000);
  const strict = options.includes('strict');
  const autoApproveGates = new Set(optionList(options, 'auto-approve'));
  const attachmentIds = optionList(options, 'attach');
  const approved = [];
  const approving = new Set();
  const approveIfMatching = async (actionRequestId, gatekeeperId) => {
    if (!autoApproveGates.has(gatekeeperId)) return;
    if (approving.has(actionRequestId)) return;
    approving.add(actionRequestId);
    const res = await capCall(token, 'approve', { actionRequestId });
    if (res.status === 200) approved.push(actionRequestId);
  };
  const sweepPending = async () => {
    const res = await capCall(token, 'list_pending', {});
    const items = res.body?.result?.items;
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (item && typeof item.id === 'string') await approveIfMatching(item.id, item.gatekeeperId);
    }
  };
  const { ws, nextId } = await openChatSocket(token);

  let chatId = chatIdArg;
  if (!chatId || chatId === NEW_ADMIN_AGENT_CHAT) {
    const chat = await call(
      ws,
      nextId(),
      'new_chat',
      chatId === NEW_ADMIN_AGENT_CHAT ? { agentKind: 'admin_agent' } : {},
    );
    chatId = chat.id;
  }

  await call(ws, nextId(), 'subscribe_chat', { chatId, startAfter: '0' });

  let turnId;
  let turnStatus;
  let queued = false;
  let echoSeen = false;
  // W7: tool-call outcome counters from the ephemeral `chat.stream` deltas — every
  // `toolCallStarted` is one call, every `toolCallEnded` with `isError: true` is one error
  // (the agent runtime's own verdict, forwarded from pi's `tool_execution_end`; absent on an
  // older runtime, in which case TOOL_ERRORS stays at 0 and TOOL_ERRORS_KNOWN reports 0).
  const toolStats = newToolStats();
  // A push can be read before the reply that names the Turn has been taken in (both in one read of
  // the socket): kept until then.
  const early = [];
  let takeMetadata;
  const settled = new Promise((resolve) => {
    takeMetadata = (md) => {
      if (md.turnId !== turnId) return;
      if (md.turnStatus === 'queued') queued = true;
      if (TURN_END_STATUSES.has(md.turnStatus)) {
        turnStatus = md.turnStatus;
        resolve();
      }
    };
    onPush(ws, (msg) => {
      if (msg.method === 'chat.metadata' && msg.params?.chatId === chatId) {
        const md = msg.params.metadata ?? {};
        if (turnId === undefined) early.push(md);
        else takeMetadata(md);
      }
      if (msg.method === 'chat.message' && msg.params?.chatId === chatId) {
        const m = msg.params.message ?? {};
        if (m.role === 'assistant' && typeof m.text === 'string' && m.text.includes('echo:')) {
          echoSeen = true;
        }
      }
      if (msg.method === 'chat.stream' && msg.params?.chatId === chatId) {
        recordStreamPayload(toolStats, msg.params.payload ?? {});
      }
      if (msg.method === 'action.pending' && autoApproveGates.size > 0) {
        const p = msg.params ?? {};
        if (typeof p.actionRequestId === 'string') {
          approveIfMatching(p.actionRequestId, p.gatekeeperId).catch(() => {});
        }
      }
    });
  });

  const sendResult = await call(ws, nextId(), 'send_chat_message', {
    chatId,
    text,
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
  });
  turnId = sendResult.turnId;
  if (sendResult.turnStatus === 'queued') queued = true;
  for (const md of early) takeMetadata(md);

  let timer;
  let sweeper;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('turn did not settle before timeout')), timeoutMs);
  });
  if (autoApproveGates.size > 0) {
    sweeper = setInterval(() => {
      sweepPending().catch(() => {});
    }, 3000);
  }
  try {
    await Promise.race([settled, timedOut]);
  } catch (err) {
    // Non-strict (accept_s2/accept_s3): a timeout is reported as TURN_STATUS= (empty), not as an
    // ERROR= — see the header. Strict (accept_s1): it is a failure of the step itself.
    if (strict) {
      ws.close();
      throw err;
    }
  } finally {
    clearTimeout(timer);
    if (sweeper) clearInterval(sweeper);
  }
  // One last sweep: an ActionRequest raised in the final moments of the Turn (or right after it
  // settled, by a Worker the Turn spawned with wait:false) is still the caller's to approve.
  if (autoApproveGates.size > 0) await sweepPending().catch(() => {});

  const history = await call(ws, nextId(), 'get_chat_history', { chatId });
  // Legacy 160: only once the Turn has ended — the kernel stores a call's record as the call ends,
  // and one still open as `not_finished` before it writes the Turn's end.
  const records = turnStatus
    ? await readToolCallRecords(token, turnId, toolStats)
    : { count: '', error: '', mismatch: '' };

  print({
    CHAT_ID: chatId,
    TURN_ID: turnId,
    TURN_STATUS: turnStatus ?? '',
    TURN_QUEUED: queued ? 1 : 0,
    ECHO_SEEN: echoSeen ? 1 : 0,
    HISTORY_COUNT: history.items.length,
    ...toolStatsFields(toolStats),
    TOOL_RECORDS: records.count,
    TOOL_RECORDS_ERROR: records.error,
    TOOL_RECORD_MISMATCH: records.mismatch,
    ...(autoApproveGates.size > 0 ? { APPROVED: approved.join(',') } : {}),
  });
  ws.close();
}

/** The comma-separated values of option `<name>=a,b` among send-and-wait's trailing arguments;
 *  `[]` when it is not given. */
function optionList(options, name) {
  const option = options.find((o) => typeof o === 'string' && o.startsWith(`${name}=`));
  return option === undefined
    ? []
    : option
        .slice(name.length + 1)
        .split(',')
        .filter((value) => value.length > 0);
}

async function cmdNewChat(args) {
  const [token] = args;
  const { ws, nextId } = await openChatSocket(token);
  const chat = await call(ws, nextId(), 'new_chat', {});
  print({ CHAT_ID: chat.id });
  ws.close();
}

/** CRC-32 (ISO-HDLC, the one PNG uses) of `bytes`. */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_SIDE = 4096;

const MAX_PDF_PAGES = 10;
const MAX_PDF_PAGE_TEXT = 200;

/** Lines a `(long)` page holds, its own text among them: eight such pages pass what one read of an
 *  attachment returns, and three what goes into a prompt whole. */
const PDF_LONG_PAGE_LINES = 40;

/** What a page of `pdf:` draws: its text, in lines of at most 80 characters (pdf.js drops
 *  what is drawn past the page's edge); for `(long)<text>` the text halfway down a page of
 *  routine lines; for `(scan)` a grey box and no text, as a scanned page has none. */
function pdfPageContent(page) {
  if (page === '(scan)') return '0.8 g\n72 400 468 320 re\nf';
  const long = page.startsWith('(long)');
  const lines = long
    ? Array.from({ length: PDF_LONG_PAGE_LINES }, (_, i) =>
        i === PDF_LONG_PAGE_LINES / 2
          ? page.slice('(long)'.length)
          : `Routine check ${i + 1} of this page: done on time, nothing of note, no follow-up.`,
      )
    : (page.match(/.{1,80}(?: |$)|.{80}/g) ?? [page]).map((line) => line.trimEnd());
  const shown = lines.map((line) => `(${line.replace(/[\\()]/g, (c) => `\\${c}`)}) Tj`);
  return `BT\n/F1 ${long ? 10 : 12} Tf\n72 720 Td\n${shown.join('\n0 -16 Td\n')}\nET`;
}

/** Each page's text in Helvetica (WinAnsi), objects listed in an xref table —
 *  the smallest PDF the attachment parser reads as text (its test writer,
 *  packages/attachment-parser/src/testing/pdf.ts, minus the CJK font and encryption). */
function pdfBytes(pages) {
  const objects = [];
  const add = (dict, stream) => objects.push({ dict, stream }) && objects.length;
  const catalog = add('');
  const tree = add('');
  const font = add(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  );
  const kids = pages.map((line) => {
    const content = add('', Buffer.from(pdfPageContent(line), 'latin1'));
    return add(
      `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`,
    );
  });
  objects[catalog - 1] = { dict: `<< /Type /Catalog /Pages ${tree} 0 R >>` };
  objects[tree - 1] = {
    dict: `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`,
  };
  const parts = [Buffer.from('%PDF-1.7\n', 'latin1')];
  let length = parts[0].length;
  const offsets = objects.map((object, index) => {
    const at = length;
    const part =
      object.stream === undefined
        ? Buffer.from(`${index + 1} 0 obj\n${object.dict}\nendobj\n`, 'latin1')
        : Buffer.concat([
            Buffer.from(`${index + 1} 0 obj\n<< /Length ${object.stream.length} >>\nstream\n`),
            object.stream,
            Buffer.from('\nendstream\nendobj\n', 'latin1'),
          ]);
    parts.push(part);
    length += part.length;
    return at;
  });
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) tail += `${String(offset).padStart(10, '0')} 00000 n \n`;
  tail += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  parts.push(Buffer.from(tail, 'latin1'));
  return Buffer.concat(parts);
}

/** `png:<width>x<height>:<rrggbb>` → that PNG (8-bit RGB, no interlace); `pdf:<page>|<page>…` →
 *  a PDF of those pages, one line of printable ASCII (no `|`) each, or as `pdfPageContent` reads
 *  `(long)<text>` and `(scan)`; throws on anything else. */
function uploadBytes(content) {
  if ((content ?? '').startsWith('pdf:')) {
    const pages = content.slice('pdf:'.length).split('|');
    if (
      pages.length > MAX_PDF_PAGES ||
      pages.some((page) => !/^[\x20-\x7e]+$/.test(page) || page.length > MAX_PDF_PAGE_TEXT)
    ) {
      throw new Error(
        `upload: pdf: takes 1 to ${MAX_PDF_PAGES} pages split by |, each 1 to ${MAX_PDF_PAGE_TEXT} printable ASCII characters`,
      );
    }
    return pdfBytes(pages);
  }
  const png = /^png:(\d{1,4})x(\d{1,4}):([0-9a-f]{6})$/i.exec(content ?? '');
  if (!png) {
    throw new Error(
      'upload: <content> must be png:<width>x<height>:<rrggbb> or pdf:<page>|<page>…',
    );
  }
  const width = Number(png[1]);
  const height = Number(png[2]);
  if (width < 1 || height < 1 || width > MAX_PNG_SIDE || height > MAX_PNG_SIDE) {
    throw new Error(`upload: a picture's sides are 1 to ${MAX_PNG_SIDE} pixels`);
  }
  const rgb = Buffer.from(png[3], 'hex');
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  // Each row: filter type 0, then width × the colour.
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: width }, () => rgb)]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function cmdUpload(args) {
  const [token, chatId, filename, content] = args;
  if (!chatId || !filename) throw new Error('upload: needs <token> <chatId> <filename> <content>');
  const bytes = uploadBytes(content);
  const query = new URLSearchParams({ chatId, filename });
  const res = await fetch(`${KERNEL_HTTP}/api/attachments?${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', ...authHeaders(token) },
    body: bytes,
  });
  const body = parseJsonOrUndefined(await res.text());
  const id = res.status === 200 ? body?.result?.attachment?.id : undefined;
  const reason = body?.error?.details?.reason;
  print({
    HTTP_STATUS: res.status,
    SIZE_BYTES: bytes.length,
    ATTACHMENT_ID: typeof id === 'string' ? id : '',
    ERROR_CODE: typeof body?.error?.code === 'string' ? body.error.code : '',
    ERROR_REASON: typeof reason === 'string' ? reason : '',
  });
}

/** One capability call over HTTP (the same envelope `cap` prints) — used internally by the
 *  auto-approve and wait-task paths. Resolves `{status, body}`; `body` is undefined on a
 *  non-JSON response, never throws on HTTP status. */
async function capCall(token, capabilityName, params) {
  const res = await fetch(`${KERNEL_HTTP}/api/cap/${capabilityName}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(params ?? {}),
  });
  return { status: res.status, body: parseJsonOrUndefined(await res.text()) };
}

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled']);

async function cmdWaitTask(args) {
  const [token, taskId, timeoutMsArg] = args;
  if (!taskId) throw new Error('wait-task: missing <taskId>');
  const timeoutMs = Number(timeoutMsArg || 180000);
  const deadline = Date.now() + timeoutMs;
  let status = '';
  let workerRunId = '';
  for (;;) {
    const res = await capCall(token, 'list_tasks', {});
    const items = res.body?.result?.items;
    const task = Array.isArray(items) ? items.find((t) => t && t.id === taskId) : undefined;
    if (task) {
      status = typeof task.status === 'string' ? task.status : '';
      const runs = Array.isArray(task.workerRuns) ? task.workerRuns : [];
      const lastRun = runs[runs.length - 1];
      workerRunId = lastRun && typeof lastRun.id === 'string' ? lastRun.id : workerRunId;
      if (TERMINAL_TASK_STATUSES.has(status)) break;
    }
    if (Date.now() >= deadline) {
      if (!TERMINAL_TASK_STATUSES.has(status)) status = '';
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  print({ TASK_STATUS: status, WORKER_RUN_ID: workerRunId });
}

// ---- W7: tool-call outcome counting -----------------------------------------------------------

function newToolStats() {
  return {
    calls: 0,
    ended: 0,
    errors: 0,
    errorsKnown: 0,
    names: [],
    errorNames: [],
    byId: new Map(),
    /** Legacy 160: every call id seen live, in order, with how it ended live (`isError` as sent,
     *  `ended` false while no end was seen). */
    live: new Map(),
  };
}

function liveCall(stats, toolCallId) {
  let entry = stats.live.get(toolCallId);
  if (entry === undefined) {
    entry = { name: undefined, ended: false, isError: undefined };
    stats.live.set(toolCallId, entry);
  }
  return entry;
}

/** One `chat.stream` payload (`toolCallStarted` / `toolCallEnded`); anything else is ignored. */
function recordStreamPayload(stats, payload) {
  if (payload.streamKind === 'toolCallStarted') {
    stats.calls += 1;
    const name = typeof payload.name === 'string' ? payload.name : '?';
    stats.names.push(name);
    if (typeof payload.toolCallId === 'string') {
      stats.byId.set(payload.toolCallId, name);
      liveCall(stats, payload.toolCallId).name =
        typeof payload.name === 'string' ? payload.name : undefined;
    }
    return;
  }
  if (payload.streamKind === 'toolCallEnded') {
    stats.ended += 1;
    if (typeof payload.toolCallId === 'string') {
      const entry = liveCall(stats, payload.toolCallId);
      entry.ended = true;
      entry.isError = typeof payload.isError === 'boolean' ? payload.isError : undefined;
    }
    if (typeof payload.isError === 'boolean') {
      stats.errorsKnown += 1;
      if (payload.isError) {
        stats.errors += 1;
        stats.errorNames.push(stats.byId.get(payload.toolCallId) ?? '?');
      }
    }
  }
}

/** The KEY=value fields both `send-and-wait` and `transcript-stats` print (same names, so a shell
 *  caller parses either with the same parse_kv calls). */
function toolStatsFields(stats) {
  return {
    TOOL_CALLS: stats.calls,
    TOOL_ENDED: stats.ended,
    TOOL_ERRORS: stats.errors,
    TOOL_ERRORS_KNOWN: stats.errorsKnown,
    TOOL_NAMES: stats.names.join(','),
    TOOL_ERROR_NAMES: stats.errorNames.join(','),
  };
}

// ---- Legacy 160: the Turn's stored tool-call records against what went out live ----------------

/** How many disagreements TOOL_RECORD_MISMATCH lists before `(+N more)`. */
const MISMATCHES_SHOWN = 5;
/** Reads of the records while a call seen live has none (a second apart). */
const RECORD_READ_ATTEMPTS = 3;

/** The outcome the kernel stores for a call that ended live this way (application/chat/
 *  event-sink.ts: `failed` only for `isError: true`; a call still open at the Turn's end is
 *  `not_finished`). */
function expectedOutcome(call) {
  if (!call.ended) return 'not_finished';
  return call.isError === true ? 'failed' : 'done';
}

/**
 * The disagreements between the calls seen live (`stats.live`) and the Turn's stored records
 * (`get_turn_tool_calls` items): a call with no record (not counted when the list was cut at its
 * limit, `truncated`), a record whose name or outcome differs, a record of a call never seen live.
 * `missing` is how many calls had no record.
 */
function compareToolCallRecords(stats, items, truncated) {
  const stored = new Map();
  for (const item of items) {
    const content = item?.content;
    if (item?.role !== 'tool' || content?.kind !== 'tool_call') continue;
    if (typeof content.toolCallId === 'string') stored.set(content.toolCallId, content);
  }
  const problems = [];
  let missing = 0;
  for (const [toolCallId, call] of stats.live) {
    const record = stored.get(toolCallId);
    if (record === undefined) {
      if (!truncated) {
        missing += 1;
        problems.push(`${toolCallId}: no record`);
      }
      continue;
    }
    if (call.name !== undefined && record.name !== call.name) {
      problems.push(`${toolCallId}: name ${call.name} live, ${record.name ?? 'none'} stored`);
    }
    const outcome = expectedOutcome(call);
    if (record.outcome !== outcome) {
      problems.push(`${toolCallId}: ${outcome} live, ${record.outcome} stored`);
    }
  }
  for (const toolCallId of stored.keys()) {
    if (!stats.live.has(toolCallId)) problems.push(`${toolCallId}: stored, not seen live`);
  }
  const shown = problems.slice(0, MISMATCHES_SHOWN);
  if (problems.length > shown.length) shown.push(`(+${problems.length - shown.length} more)`);
  return { count: stored.size, missing, mismatch: shown.join('; ') };
}

/** Reads the Turn's records and compares them (above). `{count, error, mismatch}` as the
 *  TOOL_RECORDS / TOOL_RECORDS_ERROR / TOOL_RECORD_MISMATCH fields print them. */
async function readToolCallRecords(token, turnId, stats) {
  let compared;
  for (let attempt = 1; ; attempt += 1) {
    const res = await capCall(token, 'get_turn_tool_calls', { turnId });
    const result = res.body?.result;
    if (res.status !== 200 || !Array.isArray(result?.items)) {
      const code = res.body?.error?.code;
      return {
        count: '',
        error: `get_turn_tool_calls answered ${res.status}${typeof code === 'string' ? ` ${code}` : ''}`,
        mismatch: '',
      };
    }
    compared = compareToolCallRecords(stats, result.items, result.truncated === true);
    if (compared.missing === 0 || attempt >= RECORD_READ_ATTEMPTS) break;
    await new Promise((resolve) => setTimeout(resolve, RECORD_READ_INTERVAL_MS));
  }
  return { count: String(compared.count), error: '', mismatch: compared.mismatch };
}

/**
 * transcript-stats <path>: tool-call outcomes of one Worker run, read from the Worker's own pi
 * session JSONL (`sessionJsonlPath` on the `report_task_result` contract; on the host
 * `${NEXTTIME_DATA}/workspaces/tasks/<taskId>/.pi/sessions/*.jsonl`, mounted read-only into this
 * container by the caller). Format (pi-coding-agent 0.84.x, pinned by
 * scripts/check-pi-version-consistency.sh; re-checked on 0.87.1 — same output for the same run on
 * both versions, 0.87.1 only adds a `role: "system"` message entry, which this skips; see
 * docs/runbooks/pi-upgrade.md §2.1): one JSON entry per line; `type: "message"` entries
 * carry `message.role` = `assistant` (with `content[]` blocks, `type: "toolCall"` = one call,
 * `name`) or `toolResult` (`toolName`, `isError: boolean`). Counts every toolCall block as a call
 * and every toolResult as an ended call, `isError` known for each of them. Prints the same
 * TOOL_* fields as send-and-wait plus ASSISTANT_MESSAGES= and MODEL=.
 */
async function cmdTranscriptStats(args) {
  const [filePath] = args;
  if (!filePath) throw new Error('transcript-stats: missing <path>');
  const { readFile } = await import('node:fs/promises');
  const raw = await readFile(filePath, 'utf8');
  const stats = newToolStats();
  let assistantMessages = 0;
  let model = '';
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== 'message' || !entry.message) continue;
    const message = entry.message;
    if (message.role === 'assistant') {
      assistantMessages += 1;
      if (typeof message.model === 'string' && !model) model = message.model;
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'toolCall') {
          recordStreamPayload(stats, {
            streamKind: 'toolCallStarted',
            toolCallId: block.id,
            name: block.name,
          });
        }
      }
    } else if (message.role === 'toolResult') {
      recordStreamPayload(stats, {
        streamKind: 'toolCallEnded',
        toolCallId: message.toolCallId,
        isError: typeof message.isError === 'boolean' ? message.isError : undefined,
      });
    }
  }
  print({ ASSISTANT_MESSAGES: assistantMessages, MODEL: model, ...toolStatsFields(stats) });
}

/** The entry the platform writes when it stops sending the reasoning that came before it. */
const REASONING_CUT = 'nexttime-reasoning-cut';

/**
 * session-cuts <path>: a model that ties its reasoning to the conversation refuses (HTTP 400) a
 * history that no longer matches it; the platform then marks a cut in the session and asks once
 * more without the reasoning before the mark (legacy 1191). Read from the session file alone:
 *   SIGNED_THINKING     assistant blocks of reasoning with `thinkingSignature` set. Some APIs put a field
 *                       name there, so a count above 0 does not mean the model checks its history
 *   REFUSED             assistant messages that ended in that refusal
 *   CUTS, CUT_REASONS   the marks, and the `data.reason` of each
 *   COMPACTIONS         pi's own `compaction` entries (legacy 1193)
 *   ANSWERED_AFTER_COMPACTION  1 when an assistant message that is no error follows the last of them.
 *                       One that comes after a Turn's own last answer interrupts nothing: it leaves
 *                       what the compactions before it showed
 *   ANSWERED_AFTER_CUT  1 when an assistant message after the last mark ended without an error
 */
async function cmdSessionCuts(args) {
  const [filePath] = args;
  if (!filePath) throw new Error('session-cuts: missing <path>');
  const { readFile } = await import('node:fs/promises');
  const raw = await readFile(filePath, 'utf8');
  let signed = 0;
  let refused = 0;
  let answered = 0;
  let compactions = 0;
  let answeredAfterCompaction = 0;
  let turnEnded = false;
  const reasons = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === 'custom' && entry.customType === REASONING_CUT) {
      reasons.push(String(entry.data?.reason ?? 'unknown'));
      answered = 0;
      continue;
    }
    if (entry?.type === 'compaction') {
      compactions += 1;
      if (!turnEnded) answeredAfterCompaction = 0;
      continue;
    }
    const message = entry?.type === 'message' ? entry.message : undefined;
    if (message?.role !== 'assistant') continue;
    turnEnded = message.stopReason === 'stop';
    if (compactions > 0) answeredAfterCompaction = message.stopReason === 'error' ? 0 : 1;
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === 'thinking' && block.thinkingSignature) signed += 1;
    }
    if (message.stopReason === 'error') {
      const text = String(message.errorMessage ?? '');
      if (/^400\b/.test(text) && text.includes('bound to a different conversation')) refused += 1;
    } else if (reasons.length > 0) {
      answered = 1;
    }
  }
  print({
    SIGNED_THINKING: signed,
    REFUSED: refused,
    CUTS: reasons.length,
    CUT_REASONS: reasons.join(','),
    ANSWERED_AFTER_CUT: answered,
    COMPACTIONS: compactions,
    ANSWERED_AFTER_COMPACTION: answeredAfterCompaction,
  });
}

/** A provider's row as the admin API answers it, as the row its PUT takes (a full replace). */
function providerInput(row, compactAtTokens) {
  const { id, displayName, api, upstreamBaseUrl, authHeader, authScheme, apiKeyEnv } = row;
  return {
    id,
    ...(displayName ? { displayName } : {}),
    api,
    upstreamBaseUrl,
    authHeader,
    authScheme,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    models: row.models,
    compactAtTokens,
    enabled: row.enabled,
  };
}

async function cmdProviderLine(args) {
  const [token, providerId, tokens] = args;
  if (!consoleCredential(token) || !providerId || !/^(file|null|show|\d+)$/.test(tokens ?? '')) {
    throw new Error(
      'provider-line: needs a console credential, <providerId>, <tokens|null|file|show>',
    );
  }
  const minted = await capCall(token, 'issue_llm_admin_token', {});
  const bearer = minted.body?.result?.token;
  if (!bearer) throw new Error(`issue_llm_admin_token answered ${minted.status}`);
  const url = `${LLM_PROXY_HTTP}/admin/providers/${encodeURIComponent(providerId)}`;
  const ask = async (method, body) => {
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        'x-requested-with': CSRF_HEADER_VALUE,
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const row = await res.json().catch(() => ({}));
    // The code only: the answer may name the provider, which a real-model run keeps out of its log.
    if (res.status !== 200) throw new Error(`${method} answered ${res.status} ${row?.error?.code}`);
    return row;
  };
  const before = await ask('GET');
  let after = before;
  if (tokens === 'file') {
    if (before.source !== 'file') {
      if (!before.overridesFile)
        throw new Error('llm-providers.yaml does not have it: not deleted');
      await ask('DELETE');
      after = await ask('GET');
    }
  } else if (tokens !== 'show') {
    after = await ask('PUT', providerInput(before, tokens === 'null' ? null : Number(tokens)));
  }
  // A provider of llm-providers.yaml: the PUT put a stored row over it, which deleting takes away
  // again. Not with a console key, which the delete would clear: that one keeps the stored row.
  const line = (row) =>
    row.source === 'file' && row.credentialSource !== 'console'
      ? 'file'
      : (row.compactAtTokens ?? 'null');
  print({ HTTP_STATUS: 200, LINE: line(after), LINE_WAS: line(before) });
}

async function cmdSendOnly(args) {
  const [token, chatId, text] = args;
  const { ws, nextId } = await openChatSocket(token);
  const sendResult = await call(ws, nextId(), 'send_chat_message', { chatId, text });
  print({ CHAT_ID: chatId, TURN_ID: sendResult.turnId });
  ws.close();
}

async function cmdIsolationCheck(args) {
  const [token, otherChatId] = args;
  const { ws, nextId } = await openChatSocket(token);

  let historyErrorCode = 'none';
  try {
    await call(ws, nextId(), 'get_chat_history', { chatId: otherChatId });
  } catch (err) {
    historyErrorCode = String(err?.code ?? 'unknown');
  }

  const chats = await call(ws, nextId(), 'list_chats', {});
  const containsOther =
    Array.isArray(chats.items) && chats.items.some((c) => c.id === otherChatId) ? 1 : 0;

  print({ HISTORY_ERROR_CODE: historyErrorCode, LIST_CONTAINS_OTHER: containsOther });
  ws.close();
}

async function cmdGetHistory(args) {
  const [token, chatId, extractExpr] = args;
  const { ws, nextId } = await openChatSocket(token);
  const history = await call(ws, nextId(), 'get_chat_history', { chatId });
  console.log(`RESULT=${JSON.stringify(history.items)}`);
  printExtraction(history.items, extractExpr);
  ws.close();
}

/** The console session cookie's name (kernel application/identity/console-session.ts). */
const CONSOLE_SESSION_COOKIE = 'nexttime_console_session';

async function cmdLogin(args) {
  const [login, password] = args;
  if (!login || !password) throw new Error('login: needs <login> <password>');
  const res = await fetch(`${KERNEL_HTTP}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': CSRF_HEADER_VALUE },
    body: JSON.stringify({ login, password }),
  });
  await res.text();
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const pair = cookies
    .map((c) => c.split(';')[0].trim())
    .find((c) => c.startsWith(`${CONSOLE_SESSION_COOKIE}=`));
  console.log(`HTTP_STATUS=${res.status}`);
  console.log(`SESSION=${res.status === 200 && pair ? pair : ''}`);
}

async function cmdLogout(args) {
  const [token] = args;
  if (!consoleCredential(token)) throw new Error('logout: needs a console credential');
  const res = await fetch(`${KERNEL_HTTP}/api/auth/logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders(token) },
    body: '{}',
  });
  await res.text();
  console.log(`HTTP_STATUS=${res.status}`);
}

async function cmdExplorer(args) {
  const [apiKey, path] = args;
  const res = await fetch(`${KERNEL_HTTP}${path}`, {
    headers: apiKey ? { 'x-api-key': apiKey } : {},
  });
  const text = await res.text();
  console.log(`HTTP_STATUS=${res.status}`);
  console.log(`BODY=${text}`);
}

async function cmdMcp(args) {
  const [token, method, paramsJson, extractExpr] = args;
  const res = await fetch(`${KERNEL_HTTP}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: paramsJson && paramsJson.length > 0 ? JSON.parse(paramsJson) : {},
    }),
  });
  const text = await res.text();
  console.log(`HTTP_STATUS=${res.status}`);
  console.log(`BODY=${text}`);
  printExtraction(parseJsonOrUndefined(text), extractExpr);
}

async function cmdGateHealth(args) {
  const [gateUrl, tokenFile] = args;
  const token = readFileSync(tokenFile || GATE_TOKEN_FILE, 'utf8').trim();
  const res = await fetch(`${gateUrl}/gate/health`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const body = parseJsonOrUndefined(await res.text());
  console.log(`OK=${body !== undefined && body.ok === true}`);
}

/** The kernel's `issue_gate_host_token` url is caddy's (`/gate-host/i/<gateId>/…`); the driver
 *  reaches the gate host itself on the control network. */
const GATE_HOST_CADDY_PREFIX = '/gate-host';

async function cmdGateHostCredential(args) {
  const [token, gateId, credentialJson] = args;
  if (!gateId) throw new Error('gate-host-credential: missing <gateId>');
  const credential = parseJsonOrUndefined(credentialJson ?? '');
  if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
    throw new Error('gate-host-credential: <credentialJson> must be a JSON object');
  }
  const issued = await capCall(token, 'issue_gate_host_token', { gateId });
  const minted = issued.body?.result;
  console.log(`TOKEN_STATUS=${issued.status}`);
  console.log(
    `CREDENTIAL_MODE=${typeof minted?.credentialMode === 'string' ? minted.credentialMode : ''}`,
  );
  if (
    issued.status !== 200 ||
    typeof minted?.token !== 'string' ||
    typeof minted?.url !== 'string'
  ) {
    console.log('POST_STATUS=');
    console.log(
      `POST_ERROR=${typeof issued.body?.error?.code === 'string' ? issued.body.error.code : ''}`,
    );
    return;
  }
  const path = minted.url.startsWith(`${GATE_HOST_CADDY_PREFIX}/`)
    ? minted.url.slice(GATE_HOST_CADDY_PREFIX.length)
    : minted.url;
  const res = await fetch(`${GATE_HOST_HTTP}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${minted.token}` },
    body: JSON.stringify({ onBehalfOf: minted.onBehalfOf, credential }),
  });
  const body = parseJsonOrUndefined(await res.text());
  console.log(`POST_STATUS=${res.status}`);
  console.log(`POST_ERROR=${typeof body?.error?.code === 'string' ? body.error.code : ''}`);
}

const COMMANDS = {
  cap: cmdCap,
  'send-and-wait': cmdSendAndWait,
  'send-only': cmdSendOnly,
  'new-chat': cmdNewChat,
  upload: cmdUpload,
  'isolation-check': cmdIsolationCheck,
  'get-history': cmdGetHistory,
  explorer: cmdExplorer,
  mcp: cmdMcp,
  'gate-health': cmdGateHealth,
  'gate-host-credential': cmdGateHostCredential,
  'transcript-stats': cmdTranscriptStats,
  'session-cuts': cmdSessionCuts,
  'provider-line': cmdProviderLine,
  'wait-task': cmdWaitTask,
  login: cmdLogin,
  logout: cmdLogout,
};

/** R-34 (2026-10-02 review): an argument `env:<NAME>` stands for the value of <NAME> in the
 *  driver's environment (empty when unset). scripts/lib/accept-common.sh's run_driver passes every
 *  key, Handle and capability params JSON that way (`docker compose run -e <NAME>` copies the value
 *  into the container without naming it), so none of them is an argument of a process the host can
 *  list — `/proc/<pid>/cmdline` is world-readable, `/proc/<pid>/environ` is not. A literal value is
 *  still accepted. */
function resolveArg(arg) {
  return /^env:[A-Z_][A-Z0-9_]*$/.test(arg) ? (process.env[arg.slice(4)] ?? '') : arg;
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  const fn = COMMANDS[cmd];
  if (!fn) throw new Error(`unknown subcommand: ${cmd}`);
  await fn(rest.map(resolveArg));
}

// Flush stdout before exiting: inside a container stdout is not a synchronous pipe, and
// process.exit() right after a large console.log (explain on a collector Fact is >400KB) drops
// the tail — the EXTRACTED= line — of the output. write('', cb) fires only after every earlier
// chunk has been flushed.
main()
  .then(() => process.stdout.write('', () => process.exit(0)))
  .catch((err) => {
    console.log(`ERROR=${err?.message || String(err)}`);
    process.stdout.write('', () => process.exit(1));
  });
