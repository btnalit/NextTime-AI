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
 * So a call carries only the newest images, and every other image block becomes a text block that
 * says it is no longer shown ({@link IMAGE_LEFT_OUT_TEXT}). Which ones follows from the
 * conversation alone, read from its start: images are carried until the next message's would take
 * them past {@link IMAGE_CONTEXT_BUDGET_CHARS}; then the oldest messages' images go until what is
 * left, the new ones included, is within {@link IMAGE_CONTEXT_KEEP_CHARS}.
 *
 * The room made is more than the new image needs on purpose (legacy 1191). Leaving an image out
 * changes what was already sent, so everything after it is read by the model at full price once
 * instead of from the prefix cache; making room for one image at a time did that with every new
 * image once the budget was reached. An image once left out stays out, so between two such cuts
 * each call repeats the one before it.
 *
 * A message whose own images are more than the budget keeps them in their order (`image 1` first, as
 * the kernel lists them) up to the first that does not fit.
 *
 * The session itself is not changed (pi's `context` result is per call): the images stay in its
 * file, and a call only leaves them out.
 */

type Message = ContextEvent['messages'][number];

/** The most base64 of images one call carries: half of `llm-proxy`'s default request body limit,
 *  the rest for the conversation's text. Five images fitted to the most pi gives one. */
export const IMAGE_CONTEXT_BUDGET_CHARS = 5 * 1024 * 1024;

/** What is left of them when that is passed: three images fitted to the most pi gives one. */
export const IMAGE_CONTEXT_KEEP_CHARS = 3 * 1024 * 1024;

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

/** The images one message carries, by block index. */
interface CarriedImages {
  readonly messageIndex: number;
  readonly blockIndexes: readonly number[];
  readonly chars: number;
}

/**
 * The images of `messages` one call carries (this module's doc comment), the rest left out —
 * `undefined` when all of them go (nothing to change).
 */
export function keepNewestImages(
  messages: readonly Message[],
  budgetChars: number = IMAGE_CONTEXT_BUDGET_CHARS,
  keepChars: number = IMAGE_CONTEXT_KEEP_CHARS,
): KeptImages | undefined {
  let carried: CarriedImages[] = [];
  let keptChars = 0;
  let left = 0;
  /** Per message index, the block indexes left out. */
  const leftOut = new Map<number, Set<number>>();
  const leaveOut = (messageIndex: number, blockIndexes: readonly number[]) => {
    if (blockIndexes.length === 0) return;
    leftOut.set(messageIndex, new Set([...(leftOut.get(messageIndex) ?? []), ...blockIndexes]));
    left += blockIndexes.length;
  };

  messages.forEach((message, messageIndex) => {
    const fitting: number[] = [];
    const over: number[] = [];
    let chars = 0;
    blocksOf(message).forEach((block, blockIndex) => {
      if (!isImageBlock(block)) return;
      if (over.length === 0 && chars + block.data.length <= budgetChars) {
        chars += block.data.length;
        fitting.push(blockIndex);
      } else {
        over.push(blockIndex);
      }
    });
    leaveOut(messageIndex, over);
    if (fitting.length === 0) return;
    // An older image never stays when a newer message could not show all of its own.
    if (over.length > 0 || keptChars + chars > budgetChars) {
      while (carried.length > 0 && (over.length > 0 || keptChars + chars > keepChars)) {
        const [oldest, ...newer] = carried as [CarriedImages, ...CarriedImages[]];
        leaveOut(oldest.messageIndex, oldest.blockIndexes);
        keptChars -= oldest.chars;
        carried = newer;
      }
    }
    carried.push({ messageIndex, blockIndexes: fitting, chars });
    keptChars += chars;
  });
  if (left === 0) return undefined;
  const next = messages.map((message, index) => {
    const out = leftOut.get(index);
    if (out === undefined) return message;
    const content = blocksOf(message).map((block, blockIndex) =>
      out.has(blockIndex) ? { type: 'text', text: IMAGE_LEFT_OUT_TEXT } : block,
    );
    return { ...message, content } as Message;
  });
  const kept = carried.reduce((sum, { blockIndexes }) => sum + blockIndexes.length, 0);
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
