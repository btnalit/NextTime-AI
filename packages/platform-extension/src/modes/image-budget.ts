import type { ContextEvent, ExtensionAPI } from '@earendil-works/pi-coding-agent';

/**
 * How many image bytes one model call carries (C-005 AT3, entry mode).
 *
 * The images a message gives the model (`prompt.images`, fitted by pi to the model's
 * `inputLimits.images.resize`: at most 1 MiB of base64 each, `llm-proxy` `gen-models-json.ts`) stay
 * in the session, and pi sends every one of them again on every later call. Calls go through
 * `llm-proxy`, which refuses a request body over `MAX_REQUEST_BODY_BYTES` (10 MiB unless set): left
 * alone, a conversation would carry more images with each message until every call was refused and
 * the conversation could not go on.
 *
 * So before every call the newest images go, while their base64 stays within
 * {@link IMAGE_CONTEXT_BUDGET_CHARS} — the newest message first, a message's own images in their
 * order (`image 1` first, as the kernel lists them) — and every other image block becomes a text
 * block that says it is no longer shown ({@link IMAGE_LEFT_OUT_TEXT}). The first image that does not
 * fit ends it: every image before it goes too, even one small enough, so the images left out only
 * ever grow as new ones come and each call repeats the last one's prefix up to the newest drop.
 *
 * The session itself is not changed (pi's `context` result is per call): the images stay in its
 * file, and a call only leaves them out. The hook goes after the live context's (`live-context.ts`),
 * which finds its place by the messages as pi keeps them.
 */

type Message = ContextEvent['messages'][number];

/** The most base64 of images one call carries: half of `llm-proxy`'s default request body limit,
 *  the rest for the conversation's text. Five images fitted to the most pi gives one. */
export const IMAGE_CONTEXT_BUDGET_CHARS = 5 * 1024 * 1024;

/** What a left-out image becomes. */
export const IMAGE_LEFT_OUT_TEXT =
  '[An image was here. It is no longer shown to you: the images of this conversation are more than one call carries, so only the newest are. Ask the person to attach it again if you need it.]';

interface ImageBlock {
  readonly type: 'image';
  readonly data: string;
}

function isImageBlock(block: unknown): block is ImageBlock {
  return (
    typeof block === 'object' &&
    block !== null &&
    (block as { type?: unknown }).type === 'image' &&
    typeof (block as { data?: unknown }).data === 'string'
  );
}

function blocksOf(message: Message): readonly unknown[] {
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content : [];
}

export interface KeptImages {
  /** The messages with every left-out image block replaced; a message it left nothing out of is
   *  the same object. */
  readonly messages: Message[];
  readonly kept: number;
  readonly left: number;
  /** Base64 characters of the images kept. */
  readonly keptChars: number;
}

/**
 * The newest images of `messages` within `budgetChars`, the rest left out — `undefined` when every
 * image fits (nothing to change).
 */
export function keepNewestImages(
  messages: readonly Message[],
  budgetChars: number = IMAGE_CONTEXT_BUDGET_CHARS,
): KeptImages | undefined {
  let keptChars = 0;
  let kept = 0;
  let left = 0;
  let full = false;
  /** Per message index, the block indexes left out. */
  const leftOut = new Map<number, Set<number>>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const blocks = blocksOf(messages[index] as Message);
    blocks.forEach((block, blockIndex) => {
      if (!isImageBlock(block)) return;
      if (!full && keptChars + block.data.length <= budgetChars) {
        keptChars += block.data.length;
        kept += 1;
        return;
      }
      full = true;
      left += 1;
      const set = leftOut.get(index) ?? new Set<number>();
      set.add(blockIndex);
      leftOut.set(index, set);
    });
  }
  if (left === 0) return undefined;
  const next = messages.map((message, index) => {
    const out = leftOut.get(index);
    if (out === undefined) return message;
    const content = blocksOf(message).map((block, blockIndex) =>
      out.has(blockIndex) ? { type: 'text', text: IMAGE_LEFT_OUT_TEXT } : block,
    );
    return { ...message, content } as Message;
  });
  return { messages: next, kept, left, keptChars };
}

/** Registers the `context` hook; `component` names the log lines (`nexttime-<component>
 *  check=image_budget …`), written only for a call that left images out. */
export function installImageBudget(
  pi: ExtensionAPI,
  options: { readonly component: string },
): void {
  const prefix = `nexttime-${options.component} check=image_budget`;
  pi.on('context', (event) => {
    const result = keepNewestImages(event.messages);
    if (result === undefined) return undefined;
    console.log(
      `${prefix} result=left_out kept=${result.kept} left=${result.left} kept_chars=${result.keptChars}`,
    );
    return { messages: result.messages };
  });
}
