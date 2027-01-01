import {
  type Segment,
  type TailChecked,
  type TailMark,
  TailMasker,
  tailChecked,
  tailCheckedPlaced,
} from './tail-check.js';

/**
 * substrate/redaction/terminal-codes: text read as a terminal shows it (legacy 1273).
 *
 * A style code (`ESC [ 3 2 m`) is not text: nobody sees it, and the line `ls --color`, a test
 * runner or a log printer writes means what it means without it. The readers know none of this —
 * to them it is characters like any other, the last of them a letter that stands right against the
 * word after it. So a text with codes in it is read twice, as it came and as a terminal shows it,
 * and what either reading hides is hidden: never less than the text read as it came, and never
 * less than the same text written without codes. Text without one is read once, as before.
 *
 * As a terminal shows it, a style, a character set (`tput sgr0` writes one before its style) and
 * the erasing of a line's end are nothing: what stands on either side of them stands together. Any
 * other code of the `CSI` family that ends in a letter sets what follows apart, most of them by
 * moving the cursor (`ESC [ 2 0 G` between two columns): it is read as one space. A terminal title
 * or a link (`OSC`) holds text of its own and stays.
 *
 * `ESC` may be written as an escape of the string or the script the text is in (`\u001b`, `\x1b`,
 * `\033`, `\e`), at any depth: every backslash before it goes with it. Programs that do not pass
 * it on write something in its place (`^[`, `#033`, `ESC`, `␛`, `�`) or nothing, as an attachment's
 * text is kept (`DROPPED_CONTROLS` in application/attachment/units.ts). With nothing left of it
 * only a style is known for one, by its numbers (`[1;32m`), and what erases the line's end right
 * after a style.
 */
/** Above the 35 of a bold text's colour and background of 24 bits each. */
const PARAMETERS_MAX = 64;
const AFTER_ESC = String.raw`(?:\[[0-?]{0,${PARAMETERS_MAX}}[A-Za-z]|[()][0-9AB])`;
/** An `ESC` written as an escape, without its backslashes. */
const WRITTEN_ESC = String.raw`(?:u001[bB]|u\{1[bB]\}|x1[bB]|0?33|[eE]|u241[bB]|u[fF]{3}[dD])`;
/** What is written for an `ESC` not passed on. */
const SHOWN_ESC = String.raw`(?:#033|\^\[|ESC|[\u241b\ufffd])`;
/** A style's numbers, and a style and an erasing that lost their `ESC`. */
const NUMBERS = String.raw`\d{1,3}(?:[;:]\d{1,3}){0,15}`;
const WITHOUT_ESC = String.raw`\[(?:${NUMBERS}m(?:\[[0-2]?K)?|m\[[0-2]?K)`;
const CODE = new RegExp(
  String.raw`(?:\u001b|(?<=\\)${WRITTEN_ESC}|${SHOWN_ESC})${AFTER_ESC}|${WITHOUT_ESC}`,
  'g',
);
/** The start of one, at the end of a text: what comes next may yet make it one, or more of one. */
const CODE_TO_COME = new RegExp(
  `(?:${[
    String.raw`(?:\u001b|\\${WRITTEN_ESC}|${SHOWN_ESC})(?:\[[0-?]{0,${PARAMETERS_MAX}}|[()])?`,
    String.raw`\\(?:u(?:0(?:0(?:1)?)?|\{(?:1[bB]?)?|2(?:41?)?|[fF]{1,3})?|x1?|0?3?)?`,
    String.raw`(?:#(?:03?)?|\^|ES?)`,
    String.raw`\[(?:(?:\d{1,3}[;:]){0,15}\d{0,3}|(?:${NUMBERS})?m(?:\[[0-2]?)?)`,
  ].join('|')})$`,
);
/** Longer than the longest start of one, its first backslash aside. */
const CODE_TO_COME_REACH = PARAMETERS_MAX + 16;

/** A code's place in a text, `[start, end)`, and whether it sets apart what follows it. */
export interface Code {
  readonly start: number;
  readonly end: number;
  readonly apart: boolean;
}

/** Where the backslashes before `at` start, none of them before `from`. */
function backslashesStart(text: string, at: number, from: number): number {
  let start = at;
  while (start > from && text.charAt(start - 1) === '\\') start -= 1;
  return start;
}

/** The codes in `text`, in order. */
export function codesIn(text: string): Code[] {
  const codes: Code[] = [];
  for (const { 0: code, index } of text.matchAll(CODE)) {
    codes.push({
      // `ESC`, `#033` and `^[` stand for themselves: a backslash before one is not theirs.
      start: /^(?:[uxe03]|E(?!S))/.test(code) ? backslashesStart(text, index, 0) : index,
      end: index + code.length,
      apart: /\[[0-?]*[^mK]$/.test(code),
    });
  }
  return codes;
}

/** `text`'s codes as far as what comes next can change none of them, and where that is: before the
 *  start of a code still to come, its length when there is none. */
export function codesSoFar(text: string): { codes: Code[]; to: number } {
  const codes = codesIn(text);
  const last = codes.at(-1);
  // A style without its `ESC` may yet go on; of any other code what comes next takes nothing.
  const from = last === undefined ? 0 : text.charAt(last.start) === '[' ? last.start : last.end;
  const near = Math.max(from, text.length - CODE_TO_COME_REACH);
  const found = CODE_TO_COME.exec(text.slice(near));
  if (found === null) return { codes, to: text.length };
  const to = backslashesStart(text, near + found.index, from);
  return { codes: codes.filter(({ end }) => end <= to), to };
}

/** `text` as a terminal shows it: without `codes`, a space for each that sets apart. */
export function withoutCodes(text: string, codes: readonly Code[]): string {
  let out = '';
  let from = 0;
  for (const { start, end, apart } of codes) {
    out += text.slice(from, start) + (apart ? ' ' : '');
    from = end;
  }
  return out + text.slice(from);
}

/**
 * What a reading of a text without its codes hides, as places in the text with them: a stretch
 * from its first character to its last, the codes between them in it, those on either side of it
 * not. Fed in order, it gives what is final as far as it has come (`limit`).
 */
export class HiddenWithoutCodes {
  /** For each code, the first place in the text without them that it moves on, and the characters
   *  left out up to and with it: for one read as a space, that space is its first character and
   *  the place after it the one it moves (`space`: its length). Those passed are dropped. */
  private codes: { readonly at: number; readonly out: number; readonly space?: number }[] = [];
  private next = 0;
  private leftOut = 0;
  /** What was left out before the place `outTo` got to. */
  private outBefore = 0;
  /** The marks not yet let go. */
  private marks: TailMark[] = [];
  /** Where the last character shown ends, in the text without codes. */
  private shownTo: number;

  constructor(shownTo = 0) {
    this.shownTo = shownTo;
  }

  /** The codes of the next piece, which starts at `from` in the text without codes. */
  pass(codes: readonly Code[], from = 0): void {
    let here = 0;
    for (const { start, end, apart } of codes) {
      const at = from + start - here;
      const out = end - start - (apart ? 1 : 0);
      here += out;
      this.leftOut += out;
      this.codes.push(
        apart ? { at: at + 1, out: this.leftOut, space: end - start } : { at, out: this.leftOut },
      );
    }
  }

  /** What the reading made of the text, as far as it is final. */
  add(segments: readonly Segment[]): void {
    for (const { at, text } of segments) {
      if (at < 0 || text === '') continue;
      if (at > this.shownTo) this.hide(at);
      this.shownTo = at + text.length;
    }
  }

  /** The reading ended, `length` characters read. */
  end(length: number): void {
    if (length > this.shownTo) this.hide(length);
    this.shownTo = length;
  }

  /** Before here, in the text with codes, every mark is final. */
  get limit(): number {
    return this.shownTo + this.outTo(this.shownTo);
  }

  /** The marks that end after `done`, in order. */
  marksFrom(done: number): readonly TailMark[] {
    let gone = 0;
    while (gone < this.marks.length && (this.marks[gone]?.end ?? 0) <= done) gone += 1;
    if (gone > 0) this.marks = this.marks.slice(gone);
    return this.marks;
  }

  private hide(to: number): void {
    const start = this.shownTo + this.outTo(this.shownTo);
    const last = to - 1 + this.outTo(to - 1);
    const code = this.codes[this.next];
    // The whole of a code read as a space, when the stretch ends with it.
    const length = code?.at === to ? (code.space ?? 1) : 1;
    this.marks.push({ start, end: last + length, tail: false });
  }

  /** The characters left out before the one at `at`; asked for places in order. */
  private outTo(at: number): number {
    for (;;) {
      const code = this.codes[this.next];
      if (code === undefined || code.at > at) break;
      this.outBefore = code.out;
      this.next += 1;
    }
    if (this.next > 1024) {
      this.codes = this.codes.slice(this.next);
      this.next = 0;
    }
    return this.outBefore;
  }
}

/** What a reading made of a text, and where each stretch of it comes from. */
export interface PlacedReading {
  readonly segments: readonly Segment[];
  readonly redactedValues: number;
  readonly tails: number;
  readonly tailChars: number;
}

/** `text`, which has `codes`, read by `read` as it came and without them (`withoutCodes`): what either hides is
 *  hidden. A stretch only the second hides counts one value, unless it holds a mask of the first;
 *  the tails are those of the reading that has more. With `tailCheck`, the check reads the result
 *  once more, as it does a reading's own (`composeWithTailCheck` in secret-values.ts): a code left
 *  right after a mask is an unclean close to it, and a second reading would hide it. */
export function readPastCodes(
  text: string,
  codes: readonly Code[],
  read: (text: string) => PlacedReading,
  tailCheck: boolean,
): TailChecked {
  const own = read(text);
  const bareText = withoutCodes(text, codes);
  const bare = read(bareText);
  const hidden = new HiddenWithoutCodes();
  hidden.pass(codes);
  hidden.add(bare.segments);
  hidden.end(bareText.length);
  const masker = new TailMasker();
  masker.add(own.segments);
  const value = masker.compose(text.length, hidden.marksFrom(0)) + masker.finish();
  const again = tailCheck ? tailChecked(value) : undefined;
  return {
    value: again?.value ?? value,
    redactedValues: own.redactedValues + masker.redactedValues + (again?.redactedValues ?? 0),
    tails: Math.max(own.tails, bare.tails) + (again?.tails ?? 0),
    tailChars: Math.max(own.tailChars, bare.tailChars) + (again?.tailChars ?? 0),
  };
}

/** The tail check alone over `text` (`tailChecked`), read past its codes. */
export function tailCheckedPastCodes(text: string): TailChecked {
  const codes = codesIn(text);
  return codes.length === 0
    ? tailChecked(text)
    : readPastCodes(text, codes, tailCheckedPlaced, true);
}
