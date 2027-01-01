import { createHash } from 'node:crypto';
import {
  DEFAULT_GATE_TOOL_RESULT_MAX_CHARS,
  TOOL_CALL_MESSAGE_KIND,
  type ToolCallMessageContent,
  type ToolCallOutcome,
  type ToolCallPayloadPreview,
  WORKER_TOOL_CALL_ID_MAX_CHARS,
  WORKER_TOOL_CALL_NAME_MAX_CHARS,
  sliceKeepingPairs,
  toolCallSecretKeyRule,
} from '@nexttime/shared';
import {
  type RedactedValue,
  STORED_REWRITE_SECRET_PATTERNS,
  type Scrubbed,
  namesASecretField,
  redactSecretFieldsInJsonText,
  redactSecrets,
  repairSplitQuotedMasks,
  safeStringify,
  scrubOutsideSpans,
  scrubSecretLiterals,
  scrubSecretValues,
  scrubbedCut,
  secretFieldLiterals,
  tailChecked,
  tailCountsOf,
  withTailCounts,
} from '../../governance/redaction/index.js';

/** Tails counted as text parts are read (`Scrubbed.redactedTails`), for a record's own count. */
interface TailTally {
  tails: number;
  tailChars: number;
}

function tallied<T extends Scrubbed<unknown>>(tally: TailTally, scrubbed: T): T {
  tally.tails += scrubbed.redactedTails ?? 0;
  tally.tailChars += scrubbed.redactedTailChars ?? 0;
  return scrubbed;
}

/**
 * application/chat/tool-call-record: what the chat event sink stores for one of a Turn's tool
 * calls (`role='tool'`, `kind: 'tool_call'` — `@nexttime/shared`'s `ToolCallMessageContent`), and
 * the redaction the same sink applies to the live `chat.stream` tool deltas and the stored reply.
 *
 * A tool's arguments and result come from the agent container, which runs pi's built-in
 * `bash`/`read` next to its own Handle: one `env` — a prompt-injected one included — puts that
 * Handle into a tool result, and it went out on `chat.stream` to every subscriber of the Chat.
 * Values are scrubbed with governance/redaction (what counts as a secret, why the kernel is where
 * it happens, and what it cannot stop); on top of that, an object key that names a secret
 * (`namesASecretField`), or a param the capability itself declares secret (`redactedParamKeys` —
 * the same list `dispatch.ts` keeps out of the audit log), has every string and number under it
 * replaced, whatever it looks like. A value hidden in the arguments stays hidden in the result,
 * however the result repeats it (legacy 185 — #526's "hidden == counted == masked"): the same key
 * rule runs over a result's text when that text is JSON (`redactSecretFieldsInJsonText` — a
 * capability tool's text is its result as JSON, and an ActionRequest's echoes its `params`; its
 * strings that hold an escape are scrubbed decoded too, legacy 916 — a line of output follows a
 * `\n` there), and the arguments' hidden values are hidden as literals wherever else they appear
 * (`secretFieldLiterals` — a URL or command a gate rendered from them, an error quoting one).
 *
 * A record holds two kinds of string (legacy 1239): what the platform writes itself in a closed
 * form (the kind, the outcome, the times), and what came with the event, which is text whatever its
 * field is called and is read before any copy of it is made — the payloads as above, the tool's
 * name and the call's id by the value rules (`shownToolName`, `shownToolCallId`). The record, the
 * live stream and a log line show the same one; the values as given are only used in memory, to
 * pair a call's start with its end and to choose the key rule. `event-sink.probes.test.ts` and
 * worker-tool-calls.integration.test.ts hold both entries to this, field by field from their
 * schemas.
 *
 * Size, and time: a runtime frame may be up to 100 MiB, and redaction runs on the kernel's event
 * loop. So nothing past what is shown is read at all: a payload is read up to its preview length
 * plus `SECRET_MARGIN_CHARS`, scrubbed, then cut to the preview length — the margin keeps the
 * preview full however many secrets before the cut were replaced by shorter text. The live stream
 * shows the same bounded, scrubbed copy. A stored reply is scrubbed whole up to
 * `MESSAGE_TEXT_MAX_CHARS`, past which it is cut. Wherever reading stops inside a string, the copy
 * never ends in the start of a secret (legacy 819, `scrubbedCut`): a secret the stop crosses is read
 * whole and replaced, and one that reading stopped in is left out.
 */

/** Characters of a call's arguments kept in its record. */
export const TOOL_CALL_ARGS_PREVIEW_CHARS = 4_000;
/** Characters of a call's result kept in its record. */
export const TOOL_CALL_RESULT_PREVIEW_CHARS = DEFAULT_GATE_TOOL_RESULT_MAX_CHARS;
/** Read past a preview's length before cutting it — longer than any secret replaced whole (a PEM
 *  RSA-4096 private key is ~3.3k characters, a Handle well under 2k), so replacements before the
 *  cut rarely leave the preview short. */
export const SECRET_MARGIN_CHARS = 4_096;
/** A stored reply's text fields are kept up to this length (256 Ki characters — far above what a
 *  model writes in one answer); past it the rest is cut, so scrubbing it stays bounded. */
export const MESSAGE_TEXT_MAX_CHARS = 262_144;

const ARGS_READ_CHARS = TOOL_CALL_ARGS_PREVIEW_CHARS + SECRET_MARGIN_CHARS;
const RESULT_READ_CHARS = TOOL_CALL_RESULT_PREVIEW_CHARS + SECRET_MARGIN_CHARS;

/** What a call's id is replaced with: this, then the start of the id's SHA-256. */
const REPLACED_ID_PREFIX = 'redacted-';
const REPLACED_ID_DIGEST_CHARS = 12;

/**
 * A call's id as the record, the live stream and the logs show it: as given, unless a value rule
 * would hide something in it or it is longer than is read (`WORKER_TOOL_CALL_ID_MAX_CHARS`, what
 * `report_tool_calls` takes; the chat's runtime sets no bound). Then the whole id is replaced by
 * `redacted-` and the start of its SHA-256 — never by the bare mask: records are kept one per id
 * (`insertToolCallMessage`, `storeWorkerToolCalls`), and the console pairs the live call with its
 * record by it, so two ids must stay two. It depends on the id alone, so a call's start, its end and
 * its record agree without the kernel remembering anything, across a restart too. Counted as one
 * value when a rule found something; an id only too long is replaced unread, and counts nothing.
 */
export function shownToolCallId(toolCallId: string): Scrubbed<string> {
  const read = toolCallId.length <= WORKER_TOOL_CALL_ID_MAX_CHARS;
  if (read && scrubSecretValues(toolCallId).value === toolCallId) {
    return { value: toolCallId, redactedValues: 0 };
  }
  const digest = createHash('sha256').update(toolCallId).digest('hex');
  return {
    value: `${REPLACED_ID_PREFIX}${digest.slice(0, REPLACED_ID_DIGEST_CHARS)}`,
    redactedValues: read ? 1 : 0,
  };
}

/** A tool's name as the record and the live stream show it: every secret-looking value in it
 *  replaced, and no more of it than `report_tool_calls` takes (`scrubbedCut`: the cut never leaves
 *  the start of a secret). */
export function shownToolName(name: string): Scrubbed<string> {
  let read: Scrubbed<string> = { value: name, redactedValues: 0 };
  const scrub = (text: string): string => {
    read = scrubSecretValues(text);
    return read.value;
  };
  const value =
    name.length <= WORKER_TOOL_CALL_NAME_MAX_CHARS
      ? scrub(name)
      : scrubbedCut(name, WORKER_TOOL_CALL_NAME_MAX_CHARS, scrub);
  return { ...read, value };
}

/** The key rule for one tool's payloads: a key the capability declares secret, or one whose name
 *  names a secret (`@nexttime/shared`'s `toolCallSecretKeyRule` — worker mode applies the same
 *  rule to a call before it sends it, legacy 155). */
function secretKeyRule(toolName: string | null | undefined): (key: string) => boolean {
  return toolCallSecretKeyRule(toolName);
}

/** How one call's result is scrubbed: the key rule, and the values its arguments hid. */
interface ResultRule {
  readonly isSecretKey: (key: string) => boolean;
  readonly literals: readonly string[];
}

function resultRule(toolName: string | null | undefined, args: unknown): ResultRule {
  const isSecretKey = secretKeyRule(toolName);
  return {
    isSecretKey,
    literals: args === undefined ? [] : secretFieldLiterals(args, isSecretKey),
  };
}

/** The arguments' hidden values as literals, then every secret-looking value. */
function scrubWithResultRule(text: string, rule: ResultRule): Scrubbed<string> {
  const literals = scrubSecretLiterals(text, rule.literals);
  const values = scrubSecretValues(literals.value);
  return withTailCounts(
    { value: values.value, redactedValues: literals.redactedValues + values.redactedValues },
    values.redactedTails ?? 0,
    values.redactedTailChars ?? 0,
  );
}

/** One of a result's text parts — read only up to its bound. When it is JSON: the key rule, and
 *  its strings that hold an escape scrubbed decoded (legacy 916 — `redactSecretFieldsInJsonText`'s
 *  `scrubValue`); then the rest of the text as it is, with the same scrub (`scrubWithResultRule`),
 *  so a value counts the same wherever it is found. */
function scrubResultText(text: string, rule: ResultRule): Scrubbed<string> {
  const tally: TailTally = { tails: 0, tailChars: 0 };
  const scrub = (part: string) => tallied(tally, scrubWithResultRule(part, rule));
  const fields = redactSecretFieldsInJsonText(text, rule.isSecretKey, scrub, rule);
  const rest = scrubOutsideSpans(fields.value, fields.decodedSpans, scrub);
  return withTailCounts(
    { value: rest.value, redactedValues: fields.redactedValues + rest.redactedValues },
    tally.tails,
    tally.tailChars,
  );
}

/** A tool call's arguments with secret-looking keys and values replaced, read only as far as their
 *  record shows — the shape is kept, so the live console renders it as before, except that past
 *  the read bound the rest of an object or array is one `[…]` entry or item (`redactSecrets`'s
 *  `maxChars`). A string that is JSON text — a command's or another tool's JSON output passed on
 *  — is read as the result's text is: its escaped strings decoded, the same key rule over its
 *  keys (`jsonTextFields`, legacy 1011). The values that key rule hides there are not among the
 *  literals the result is scrubbed with (`secretFieldLiterals` walks the arguments' structure,
 *  not their text): a result that echoes the JSON hides them by the same key rule, one that
 *  quotes one in prose does not. */
export function redactToolArgs(value: unknown, toolName?: string | null): RedactedValue {
  return redactSecrets(value, {
    isSecretKey: secretKeyRule(toolName),
    jsonTextFields: true,
    maxChars: ARGS_READ_CHARS,
  });
}

/** A tool call's result, likewise — a string that is JSON (pi's text parts) with the same key
 *  rule, and every value `args` (the call's arguments, when known) hid hidden wherever the result
 *  repeats it. One walk does all of it, so the key rule reads what the walk reads: before legacy
 *  819 the text parts were masked up to the bound first and the rest of each appended as it was,
 *  and a walk that then read past the masked part (masking shortens) showed it unmasked. */
export function redactToolResult(
  value: unknown,
  toolName?: string | null,
  args?: unknown,
): RedactedValue {
  const rule = resultRule(toolName, args);
  return redactSecrets(value, {
    isSecretKey: rule.isSecretKey,
    jsonTextFields: true,
    literals: rule.literals,
    maxChars: RESULT_READ_CHARS,
  });
}

/**
 * A tool-call record stored before legacy 185 (`chat_messages.content`, kind `tool_call`) with its
 * result preview scrubbed the way `buildToolCallRecord` scrubs one now: the key rule over JSON text
 * (its tool's declared keys, or a secret-naming key), with its escaped strings decoded (legacy
 * 916), then every secret-looking value but a platform API key standing alone
 * (`STORED_REWRITE_SECRET_PATTERNS`: the rewrite is one-way and that shape is any 32 bytes in
 * base64url, so `cli/scrub-raw-secrets.ts` counts it instead — legacy 168 review). First, a quoted
 * value the text pass split before legacy 916 is written as it is written now
 * (`repairSplitQuotedMasks`).
 * What the record cannot give back is the values its arguments hid (its `args` copy is masked), so a
 * result that quoted one in prose keeps it. `redactedValues` is added to the record's own count.
 * `cli/scrub-raw-secrets.ts` rewrites stored records with it.
 */
export function rescrubStoredToolCallResult(
  content: Record<string, unknown>,
): Scrubbed<Record<string, unknown>> {
  const result = content.result as { text?: unknown } | null | undefined;
  if (content.kind !== TOOL_CALL_MESSAGE_KIND || typeof result?.text !== 'string') {
    return { value: content, redactedValues: 0 };
  }
  const name = typeof content.name === 'string' ? content.name : null;
  const pass = { patterns: STORED_REWRITE_SECRET_PATTERNS };
  const stored = (text: string) => scrubSecretValues(text, pass);
  const repaired = repairSplitQuotedMasks(result.text);
  const fields = redactSecretFieldsInJsonText(repaired.value, secretKeyRule(name), stored, pass);
  const values = scrubOutsideSpans(fields.value, fields.decodedSpans, stored);
  const redactedValues = repaired.redactedValues + fields.redactedValues + values.redactedValues;
  if (values.value === result.text) return { value: content, redactedValues: 0 };
  const previous = typeof content.redactedValues === 'number' ? content.redactedValues : 0;
  return {
    value: {
      ...content,
      result: { ...result, text: values.value },
      redactedValues: previous + redactedValues,
    },
    redactedValues,
  };
}

/** Whether the tail check alone (`tailChecked`, `docs/redaction-boundary-design-2026-11-27.md`
 *  §4.2) would hide more in a stored record's result preview, read the way the record is read: its
 *  escaped JSON strings decoded, then the rest of the text as it is (`rescrubStoredToolCallResult`).
 *  For a row that rewrite leaves as it is, this is «收尾未证明» (`cli/scrub-raw-secrets.ts`'s
 *  `tailUnproven`): the text after a mask does not pass the check — a secret left over, or only a
 *  value an earlier release hid in part. Never a rewrite (design D3). */
export function storedToolCallResultTailUnproven(content: Record<string, unknown>): boolean {
  const result = content.result as { text?: unknown } | null | undefined;
  if (content.kind !== TOOL_CALL_MESSAGE_KIND || typeof result?.text !== 'string') return false;
  const name = typeof content.name === 'string' ? content.name : null;
  const fields = redactSecretFieldsInJsonText(result.text, secretKeyRule(name), tailChecked);
  return scrubOutsideSpans(fields.value, fields.decodedSpans, tailChecked).value !== result.text;
}

/** Whether a stored record's id or tool name holds a value a record written now would not show
 *  (`shownToolCallId`, `shownToolName`). `cli/scrub-raw-secrets.ts` counts those rows and rewrites
 *  none: a record is kept by its id, which other rows name. An id that is only too long holds
 *  nothing to find. */
export function storedToolCallIdentityHides(content: Record<string, unknown>): boolean {
  return [content.toolCallId, content.name].some(
    (text) => typeof text === 'string' && scrubSecretValues(text).value !== text,
  );
}

/** A runtime `message`'s content with secrets scrubbed. Its text — every field that is a string —
 *  by the value rules, each past `MESSAGE_TEXT_MAX_CHARS` cut there (`scrubbedCut`: it reads
 *  `CUT_LOOKAHEAD_CHARS` further, so the cut never leaves the start of a secret). The agent can be
 *  talked into repeating its own Handle in its answer as easily as into running `env`. Anything
 *  else a field holds, and the fields' own names, are read as a call's arguments are: at any depth,
 *  the key rule included, up to the same bound a field (agent-host sends `{text}` alone; the wire
 *  schema takes any record). `cut` says whether any field was cut. */
export function redactMessageContent(
  content: Record<string, unknown>,
): Scrubbed<Record<string, unknown>> & { readonly cut: boolean } {
  let redactedValues = 0;
  let cut = false;
  const tally: TailTally = { tails: 0, tailChars: 0 };
  const out = new Map<string, unknown>();
  const scrub = (text: string): string => {
    const scrubbed = tallied(tally, scrubSecretValues(text));
    redactedValues += scrubbed.redactedValues;
    return scrubbed.value;
  };
  const readText = (text: string): string => {
    if (text.length <= MESSAGE_TEXT_MAX_CHARS) return scrub(text);
    cut = true;
    return `${scrubbedCut(text, MESSAGE_TEXT_MAX_CHARS, scrub)}…`;
  };
  for (const [key, value] of Object.entries(content)) {
    const text = typeof value === 'string' && !namesASecretField(key) ? value : undefined;
    const field = tallied(
      tally,
      redactSecrets(
        { [key]: text === undefined ? value : null },
        {
          isSecretKey: namesASecretField,
          jsonTextFields: true,
          maxChars: MESSAGE_TEXT_MAX_CHARS,
        },
      ),
    );
    redactedValues += field.redactedValues;
    cut ||= field.omitted;
    for (const [shownKey, shown] of Object.entries(field.value as Record<string, unknown>)) {
      // Two names that come out the same stay two fields, as in `redactSecrets`.
      let name = shownKey;
      for (let n = 2; out.has(name); n += 1) name = `${shownKey} (${n})`;
      out.set(name, text === undefined ? shown : readText(text));
    }
  }
  return {
    ...withTailCounts(
      { value: Object.fromEntries(out), redactedValues },
      tally.tails,
      tally.tailChars,
    ),
    cut,
  };
}

/** `text` (already scrubbed) cut to `limit`, never through a surrogate pair (legacy 834).
 *  `totalChars` is how long the payload was before anything was cut — at least that long when
 *  part of it was never read (`unread`). */
function preview(
  text: string,
  limit: number,
  totalChars: number,
  unread: boolean,
): ToolCallPayloadPreview {
  return {
    text: text.length <= limit ? text : sliceKeepingPairs(text, limit),
    totalChars,
    truncated: unread || text.length > limit,
  };
}

/** pi's tool result is `{content: [{type:'text', text}, …], details}`: the model saw the text
 *  parts, so the record shows those (a non-text part as `[image]` etc.), each read up to what is
 *  left of `readChars` and scrubbed (`scrubResultText` — a part that is JSON gets the key rule
 *  too; the part reading stops in is cut by `scrubbedCut`). `undefined` when the result has no
 *  such parts. */
function resultContentText(
  result: unknown,
  readChars: number,
  rule: ResultRule,
):
  | (Scrubbed<string> & {
      readonly text: string;
      readonly totalChars: number;
      readonly readAll: boolean;
    })
  | undefined {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return undefined;
  let text = '';
  let read = 0;
  let totalChars = 0;
  let parts = 0;
  let redactedValues = 0;
  const tally: TailTally = { tails: 0, tailChars: 0 };
  for (const part of content) {
    const record = part as { type?: unknown; text?: unknown } | null;
    let partText: string;
    if (record?.type === 'text' && typeof record.text === 'string') partText = record.text;
    else if (typeof record?.type === 'string') partText = `[${record.type}]`;
    else continue;
    const separator = parts > 0 ? '\n' : '';
    parts += 1;
    totalChars += separator.length + partText.length;
    if (read >= readChars) continue;
    const room = Math.max(0, readChars - read - separator.length);
    read += separator.length + Math.min(partText.length, room);
    const scrub = (part: string): string => {
      const scrubbed = tallied(tally, scrubResultText(part, rule));
      redactedValues += scrubbed.redactedValues;
      return scrubbed.value;
    };
    // Reading stops inside this part: never in the start of a secret (legacy 819).
    if (partText.length <= room) text += separator + scrub(partText);
    else text += separator + (room > 0 ? scrubbedCut(partText, room, scrub) : '');
  }
  return parts > 0
    ? withTailCounts(
        { value: text, text, totalChars, readAll: read >= totalChars, redactedValues },
        tally.tails,
        tally.tailChars,
      )
    : undefined;
}

/** A result as redacted text: its content text scrubbed, or — with no content text — the result
 *  itself redacted key by key and serialized. */
function redactedResultPreview(
  result: unknown,
  toolName: string | null,
  args: unknown,
): Scrubbed<ToolCallPayloadPreview> {
  const contentText = resultContentText(result, RESULT_READ_CHARS, resultRule(toolName, args));
  if (contentText !== undefined) {
    return {
      value: preview(
        contentText.text,
        TOOL_CALL_RESULT_PREVIEW_CHARS,
        contentText.totalChars,
        !contentText.readAll,
      ),
      redactedValues: contentText.redactedValues,
      ...tailCountsOf(contentText),
    };
  }
  const redacted = redactToolResult(result, toolName, args);
  const text = typeof redacted.value === 'string' ? redacted.value : safeStringify(redacted.value);
  return {
    value: preview(text, TOOL_CALL_RESULT_PREVIEW_CHARS, text.length, redacted.omitted),
    redactedValues: redacted.redactedValues,
    ...tailCountsOf(redacted),
  };
}

export interface ToolCallRecordInput {
  /** As the runtime gave it, like `name`: the record holds what may be shown of both. */
  readonly toolCallId: string;
  readonly name: string | null;
  readonly outcome: ToolCallOutcome;
  /** `undefined` when the call's start was not seen. */
  readonly args?: unknown;
  readonly hasArgs: boolean;
  /** `undefined` for a call that did not finish, or that reported no result. */
  readonly result?: unknown;
  readonly hasResult: boolean;
  readonly startedAt: Date | null;
  readonly endedAt: Date | null;
}

/** The persisted record of one tool call: its id and name as they are shown (`shownToolCallId`,
 *  `shownToolName`), both payloads read up to their bound, redacted, then cut to their preview
 *  length (redaction first, so a cut never leaves half a secret behind). */
export function buildToolCallRecord(input: ToolCallRecordInput): ToolCallMessageContent {
  const tally: TailTally = { tails: 0, tailChars: 0 };
  const toolCallId = shownToolCallId(input.toolCallId);
  const name = input.name === null ? null : tallied(tally, shownToolName(input.name));
  let redactedValues = toolCallId.redactedValues + (name?.redactedValues ?? 0);
  let args: ToolCallPayloadPreview | undefined;
  if (input.hasArgs) {
    const redacted = tallied(tally, redactToolArgs(input.args, input.name));
    redactedValues += redacted.redactedValues;
    const text = safeStringify(redacted.value);
    args = preview(text, TOOL_CALL_ARGS_PREVIEW_CHARS, text.length, redacted.omitted);
  }
  let result: ToolCallPayloadPreview | undefined;
  if (input.hasResult) {
    const redacted = tallied(
      tally,
      redactedResultPreview(input.result, input.name, input.hasArgs ? input.args : undefined),
    );
    redactedValues += redacted.redactedValues;
    result = redacted.value;
  }
  return {
    kind: TOOL_CALL_MESSAGE_KIND,
    text: name?.value ?? 'unknown tool',
    toolCallId: toolCallId.value,
    name: name?.value ?? null,
    outcome: input.outcome,
    ...(args ? { args } : {}),
    ...(result ? { result } : {}),
    redactedValues,
    ...tailCountsOf({ redactedTails: tally.tails, redactedTailChars: tally.tailChars }),
    startedAt: input.startedAt?.toISOString() ?? null,
    endedAt: input.endedAt?.toISOString() ?? null,
  };
}
