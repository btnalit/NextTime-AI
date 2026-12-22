import { ATTACHMENT_PARSER_LIMITS, type AttachmentParseFailure } from '@nexttime/shared';

/**
 * Why a file could not be read, as the answer says it (`unreadable` with this reason). Its message
 * is the reason alone: nothing a library said, nothing from the file (I-AP6) — a library's error is
 * caught and replaced by one of these, never passed on.
 */
export class ParseFailure extends Error {
  readonly reason: AttachmentParseFailure;
  constructor(reason: AttachmentParseFailure) {
    super(reason);
    this.name = 'ParseFailure';
    this.reason = reason;
  }
}

export const damaged = (): ParseFailure => new ParseFailure('damaged');
export const overLimit = (): ParseFailure => new ParseFailure('over_limit');

/** The file needs a password to open: never opened, answered `encrypted`. */
export class EncryptedFile extends Error {
  constructor() {
    super('encrypted');
    this.name = 'EncryptedFile';
  }
}

/**
 * The text a file has given so far, against `ATTACHMENT_PARSER_LIMITS.textChars` and `.lines`.
 * Past either the file is `over_limit` — never cut short (design §6.3). One per file; readers count
 * as they go, so a file far past a limit stops early. Each line counts its own `\n`, so a unit's
 * count is at most one more than the protocol schema's (which does not count a final line's
 * missing `\n` twice): the budget is never looser than the schema the kernel checks.
 */
export class TextBudget {
  #chars = 0;
  #lines = 0;
  readonly #maxChars: number;
  readonly #maxLines: number;
  constructor(
    maxChars: number = ATTACHMENT_PARSER_LIMITS.textChars,
    maxLines: number = ATTACHMENT_PARSER_LIMITS.lines,
  ) {
    this.#maxChars = maxChars;
    this.#maxLines = maxLines;
  }

  /** Counts one line of text (no `\n` in it) and the `\n` that ends it. */
  line(text: string): void {
    this.chars(text.length);
    this.newline();
  }

  /** Counts characters of a line not finished yet (a cell, a run of text). */
  chars(count: number): void {
    this.#chars += count;
    if (this.#chars > this.#maxChars) throw overLimit();
  }

  /** Counts text that may hold line breaks: each character, and each `\n` as ending a line. */
  text(text: string): void {
    let breaks = 0;
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) breaks += 1;
    this.chars(text.length - breaks);
    for (let line = 0; line < breaks; line += 1) this.newline();
  }

  /** Counts the `\n` that ends a line whose characters were counted already. */
  newline(): void {
    this.#chars += 1;
    this.#lines += 1;
    if (this.#chars > this.#maxChars || this.#lines > this.#maxLines) throw overLimit();
  }
}

/** `\r\n` and `\r` as `\n`: the answer's text is `\n`-separated (design §6.2), and counted so. */
export function newlinesAsLf(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}

/**
 * A table cell's text on one line (design §8): each line break and tab in it becomes one space, so
 * one row of a table is one line of text and its cells stay in their columns.
 */
export function cellLine(text: string): string {
  return text.replace(/\r\n|[\r\n\t]/g, ' ');
}
