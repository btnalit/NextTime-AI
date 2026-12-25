import { isPendingCardMessage } from './action-card.js';
import { isSameDay } from './format.js';
import { systemStatusLineFromMessage } from './system-status.js';
import { type ToolCallRecord, threadItems } from './tool-call-record.js';
import type { ChatMessage } from './ws-client.js';

/**
 * lib/chat-thread: a chat's persisted messages as the blocks its thread is drawn in (batch 13a,
 * docs/console/chat-design-2026-12-24.md §10.4). A Turn's tool calls stand inside the reply that
 * follows them; what one Turn left behind reads as one reply (its lead — whose it is and when —
 * once); a line marks where a new day begins.
 */

/** A Turn's tool calls, in one run. */
export interface ToolRun {
  /** The first record's sequence — stable while more records of the same Turn arrive. */
  readonly key: number;
  readonly turnId: string | null;
  readonly records: readonly ToolCallRecord[];
}

interface BlockBase {
  readonly key: string;
  /** The day line above this block: the time its first message was sent. */
  readonly newDay: string | null;
  /** The block above belongs to the same Turn's reply: no second lead. */
  readonly continued: boolean;
  /** The last block of its Turn's reply — where what the Turn came to is said. */
  readonly endsTurn: boolean;
}

export type ThreadBlock =
  | (BlockBase & {
      readonly kind: 'message';
      readonly message: ChatMessage;
      /** The tool calls that came right before it, when it is the agent's (a reply, or why there
       *  is none). */
      readonly tools: ToolRun | null;
    })
  /** Tool calls no reply follows. */
  | (BlockBase & { readonly kind: 'tools'; readonly tools: ToolRun });

export interface Thread {
  readonly blocks: readonly ThreadBlock[];
  /** The running Turn's tool calls nothing follows yet: drawn with its live reply. */
  readonly liveTools: ToolRun | null;
}

/** The four system messages that say why a Turn has no (whole) reply. */
export function isReplyFailure(message: ChatMessage): boolean {
  if (message.role !== 'system' || isPendingCardMessage(message)) return false;
  switch (systemStatusLineFromMessage(message)?.variant) {
    case 'model_refused':
    case 'turn_not_started':
    case 'agent_reconnecting':
    case 'model_call_failed':
      return true;
    default:
      return false;
  }
}

function standsInReplysPlace(message: ChatMessage): boolean {
  return message.role === 'assistant' || isReplyFailure(message);
}

export function chatThread(messages: readonly ChatMessage[], runningTurnId: string | null): Thread {
  const blocks: ThreadBlock[] = [];
  const lastOfTurn = new Map<string, number>();
  const sentAt = new Map(messages.map((message) => [message.sequence, message.createdAt]));
  let held: ToolRun | null = null;
  let lastTime: string | null = null;

  function push(
    block:
      | { kind: 'tools'; tools: ToolRun }
      | { kind: 'message'; message: ChatMessage; tools: ToolRun | null },
    sequence: number,
    turnId: string | null,
    inReply: boolean,
  ): void {
    const time = sentAt.get(sequence) ?? null;
    const newDay = time !== null && (lastTime === null || !isSameDay(lastTime, time)) ? time : null;
    if (time !== null) lastTime = time;
    const above = blocks.at(-1);
    const continued =
      inReply &&
      newDay === null &&
      turnId !== null &&
      above !== undefined &&
      replyTurn(above) === turnId;
    if (turnId !== null && (inReply || block.kind === 'tools' || block.message.role === 'user')) {
      lastOfTurn.set(turnId, blocks.length);
    }
    blocks.push({ ...block, key: `${block.kind}-${sequence}`, newDay, continued, endsTurn: false });
  }

  function release(): void {
    if (held === null) return;
    push({ kind: 'tools', tools: held }, held.key, held.turnId, true);
    held = null;
  }

  for (const item of threadItems(messages)) {
    if (item.kind === 'tools') {
      release();
      held = { key: item.key, turnId: item.turnId, records: item.records };
      continue;
    }
    const { message } = item;
    const turnId = message.turnId ?? null;
    const inReply = standsInReplysPlace(message);
    // Said once: `threadItems` keeps a run of one Turn, so only the same Turn's reply takes it.
    const tools: ToolRun | null = inReply && held?.turnId === turnId ? held : null;
    if (tools !== null) held = null;
    else release();
    push({ kind: 'message', message, tools }, tools?.key ?? message.sequence, turnId, inReply);
  }
  const trailing = held as ToolRun | null;
  const live = trailing !== null && runningTurnId !== null && trailing.turnId === runningTurnId;
  if (!live) release();
  for (const [turnId, index] of lastOfTurn) {
    // A Turn that is running has not come to anything yet.
    const block = blocks[index];
    if (block !== undefined && turnId !== runningTurnId)
      blocks[index] = { ...block, endsTurn: true };
  }
  return { blocks, liveTools: live ? trailing : null };
}

/** The Turn whose reply a block is part of, or `null` (a person's message, a card, a notice). */
export function replyTurn(block: ThreadBlock): string | null {
  if (block.kind === 'tools') return block.tools.turnId;
  return standsInReplysPlace(block.message) ? (block.message.turnId ?? null) : null;
}

/** The Turn a block belongs to. */
export function turnOf(block: ThreadBlock): string | null {
  return block.kind === 'tools' ? block.tools.turnId : (block.message.turnId ?? null);
}

/** Turns with exactly one run of tool calls: only there does the Turn's whole time stand beside
 *  the number of calls. */
export function singleToolRunTurns(blocks: readonly ThreadBlock[]): ReadonlySet<string> {
  const seen = new Map<string, number>();
  for (const block of blocks) {
    const turnId = block.tools?.turnId ?? null;
    if (turnId !== null) seen.set(turnId, (seen.get(turnId) ?? 0) + 1);
  }
  return new Set([...seen].filter(([, count]) => count === 1).map(([turnId]) => turnId));
}

/** What of the live text is not in the history yet. The runtime sends a message per stretch of
 *  text, and stores each as it ends, while the live text runs on over the whole Turn: what is
 *  stored already is above, and is not shown a second time. */
export function unstoredText(
  live: string,
  messages: readonly ChatMessage[],
  turnId: string | null,
): string {
  if (turnId === null || live === '') return live;
  let rest = live;
  for (const message of messages) {
    if (message.role !== 'assistant' || message.turnId !== turnId) continue;
    const stored = message.text.trim();
    const from = rest.trimStart();
    // Stored differently from how it streamed (a value replaced in one and not the other): shown
    // twice for a moment rather than cut in the wrong place.
    if (stored === '' || !from.startsWith(stored)) continue;
    rest = from.slice(stored.length);
  }
  return rest.trim() === '' ? '' : rest;
}

/** Everything a Turn's reply is stored as, in order, by the sequence of its last part — where what
 *  can be done with the reply stands. A reply that names no Turn stands for itself. */
export function repliesByLastPart(
  messages: readonly ChatMessage[],
): ReadonlyMap<number, readonly ChatMessage[]> {
  const byTurn = new Map<string, ChatMessage[]>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const key = message.turnId ?? `message-${message.sequence}`;
    const parts = byTurn.get(key);
    if (parts) parts.push(message);
    else byTurn.set(key, [message]);
  }
  return new Map(
    [...byTurn.values()].map((parts) => [parts.at(-1)?.sequence ?? 0, parts] as const),
  );
}

/** The last thing a person sent, and the block where asking it again is offered. */
export interface AskAgain {
  readonly message: ChatMessage;
  readonly blockKey: string;
}

/** Only of the last Turn, once it has ended: at why it has no reply, else at its reply, else at
 *  whatever it left. `null` when it left nothing to stand at, or the last message names no Turn. */
export function askAgainAt(blocks: readonly ThreadBlock[]): AskAgain | null {
  const latestFirst = [...blocks].reverse();
  const sent = latestFirst.find(
    (block) => block.kind === 'message' && block.message.role === 'user',
  );
  if (sent?.kind !== 'message' || !sent.message.turnId) return null;
  const { message } = sent;
  const ofTurn = latestFirst.filter((block) => turnOf(block) === message.turnId);
  const at =
    ofTurn.find((block) => block.kind === 'message' && isReplyFailure(block.message)) ??
    ofTurn.find((block) => block.kind === 'message' && block.message.role === 'assistant') ??
    ofTurn.find((block) => block.endsTurn);
  return at === undefined ? null : { message, blockKey: at.key };
}
