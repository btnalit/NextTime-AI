import { type AssistantMessage, isContextOverflow } from '@earendil-works/pi-ai';
import {
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  convertToLlm,
  estimateTokens,
  serializeConversation,
} from '@earendil-works/pi-coding-agent';
import { compactionReserveTokens } from '@nexttime/shared';

/**
 * Keeps a compaction within what the model can read (legacy 1207).
 *
 * pi compacts by sending what it summarizes to the model as one request, however long that is. In a
 * conversation that has always had the same model it fits: compaction starts before the context
 * window is full. It does not once the conversation goes on with a model of a much shorter context
 * window, or when the window is shorter than `models.json` says: the request is refused as too long,
 * so is every message after it, and the conversation never answers again.
 *
 * So, only when it would not fit: long messages are cut in their middle, then the earliest ones go,
 * and the text says so.
 *
 * It also decides what stays as it is after the summary. pi counts that at four characters a token, a
 * quarter of what other scripts can take: it keeps more than the window has room for, or finds
 * nothing old enough to summarize and does not compact at all. So the image's settings have pi keep
 * the least there is (`keepRecentTokens` in `deploy/worker-runtime/pi-settings*.json`), and
 * `keepRecent` puts back what there is room for.
 *
 * Two more things pi leaves open: of an old tool result it shows the summary only the first
 * characters, and here the end stays as well (legacy 1213); and it compacts as often as a Turn gets
 * long, and here a Turn of a conversation has a most (legacy 1214).
 *
 * Like `modes/session-context.ts`, this changes the event's `preparation` in place. Its `fileOps`
 * stay pi's: they name a file read in what is kept as well.
 */

type Message = ContextEvent['messages'][number];
type Preparation = SessionBeforeCompactEvent['preparation'];
type Model = NonNullable<ExtensionContext['model']>;

/** What the instructions around the conversation's text take, with room to spare. */
const PROMPT_TOKENS = 2_000;
/** Of the room there is, what a conversation that has to be cut is cut to: a count is an estimate. */
const CUT_TO = 0.7;
/** The least of that room left to the conversation, however long the summary before it is. */
const CUT_TO_AT_LEAST = 0.25;
/** The count behind the estimate is another model's: its tokens can be this much longer. */
const OTHER_MODEL_MARGIN = 1.4;
/** After a request was refused as too long: what the next may be, of what that one was. */
const AFTER_REFUSAL = 0.6;
/** Messages are cut to no less than this before the earliest are left out. */
const MESSAGE_AT_LEAST_TOKENS = 500;
/** What the note in the middle of a cut message takes. */
const CUT_NOTE_TOKENS = 20;
/** The most that is kept of what the model has answered, by pi's own count: pi's default. */
const KEEP_RECENT_TOKENS = 20_000;
/** What a summary is taken to need, next to what is kept. */
const SUMMARY_TOKENS = 10_000;
/** The most characters of a tool's result pi writes into the text for a summary: it cuts off the
 *  rest (`TOOL_RESULT_MAX_CHARS`, not exported). */
const RESULT_CHARACTERS = 2_000;
/** Of those, what the note in the middle of a cut result can take. */
const RESULT_NOTE_CHARACTERS = 60;
/** The most compactions of one Turn of a conversation. A model that reads again what the summary
 *  left out, and gets the conversation over the line with it, would go on for as long as someone
 *  pays. Not a Worker's: its Task is one Turn, with no next one to go on in, and the kernel stops it
 *  at its token budget, which every compaction counts against. */
const MOST_IN_ONE_TURN = 20;

/** Tokens of one UTF-16 unit, about: four letters of English a token, any other script one each. */
function weight(text: string, index: number): number {
  return text.charCodeAt(index) < 128 ? 0.25 : 1;
}

function tokensOf(text: string): number {
  let tokens = 0;
  for (let i = 0; i < text.length; i += 1) tokens += weight(text, i);
  return tokens;
}

/** Everything of a message that a request carries as text. */
function textOf(message: Message): string {
  const texts: string[] = [];
  for (const { content } of convertToLlm([message])) {
    for (const block of typeof content === 'string' ? [content] : content) {
      if (typeof block === 'string') texts.push(block);
      else if (block.type === 'text') texts.push(block.text);
      else if (block.type === 'thinking') texts.push(block.thinking);
      else if (block.type === 'toolCall') texts.push(block.name, JSON.stringify(block.arguments));
    }
  }
  return texts.join('\n');
}

/** `tokensOf` one message. */
function sizeOf(message: Message): number {
  return tokensOf(textOf(message));
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** What every request carries before the conversation: the instructions and the tools. */
function fixedOf(pi: ExtensionAPI, ctx: ExtensionContext): number {
  const active = new Set(pi.getActiveTools());
  const tools = pi
    .getAllTools()
    .filter(({ name }) => active.has(name))
    .map(({ name, description, parameters }) => JSON.stringify([name, description, parameters]));
  return tokensOf([ctx.getSystemPrompt(), ...tools].join('\n'));
}

/** How many of the model's tokens one of `tokensOf` is, by the provider's own count of this
 *  conversation: of the request its last counted answer was to, and that answer. */
function scaleOf(
  { tokensBefore }: Preparation,
  messages: readonly Message[],
  fixed: number,
  model: Model,
): number {
  // No provider has counted it since the last compaction or refusal: pi's own estimate of it all.
  if (tokensBefore <= sum(messages.map(estimateTokens))) return 1;
  const last = messages.findLastIndex(
    (message) => message.role === 'assistant' && message.usage.totalTokens > 0,
  );
  const counted = messages[last];
  if (counted?.role !== 'assistant') return 1;
  const count = tokensBefore - sum(messages.slice(last + 1).map(estimateTokens));
  const measured = count / (fixed + sum(messages.slice(0, last + 1).map(sizeOf)));
  const sameModel = counted.model === model.id && counted.provider === model.provider;
  return sameModel ? measured : measured * OTHER_MODEL_MARGIN;
}

/** What is known of a conversation that is about to be compacted, in the model's tokens. */
interface Measured {
  /** Tokens of the model's to one of `tokensOf`. */
  readonly scale: number;
  readonly fixed: number;
  /** The model's context window, as far as is known: after an overflow the conversation as it is was
   *  refused, so the window ends before that, whatever `models.json` says. */
  readonly window: number;
}

function measure(
  pi: ExtensionAPI,
  { reason, preparation }: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  model: Model,
): Measured {
  const { messages } = ctx.sessionManager.buildSessionProjection();
  const fixed = fixedOf(pi, ctx);
  const scale = scaleOf(preparation, messages, fixed, model);
  // Not `tokensBefore`: after a refusal it is pi's estimate, a quarter of the tokens in other scripts.
  const all = (fixed + sum(messages.map(sizeOf))) * scale;
  const window = Math.min(model.contextWindow, reason === 'overflow' ? all : model.contextWindow);
  return { scale, fixed: fixed * scale, window };
}

/**
 * Decides what stays as it is after the summary, from the place pi chose, the latest there is, back:
 *   - what the model has not answered yet — the person's message, or the results of its tools with
 *     their call — whenever the window has room for it: a summary shows it only in part;
 *   - then what came before, to a third of `line` at most, so that the conversation can go on, and to
 *     half of what there is, so that a compaction always makes it shorter.
 * It starts at what the person or the model said: a tool's result has to follow its call, and a piece
 * of state what it was written after. A Turn it starts in the middle of is summarized on its own, as
 * pi does.
 */
function keepRecent(
  preparation: Preparation,
  ctx: ExtensionContext,
  { scale, fixed, window }: Measured,
  line: number,
): void {
  const { entries } = ctx.sessionManager.buildSessionProjection();
  const latest = entries.findIndex(
    ({ sourceEntry }) => sourceEntry.id === preparation.firstKeptEntryId,
  );
  const summary = entries.findIndex(
    ({ sourceEntry, messages }) => sourceEntry.type === 'compaction' && messages.length > 0,
  );
  // Prompt state (`system`) is not conversation: a compaction carries it over by itself.
  const said = entries.map(({ messages }, index) =>
    index > summary ? messages.filter(({ role }) => role !== 'system') : [],
  );
  const first = said.findIndex((messages) => messages.length > 0);
  if (latest < 0 || first < 0) return;

  const sizes = said.map((messages) => sum(messages.map(sizeOf)) * scale);
  const isStart = (messages: readonly Message[]) =>
    messages.some(({ role }) => role === 'user' || role === 'assistant');
  const most = Math.min(line / 3, sum(sizes) / 2);
  const room = window - compactionReserveTokens(window) - fixed - SUMMARY_TOKENS;

  let from = latest;
  const unanswered = said.findLastIndex(isStart);
  if (unanswered > first && sum(sizes.slice(unanswered)) <= Math.max(most, room)) {
    from = Math.min(unanswered, latest);
  }
  let kept = sum(sizes.slice(from));
  let keptByPi = sum(said.slice(from).flat().map(estimateTokens));
  for (let i = from - 1; i > first; i -= 1) {
    kept += sizes[i] ?? 0;
    keptByPi += sum((said[i] ?? []).map(estimateTokens));
    if (kept > most || keptByPi > KEEP_RECENT_TOKENS) break;
    if (isStart(said[i] ?? [])) from = i;
  }

  const before = said.slice(0, from).flat();
  const startsTurn = said[from]?.some(({ role }) => role === 'user');
  const turn = startsTurn ? -1 : before.findLastIndex(({ role }) => role === 'user');
  preparation.messagesToSummarize = turn < 0 ? before : before.slice(0, turn);
  preparation.turnPrefixMessages = turn < 0 ? [] : before.slice(turn);
  preparation.isSplitTurn = turn >= 0;
  preparation.firstKeptEntryId = entries[from]?.sourceEntry.id ?? preparation.firstKeptEntryId;
}

/** `text` without what is between `head` and `tail`, and how much that is. */
function cutBetween(text: string, head: number, tail: number): string {
  // Not between the two units of one character.
  const from = /[\uD800-\uDBFF]/.test(text.charAt(head - 1)) ? head - 1 : head;
  const to = /[\uDC00-\uDFFF]/.test(text.charAt(tail)) ? tail + 1 : tail;
  return `${text.slice(0, from)}\n[… ${to - from} characters left out …]\n${text.slice(to)}`;
}

/** `messages` with the start and the end of every tool result pi would cut the end off. */
function withEndsOfResults(messages: readonly Message[]): Message[] {
  const half = (RESULT_CHARACTERS - RESULT_NOTE_CHARACTERS) / 2;
  return messages.map((message) => {
    if (message.role !== 'toolResult') return message;
    const text = message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
    if (text.length <= RESULT_CHARACTERS) return message;
    const cut = cutBetween(text, half, text.length - half);
    return { ...message, content: [{ type: 'text', text: cut }] };
  });
}

/** `text` in at most `tokens`: its start and its end, and between them how much is missing. */
function shorten(text: string, tokens: number): string {
  if (tokensOf(text) <= tokens) return text;
  const half = (tokens - CUT_NOTE_TOKENS) / 2;
  let head = 0;
  for (let used = 0; used + weight(text, head) <= half; head += 1) used += weight(text, head);
  let tail = text.length;
  for (let used = 0; used + weight(text, tail - 1) <= half; tail -= 1)
    used += weight(text, tail - 1);
  return cutBetween(text, head, tail);
}

/** The messages as pi writes them for a summary, in at most `room` tokens. `isStart`: no summary
 *  goes before them, so the first says what the conversation is about, and stays. */
function cutTo(
  messages: readonly Message[],
  room: number,
  isStart: boolean,
): { text: string; leftOut: number } {
  const texts = messages
    .map((message) => serializeConversation(convertToLlm([message])))
    .filter((text) => text !== '');
  const sizes = texts.map(tokensOf);
  let most = room;
  while (most > MESSAGE_AT_LEAST_TOKENS && sum(sizes.map((s) => Math.min(s, most))) > room) {
    most = Math.max(most * 0.8, MESSAGE_AT_LEAST_TOKENS);
  }
  const short = texts.map((text) => shorten(text, most));
  const opening = isStart ? short.slice(0, 1) : [];
  let left = room - sum(opening.map(tokensOf));
  let from = short.length;
  while (from > opening.length) {
    left -= tokensOf(short[from - 1] ?? '');
    if (left < 0) break;
    from -= 1;
  }
  const leftOut = from - opening.length;
  const note = [
    '[Note from the platform: this conversation is longer than you can read at once.',
    ...(leftOut > 0 ? [`${leftOut} of its earlier messages are left out here.`] : []),
    'Long messages are cut where they say so. Say in the summary that details were left out.]',
  ].join(' ');
  return { text: [...opening, note, ...short.slice(from)].join('\n\n'), leftOut };
}

/** Whether a compaction failed because its request was too long, by pi's own reading of an error. It
 *  reads a status from the start of the provider's text, before which pi has put what failed. */
function isTooLong(errorMessage: string): boolean {
  const message = errorMessage.replace(/^(?:[A-Z][\w -]* failed: )+/, '');
  return isContextOverflow({ stopReason: 'error', errorMessage: message } as AssistantMessage);
}

/**
 * Registers it: `keepRecent` before what the mode does with a compaction, so that what it has
 * summarized goes through that too (`modes/session-context.ts` takes out what the person may not
 * read), and the returned function's part after it.
 */
export function fitCompactions(pi: ExtensionAPI, mode: string): () => void {
  /** The request last sent. */
  let sent = 0;
  /** The most the next may be, once the model refused one as too long. */
  let refused: { readonly model: Model; readonly most: number } | undefined;
  const mostFor = ({ provider, id }: Model) =>
    refused?.model.provider === provider && refused.model.id === id
      ? refused.most
      : Number.POSITIVE_INFINITY;
  const most = mode === 'worker' ? Number.POSITIVE_INFINITY : MOST_IN_ONE_TURN;
  /** Compactions pi began by itself in this Turn. */
  let inThisTurn = 0;

  pi.on('session_before_compact', (event, ctx) => {
    if (event.reason !== 'manual') {
      inThisTurn += 1;
      if (inThisTurn > most) {
        // Said once: pi asks again before every call.
        if (inThisTurn === most + 1) {
          console.log(`nexttime-${mode} check=compaction_fit result=no_more most=${most}`);
        }
        // Past the line the model sees more of the conversation, which can end such a loop when the
        // line is far below its context window. Past the window the Turn fails, and the next one
        // compacts again.
        return { cancel: true };
      }
    }
    if (!ctx.model) return;
    const { preparation } = event;
    const measured = measure(pi, event, ctx, ctx.model);
    const window = Math.min(measured.window, mostFor(ctx.model));
    const line = Math.min(window, ctx.model.contextWindow - preparation.settings.reserveTokens);
    keepRecent(preparation, ctx, { ...measured, window }, line);
  });
  // Before pi looks whether to compact for the new message.
  pi.on('input', () => {
    inThisTurn = 0;
  });
  pi.on('session_compact', () => {
    refused = undefined;
  });
  pi.on('session_compact_failed', ({ errorMessage }, { model }) => {
    if (model && errorMessage !== undefined && isTooLong(errorMessage)) {
      refused = { model, most: sent * AFTER_REFUSAL };
    }
  });

  return () => {
    pi.on('session_before_compact', (event, ctx) => {
      if (!ctx.model) return;
      const { preparation } = event;
      const messagesToSummarize = withEndsOfResults(preparation.messagesToSummarize);
      const turnPrefixMessages = withEndsOfResults(preparation.turnPrefixMessages);
      preparation.messagesToSummarize = messagesToSummarize;
      preparation.turnPrefixMessages = turnPrefixMessages;
      const { previousSummary = '' } = preparation;
      const { scale, window } = measure(pi, event, ctx, ctx.model);
      const tokens = (messages: readonly Message[], before: string) =>
        tokensOf(before + serializeConversation(convertToLlm([...messages]))) * scale;
      const room = Math.min(
        window - compactionReserveTokens(window) - PROMPT_TOKENS,
        mostFor(ctx.model),
      );
      // Two requests when pi cuts a Turn in its middle.
      sent = Math.max(tokens(messagesToSummarize, previousSummary), tokens(turnPrefixMessages, ''));
      if (sent <= room) return;

      const summaryTokens = tokensOf(previousSummary) * scale;
      const cut = cutTo(
        [...messagesToSummarize, ...turnPrefixMessages],
        Math.max(room * CUT_TO - summaryTokens, room * CUT_TO_AT_LEAST) / scale,
        previousSummary === '',
      );
      console.log(
        `nexttime-${mode} check=compaction_fit result=cut tokens=${Math.round(sent)} room=${Math.round(room)} messages=${messagesToSummarize.length + turnPrefixMessages.length} left_out=${cut.leftOut}`,
      );
      const content = [{ type: 'text' as const, text: cut.text }];
      preparation.messagesToSummarize = [{ role: 'user', content, timestamp: Date.now() }];
      preparation.turnPrefixMessages = [];
      preparation.isSplitTurn = false;
      sent = tokens(preparation.messagesToSummarize, previousSummary);
    });
  };
}
