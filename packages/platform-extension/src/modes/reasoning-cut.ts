import type { ContextEvent, ExtensionAPI, SessionEntry } from '@earendil-works/pi-coding-agent';

/**
 * Leaving out the model's earlier reasoning after a change to the conversation that could not be
 * avoided (legacy 1191).
 *
 * Some models check that the conversation their earlier reasoning was written in is the one they
 * are sent back, system prompt and tools included, and answer 400 when it is not. The platform
 * only ever adds to a conversation (`session-context.ts`), but some changes have no such form: a
 * gate connected or withdrawn changes the tool list, a release or a Skill the system prompt, pi's
 * compaction replaces the older part with a summary, and an image over the budget is left out.
 * Without this, that conversation is refused on every later call: the reasoning that no longer
 * fits is in its history for good.
 *
 * So a call refused for that is made once more without any reasoning, and `session-context.ts`
 * asks for the same when it takes back what the person may no longer read, which the reasoning may
 * repeat. The cut is an entry of the session, so every later request leaves out the same blocks:
 * the prefix changes once and is stable again from then on. What is left out is always everything
 * from the start of the conversation up to the cut — reasoning after a gap is refused as well.
 *
 * Other models have it the other way round: they take their reasoning back as plain text, never
 * check it, and answer 400 when an answer in a request with tools has none. Theirs is blanked, not
 * removed (`withoutReasoning`).
 *
 * The refusal has no code of its own; the sentence below is the one its documentation gives to
 * recognize it by. Nothing here depends on a provider or model name, and nothing happens for a
 * model that does not check.
 */

type Message = ContextEvent['messages'][number];

export const REASONING_CUT_TYPE = 'nexttime-reasoning-cut';
/** `refused`: the model refused the reasoning. `visibility`: the person may read less than when it
 *  was written. `resumed`: the state it was written over ended with the process that kept it
 *  (`live-context.ts`). */
export type ReasoningCutReason = 'refused' | 'visibility' | 'resumed';

const REFUSED_FOR_REASONING = 'The block is bound to a different conversation';

/** Where pi keeps the name of the field a plain-text reasoning came in (`openai-completions`), in
 *  place of a signature; it sends the text back in the same field, unless the text is empty. */
const PLAIN_REASONING_FIELDS: readonly unknown[] = [
  'reasoning_content',
  'reasoning',
  'reasoning_text',
];
const LEFT_OUT = '(reasoning left out)';

function isCut(entry: SessionEntry): boolean {
  return entry.type === 'custom' && entry.customType === REASONING_CUT_TYPE;
}

/** Whether a cut follows the entry at `index`. */
export function reasoningCutAfter(entries: readonly SessionEntry[], index: number): boolean {
  return entries.findLastIndex(isCut) > index;
}

/** Leaves out the reasoning of every answer so far from every later request. */
export function cutReasoning(pi: ExtensionAPI, reason: ReasoningCutReason): void {
  pi.appendEntry(REASONING_CUT_TYPE, { reason });
}

type Answer = Extract<Message, { role: 'assistant' }>;

export function hasReasoning(message: Message): message is Answer {
  return (
    message.role === 'assistant' &&
    // An old session file can hold an answer without a list of blocks.
    Array.isArray(message.content) &&
    message.content.some((block) => block.type === 'thinking' && block.thinking !== LEFT_OUT)
  );
}

function withoutReasoning(answer: Answer): Answer {
  const plain = answer.content.every(
    (block) =>
      block.type !== 'thinking' || PLAIN_REASONING_FIELDS.includes(block.thinkingSignature),
  );
  if (plain) {
    return {
      ...answer,
      content: answer.content.map((block) => {
        if (block.type === 'thinking') return { ...block, thinking: LEFT_OUT };
        // Where an earlier pi kept encrypted reasoning; this one still sends it back.
        if (block.type === 'toolCall') return { ...block, thoughtSignature: undefined };
        return block;
      }),
    };
  }
  return {
    ...answer,
    content: answer.content.filter(({ type }) => type !== 'thinking'),
    // The rest of an answer can name the reasoning it came with (item ids), and is refused
    // without it. pi leaves those names out of the answers of another model.
    model: `${answer.model} ${LEFT_OUT}`,
  };
}

export function withoutAnyReasoning(messages: readonly Message[]): Message[] {
  return messages.map((message) => (hasReasoning(message) ? withoutReasoning(message) : message));
}

/** `messages` as the last cut in `entries` leaves them; the same array when there is none. */
export function afterCut(
  messages: readonly Message[],
  entries: readonly SessionEntry[],
): readonly Message[] {
  const cut = entries.findLastIndex(isCut);
  if (cut < 0) return messages;
  // By the answer's place in the session, not by the clock, which can be set back.
  const before = new Set<number>();
  for (const entry of entries.slice(0, cut)) {
    if (entry.type === 'message' && entry.message.role === 'assistant')
      before.add(entry.message.timestamp);
  }
  const last = messages.findLastIndex(
    (message) => message.role === 'assistant' && before.has(message.timestamp),
  );
  return [...withoutAnyReasoning(messages.slice(0, last + 1)), ...messages.slice(last + 1)];
}

/** Whether the model has answered anything since the last cut; true without one. */
function answeredSinceCut(entries: readonly SessionEntry[]): boolean {
  const cut = entries.findLastIndex(isCut);
  return (
    cut < 0 ||
    entries
      .slice(cut + 1)
      .some(
        (entry) =>
          entry.type === 'message' &&
          entry.message.role === 'assistant' &&
          entry.message.stopReason !== 'error',
      )
  );
}

export function installReasoningCut(
  pi: ExtensionAPI,
  options: { readonly component: string },
): void {
  const prefix = `nexttime-${options.component} check=reasoning_cut`;

  pi.on('context', (event, ctx) => {
    const messages = afterCut(event.messages, ctx.sessionManager.getBranch());
    return messages === event.messages ? undefined : { messages: [...messages] };
  });

  // The last boundary of a run: pi has retried and compacted as it saw fit, and can still go on.
  // (`turn_end` cannot ask for another call after a failed one.)
  pi.on('agent_before_settle', (event, ctx) => {
    if (event.outcome !== 'error') return undefined;
    const refused = event.context.contextEntries.at(-1);
    const answer = refused?.messages.at(-1);
    if (!refused || answer?.role !== 'assistant' || answer.stopReason !== 'error') return undefined;
    const error = answer.errorMessage ?? '';
    if (!/^400\b/.test(error)) return undefined;
    // Once: the call after a cut has none left to take out, so its refusal ends here. Counted as
    // well, since every further one is a paid call with the whole conversation in it.
    const entries = ctx.sessionManager.getBranch();
    if (!answeredSinceCut(entries)) return undefined;
    const sent = event.context.contextMessages.filter((message) => message !== answer);
    if (!afterCut(sent, entries).some(hasReasoning)) return undefined;
    if (!error.includes(REFUSED_FOR_REASONING)) {
      // Another reason, as a rule. When every later call of a Chat ends here, the sentence may
      // have changed.
      console.log(`${prefix} result=not_recognized status=400`);
      return undefined;
    }
    console.log(`${prefix} result=retry`);
    return {
      entries: [
        ...event.entries,
        { type: 'custom', customType: REASONING_CUT_TYPE, data: { reason: 'refused' } },
        { type: 'context_edit', targetId: refused.sourceEntry.id, replacement: null },
      ],
      continue: true,
    };
  });
}
