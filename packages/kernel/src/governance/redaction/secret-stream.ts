import {
  AFTER_JSON_ESCAPE,
  FLAG_SEPARATOR,
  NAME_SEPARATOR,
  nameAfterEscape,
} from '../../substrate/redaction/separators.js';
import {
  type Segment,
  SegmentsThrough,
  TailMasker,
  TailReader,
  namesASecretInText,
  textOf,
} from '../../substrate/redaction/tail-check.js';
import {
  type Code,
  HiddenWithoutCodes,
  codesIn,
  codesSoFar,
  withoutCodes,
} from '../../substrate/redaction/terminal-codes.js';
import {
  ESCAPED_JSON_SECRET_PAIR,
  JSON_SECRET_PAIR,
  REDACTED,
  SECRET_VALUE_PATTERNS,
  type Scrubbed,
  type SecretMatch,
  bareValueEndsToCome,
  endsAQuotedValue,
  floorReadSpans,
  namesASecretField,
  namesASecretValue,
  placedSecretValues,
  secretMatches,
} from './secret-values.js';

/**
 * governance/redaction/secret-stream: `scrubSecretValues` for text that arrives in pieces — a
 * Turn's live `textDelta`s. A secret split across two deltas matches in neither, so scrubbing each
 * delta on its own lets a Handle through. Instead the scrubber holds back the end of what it has
 * seen for as long as that end could still be, or become, part of a secret, and emits the rest
 * scrubbed.
 *
 * What is held back is everything from the earliest of:
 *   - the trailing run of characters a secret can be made of (anything but whitespace and CJK
 *     text — so Chinese prose, which has no spaces, is not held back sentence by sentence);
 *   - a `Bearer`/`Basic` scheme word just before that run (its value is the next token);
 *   - on the last line, a secret's name whose separator or value has not all arrived, spaces
 *     included (`token `, `password : `, `"api key" `, `--password `, `NAME="a b`,
 *     `"api_key": "x y`). The quote that opens such a value is found from the separator before
 *     it, never by pairing quotes up: a stray `"` or an apostrophe earlier on the line would
 *     pair them wrong;
 *   - the last `"` on the last line, while what follows it can still become a JSON key (128
 *     characters, no backslash) — unless it closes a secret's JSON pair;
 *   - a `-----BEGIN` with no `-----END` after it;
 *   - any match of a secret pattern that crosses that point or reaches the end of the text (it may
 *     still grow — a `NAME=value` whose value goes on in the next delta) — of v0.70.0's patterns
 *     too, which every text is read with as well (`floorReadSpans`; legacy 939);
 *   - a `,`, `;`, `&` or `|` before the next pair whose value opens with, or may yet open with, a
 *     secret's key (`token=x,password: "api_key": …`): a bare value ends there or reads on past
 *     it as that key decides.
 * A text with terminal codes in it is held by what either of its two readings holds
 * (`ReadingPastCodes`), and the start of a code still to come is held as well.
 * The text before that point holds only whole matches, so scrubbing it on its own gives what
 * scrubbing the whole text would: the concatenated output equals `scrubSecretValues` of the whole
 * text. The unit test checks this for every pattern, separator and quoting, split in two at every
 * offset, in three at every pair of offsets, and in random pieces. The exception is a secret with
 * CJK characters inside it, which is not held back across them.
 *
 * Bounded: at most `STREAM_HOLD_MAX_CHARS` are held. Past it the held text is dropped — one
 * `[redacted]` is emitted in its place, and that piece says it `paused` (legacy 162) — and nothing
 * more is streamed until the next flush: the stored message replaces the streamed text when it
 * arrives, so nothing is lost but liveness. A
 * piece is taken in slices of at most `PIECE_SLICE_CHARS`, so the work per call stays linear in
 * the piece whatever its size. Each piece rescans what is held, so many tiny deltas cost the held
 * length each — 200 KB of adversarial text in 8-character deltas takes a few hundred ms.
 */

/** The most a stream holds back while waiting to see whether its end is a secret — above a PEM
 *  RSA-4096 private key (~3.3k characters) and a Handle. */
export const STREAM_HOLD_MAX_CHARS = 4_096;
const PIECE_SLICE_CHARS = 16_384;

/** Whitespace, or CJK text and full-width punctuation — characters no secret pattern needs to see
 *  across (a secret's characters are base64, hex and ASCII punctuation). */
const BREAKS_A_SECRET_RUN = /[\s\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;

/** `Bearer` or `Basic` where its rule in `secret-values.ts` starts one, at the end of a slice of
 *  `SCHEME_WORD_REACH` characters: the word, and the longest escape before it (`\u000a`). */
const SCHEME_WORD_BEFORE = new RegExp(
  String.raw`(?:^|(?<=[^A-Za-z0-9_])|${AFTER_JSON_ESCAPE})(bearer|basic)$`,
  'i',
);
const SCHEME_WORD_REACH = 12;

/** A name at the end of a short slice, with as much of a separator as has arrived: `password`
 *  followed by `: `, `=`, ` ` (a `--flag`'s separator, or the space before a `:` or `=` still to
 *  come), or ` = `. */
const NAME_AND_SEPARATOR_AT_END = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])(--)?([A-Za-z][A-Za-z0-9_.-]{0,63})(["']?)(${NAME_SEPARATOR}|[ \t]{1,8})$`,
);
/** What the `--flag` and env-line rules of `secret-values.ts` take for a name where the one above
 *  does not, with what they read as its separator: a flag after `.`, `_` or a quote
 *  (`say "hi".--password …`), and an env name of up to 128 characters, after `.` or `-` too
 *  (`"hi".API_TOKEN=…`). Each as the rule's own boundary has it — or the value it hides streamed
 *  out before it was whole (legacy 925). */
const FLAG_AND_SEPARATOR_AT_END = new RegExp(
  String.raw`(?<![A-Za-z0-9-])--([A-Za-z][A-Za-z0-9-]{0,63})${FLAG_SEPARATOR}$`,
);
const ENV_NAME_AND_EQUALS_AT_END = /(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]{0,127})=$/;
/** A quoted JSON key at the end of a short slice, with as much of its colon as has arrived:
 *  `"api key"`, `"api key" `, `"api key": `. */
const JSON_KEY_AND_COLON_AT_END = /"([^"\\\r\n]{1,128})"[ \t]{0,8}(?::[ \t]{0,8})?$/;
/** The same, of JSON text written inside one more string (`ESCAPED_JSON_SECRET_PAIR`), whose
 *  separator may be `=` as well: `\"api key\"`, `\"api key\": `, `\"Password\" = `. */
const ESCAPED_JSON_KEY_AND_COLON_AT_END = /\\"([^"\\\r\n]{1,128})\\"[ \t]{0,8}(?:[:=][ \t]{0,8})?$/;
/** The longest JSON key the JSON pattern matches (`[^"\\\r\n]{1,128}`). */
const JSON_KEY_MAX_CHARS = 128;

/** Where in `before` — the line up to a value that has not arrived or ended — a secret's name
 *  starts, or `undefined` when what precedes names no secret. A name whose separator has not
 *  arrived yet counts: `token ` may still become `token = value`. */
function secretNameStart(before: string): number | undefined {
  const slice = before.slice(-160);
  const offset = before.length - slice.length;
  const jsonKey =
    JSON_KEY_AND_COLON_AT_END.exec(slice) ?? ESCAPED_JSON_KEY_AND_COLON_AT_END.exec(slice);
  if (jsonKey?.[1] !== undefined && namesASecretField(jsonKey[1])) {
    return offset + jsonKey.index;
  }
  const named = NAME_AND_SEPARATOR_AT_END.exec(slice);
  const name = named?.[2];
  if (named !== null && name !== undefined) {
    const own = named[1] === undefined ? nameAfterEscape(slice, named.index, name) : undefined;
    if (namesASecretInText(name) || (own !== undefined && namesASecretInText(own)))
      return offset + named.index;
  }
  for (const pattern of [FLAG_AND_SEPARATOR_AT_END, ENV_NAME_AND_EQUALS_AT_END]) {
    const at = pattern.exec(slice);
    if (at?.[1] !== undefined && namesASecretValue(at[1])) return offset + at.index;
  }
  return undefined;
}

/** Whether `text` — what follows the last `"` on the last line — can still turn out to be a JSON
 *  key (`"client secret": …` names a secret only once the key is closed, and its words may arrive
 *  in separate deltas). Any `"` can open one — quote parity is no guide in prose — except the `"`
 *  that closes a secret's JSON pair, which that pair has taken. No backslash in it, but at its
 *  end: the `\` of the `\"` that closes a key of JSON text written inside a string
 *  (`\"client secret\"`) may arrive before its quote. */
function couldBeJsonKey(text: string): boolean {
  return (
    text.length <= JSON_KEY_MAX_CHARS &&
    !/[\\\r]/.test(text.slice(0, text.length - backslashesBefore(text, text.length)))
  );
}

/** Where on `line` a value whose closing quote has not arrived could start:
 *   - after the last `"` (a quoted value in `name="…"`, `--flag "…"`, which knows no escapes);
 *   - the last `"` no backslash escapes (a JSON string);
 *   - the last `'`;
 *   - the backslashes before the last `"` they escape: a quoted value written inside a string,
 *     `API_TOKEN=\"…\"` or `API_TOKEN=\\\"…\\\"`, which the same run closes;
 *   - the last `\"` that opens a string of JSON text written inside one more, `\"api_key\": \"…`
 *     (a quote of that string's own text is written `\\\"`; review #501 on #1575);
 *   - the backslashes that end the line, the quote of such a value still to come.
 *  No quote parity: which quote opens a value is up to the separator before it, so a stray quote
 *  in prose earlier on the line must not hide one. */
function openValueStarts(line: string): number[] {
  let unescaped = line.lastIndexOf('"');
  while (unescaped > 0 && backslashesBefore(line, unescaped) % 2 === 1)
    unescaped = line.lastIndexOf('"', unescaped - 1);
  let escapedString = line.lastIndexOf('"');
  while (escapedString > 0 && backslashesBefore(line, escapedString) % 4 !== 1)
    escapedString = line.lastIndexOf('"', escapedString - 1);
  const escaped = line.lastIndexOf('\\"') + 1;
  const trailing = backslashesBefore(line, line.length);
  return [
    line.lastIndexOf('"'),
    unescaped,
    line.lastIndexOf("'"),
    escaped > 0 ? escaped - backslashesBefore(line, escaped) : -1,
    escapedString > 0 ? escapedString - 1 : -1,
    trailing > 0 ? line.length - trailing : -1,
  ].filter((at) => at !== -1);
}

/** How many backslashes stand right before `index`. */
function backslashesBefore(text: string, index: number): number {
  let backslashes = 0;
  while (index - backslashes > 0 && text.charAt(index - backslashes - 1) === '\\') backslashes += 1;
  return backslashes;
}

/** A `"` and the blanks after it, as far as `NOT_A_KEYS_QUOTE` looks for a `:` or `=`. */
const BLANKS_AFTER_A_QUOTE = /"[ \t]{1,8}$/;

const isQuote = (char: string): boolean => char === '"' || char === "'";

/** Where, in `raw` before `cut`, text starts that is written right against a quote before it,
 *  where how a `"…"` or `'…'` value closed by that quote reads turns on what comes at the cut or
 *  after it; `-1` where none does. Such a value reads on past its quote as the rest of its word
 *  (`restOfTheWord` in `secret-values.ts`), unless that rest is text up to another quote with a
 *  `:` or `=` after it, a key's (`token="x"x,passwordx": …`), which the text before the cut would
 *  not see: the cut falls in that text, or after its quote and up to eight blanks while what
 *  comes is the `:` or `=` or nothing yet (a `'`'s: `safeCut` holds the blanks after a `"` itself,
 *  and the cut is then right after that quote). In that text, it is never right before the blank
 *  that ends it: a cut falls after the last blank, or where a match, a name, a quote or a run of
 *  backslashes starts (review #493 on #1597). Linear: it reads back over one word. */
function wordToComeAt(raw: string, cut: number): number {
  const next = raw.charAt(cut);
  let end = cut;
  while (end > 0 && cut - end < 8 && (raw.charAt(end - 1) === ' ' || raw.charAt(end - 1) === '\t'))
    end -= 1;
  const afterItsQuote = isQuote(raw.charAt(end - 1));
  if (afterItsQuote ? next !== ':' && next !== '=' && next !== '' : end < cut) return -1;
  let at = afterItsQuote ? end - 1 : end;
  while (at > 0 && !/[\s'"]/.test(raw.charAt(at - 1))) at -= 1;
  // After its quote, `at` is before `end`; in that text, only where some of it came before the cut.
  return isQuote(raw.charAt(at - 1)) && at < end ? at : -1;
}

/** Blanks, or nothing: what may stand between a value still open and a pair read as inside it. */
const BLANKS_ONLY = /^[ \t]*$/;

/** Where the text that is safe to emit ends — everything from here on is held back. `raw` is read
 *  on its own, as `placedBefore` and `flush` read what is cut from it, not after the last
 *  characters emitted. Those are the text as it came, and right after a value another rule hid, the
 *  whole text reads what follows as after the mask, not after the value's last characters
 *  (`<ntk key>api_key=a\\,-----BEGIN x`): read after them, as eight of them were until review #493
 *  on #1619, the name was no name there, the tail check hid the rest of the line, and stream and
 *  whole text differed at almost every cut. Elsewhere a cut falls after a blank or a CJK character,
 *  or where a match, a secret's name, a quote, a run of backslashes or a `-----BEGIN` starts. */
function safeCut(raw: string): number {
  let cut = raw.length;
  while (cut > 0 && !BREAKS_A_SECRET_RUN.test(raw.charAt(cut - 1))) cut -= 1;

  let beforeSpace = cut;
  while (beforeSpace > 0 && /\s/.test(raw.charAt(beforeSpace - 1))) beforeSpace -= 1;
  if (beforeSpace < cut) {
    const scheme = SCHEME_WORD_BEFORE.exec(
      raw.slice(Math.max(0, beforeSpace - SCHEME_WORD_REACH), beforeSpace),
    );
    if (scheme?.[1] !== undefined) cut = beforeSpace - scheme[1].length;
  }

  // On the last line: a secret's name whose separator or value has not arrived, or whose quoted
  // value has not been closed; and a quoted string that may still turn out to be a JSON key.
  const lineFrom = raw.lastIndexOf('\n') + 1;
  const line = raw.slice(lineFrom);
  for (const valueAt of [...openValueStarts(line), line.length]) {
    const nameAt = secretNameStart(line.slice(0, valueAt));
    if (nameAt !== undefined) cut = Math.min(cut, lineFrom + nameAt);
  }
  const lastQuote = line.lastIndexOf('"');
  if (
    lastQuote !== -1 &&
    couldBeJsonKey(line.slice(lastQuote + 1)) &&
    ![JSON_SECRET_PAIR, ESCAPED_JSON_SECRET_PAIR].some((pair) =>
      secretMatches(pair, line).some(({ end }) => end === lastQuote + 1),
    )
  ) {
    cut = Math.min(cut, lineFrom + lastQuote);
  }

  const begin = raw.lastIndexOf('-----BEGIN');
  if (begin !== -1 && raw.indexOf('-----END', begin) === -1) cut = Math.min(cut, begin);

  // What the value rules read does not turn on the cut: read once, not again each time the cut
  // moves back (review #493 on #1593: a line of JSON members, each settled at the next key, moved
  // it back one member at a time, and read the whole text again each time).
  const spans: readonly Pick<SecretMatch, 'start' | 'end' | 'open' | 'settledAt'>[] = [
    ...SECRET_VALUE_PATTERNS.flatMap((valuePattern) => secretMatches(valuePattern, raw)),
    ...bareValueEndsToCome(raw),
    // And v0.70.0's, which every text is read with as well (legacy 939).
    ...floorReadSpans(raw),
  ];
  for (let moved = true; moved; ) {
    moved = false;
    // Never right after a backslash: what it escapes would be read apart from it (`\\\\\"[redacted]`
    // cut after two of its backslashes reads as a bare value of two; review #501 on #1575).
    const backslashes = backslashesBefore(raw, cut);
    if (backslashes > 0) {
      cut -= backslashes;
      moved = true;
    }
    // Nor in the blanks right after a `"`: whether it closes a value may turn on a `:` or `=` after
    // them (`"api_key" : `, `"api_key" = `), which the text before the cut would not see, and which
    // may not have come yet (#493 on #1581, #501 on 05f9be71). The quote is held with them — only
    // while what comes right after the cut is that `:` or `=` or nothing yet (no cut falls inside
    // a run of blanks): once something else has come, the quote's reading is settled, and of a
    // run of `" " "` only the last is held, not each in turn back to the start (#493 on
    // e301108f). Since stage 1b this hold changes no output: the tail check in the stream settles
    // the quote's reading (taking it out passed the acceptance run, and a probe of 34,560 rows at
    // every cut). It stays for stage 3's coverage check before it goes (review #493 on #1631).
    const blanks = BLANKS_AFTER_A_QUOTE.exec(raw.slice(Math.max(0, cut - 9), cut));
    const next = raw.charAt(cut);
    if (blanks !== null && (next === ':' || next === '=' || next === '')) {
      cut -= blanks[0].length;
      moved = true;
    }
    const word = wordToComeAt(raw, cut);
    // Nor inside a match, nor where a bare value would end before the next pair that the whole
    // text reads on past, its value opening with a secret's key (`bareValueEndsToCome`). Nor after
    // a match whose quoted value is still open, blanks alone after it: what comes next may be a
    // pair the whole text reads as inside that value (`open`; legacy 934). The name before that
    // value holds it as well, where this file reads one (`secretNameStart`); this holds it as the
    // value rules read it, whatever name they took (review #501 on #1591). Nor before where the
    // text read past a match to settle how it reads ends, or where that read reached the end:
    // a JSON string closed short of a pair in it, as JSON goes on to the next key (`settledAt`;
    // review #501 on #1593). Nor after a match whose value its quote closes, in text right
    // against that quote or after it and another quote, while what comes may still be of it or
    // a key's `:` or `=`: whether the value reads on as the rest of its word turns on it
    // (`wordToComeAt`; legacy 937).
    for (const { start, end, open, settledAt } of spans) {
      if (
        start < cut &&
        (end > cut ||
          end === word ||
          end === raw.length ||
          (open === true && BLANKS_ONLY.test(raw.slice(end, cut))) ||
          (settledAt !== undefined && (settledAt > cut || settledAt === raw.length)))
      ) {
        cut = start;
        moved = true;
      }
    }
  }
  return cut;
}

/** `text` up to `cut`, read by the value rules as the whole text reads it, with where each stretch
 *  of what they made of it comes from (`placedSecretValues`). Cut right after a `"`, the text
 *  before reads as if it ended at that quote, where any `"` closes a `"…"` value with escaped
 *  quotes in it; in the whole text what follows may keep it from closing one (`password="a\"b"` of
 *  `password="a\"b":c`, of `… "api_key" : …`; #493, #501 on #1579). So it is read with a character
 *  that keeps the quote from closing one, as what follows does, and the character is taken off
 *  again — unless a value took it in (one opened by that quote, or a bare one that ends with an
 *  escaped quote), when the text is read on its own. */
function placedBefore(text: string, cut: number): Placed {
  if (text.charAt(cut - 1) !== '"' || endsAQuotedValue(text.slice(cut, cut + 10))) {
    return placedSecretValues(text.slice(0, cut));
  }
  const read = placedSecretValues(`${text.slice(0, cut)}${KEEPS_A_QUOTE_OPEN}`);
  const last = read.segments.at(-1);
  if (
    read.value.endsWith(KEEPS_A_QUOTE_OPEN) &&
    last !== undefined &&
    last.at >= 0 &&
    last.at + last.text.length === cut + 1
  ) {
    const segments = read.segments.slice(0, -1);
    if (last.text.length > 1) segments.push({ at: last.at, text: last.text.slice(0, -1) });
    return { value: read.value.slice(0, -1), redactedValues: read.redactedValues, segments };
  }
  return placedSecretValues(text.slice(0, cut));
}
type Placed = ReturnType<typeof placedSecretValues>;

/** A character no value ends with once hidden, that `endsAQuotedValue` refuses, and that no word
 *  starts with after a value's closing quote (`restOfTheWord` in `secret-values.ts`): a backtick.
 *  An `x` was read as that word, where the quote closes a `"…"` value with escaped quotes in it
 *  (`password="a\"b"x`; legacy 948): hidden with it, the text was read on its own, where the
 *  quote closed that value, and more was hidden than the whole text hides. */
const KEEPS_A_QUOTE_OPEN = '`';

/** What `push` emits: scrubbed text, and whether the stream paused with it. Its `redactedTails`
 *  and `redactedTailChars` count as a whole text's do, but each when it is known: a tail when it
 *  starts, the characters it hid when its line ends — often in a later piece, and the one may be
 *  present without the other. */
export interface StreamPiece extends Scrubbed<string> {
  /** Legacy 162: this piece took the scrubber past its bound — it ends with the one `[redacted]`
   *  that stands for what was held and dropped, and nothing more is emitted until `flush`. Absent
   *  on every other piece, a value scrubbed at the end of one included. */
  readonly paused?: true;
}

export interface SecretStreamScrubber {
  /** Takes the next piece of text; returns the scrubbed text now safe to emit — often `''`. */
  push(piece: string): StreamPiece;
  /** The text ended: returns what was held back, scrubbed. The scrubber starts over afterwards. */
  flush(): Scrubbed<string>;
}

/** What a stream's reading has counted since the last flush. */
interface Counts {
  readonly values: number;
  readonly tails: number;
  readonly tailChars: number;
}

/** The tail check's reading of a text already composed, as it comes: what it hides there is hidden
 *  too. Places count in that text. */
class TailStage {
  private reader = new TailReader();
  private masker = new TailMasker();
  private length = 0;

  fork(): TailStage {
    const fork: TailStage = Object.assign(new TailStage(), this);
    fork.reader = this.reader.fork();
    fork.masker = this.masker.fork();
    return fork;
  }

  get holding(): number {
    return this.masker.held;
  }

  get counts(): Counts {
    const { tails, tailChars } = this.reader;
    return { values: this.masker.redactedValues, tails, tailChars };
  }

  /** Reads `text`, which was given out before this stage began: nothing in it is hidden here. */
  passed(text: string): void {
    this.reader.push(text);
    this.length += text.length;
  }

  /** `text`, then, with `ended`, the end: what is final. */
  take(text: string, ended: boolean): Segment[] {
    const { reader, masker } = this;
    if (text !== '') {
      reader.push(text);
      masker.add([{ at: this.length, text }]);
      this.length += text.length;
    }
    if (ended) reader.end();
    const out = masker.composePlaced(
      ended ? Number.POSITIVE_INFINITY : reader.safe,
      reader.marksFrom(masker.done),
    );
    if (ended) out.push(...masker.finishPlaced());
    return out;
  }
}

/**
 * One reading of a stream. It composes as a whole text does
 * (`docs/redaction-boundary-design-2026-11-27.md` §4.3), in steps that each hold what they cannot
 * settle yet:
 *   1. the value rules read the text up to `safeCut` — what they made of it, placed in the text
 *      (`placedBefore`);
 *   2. the tail check reads the text as it came (`TailReader`, its line's state carried across
 *      pieces), and what it hides is hidden in what the rules kept, as far as its marks are final
 *      (`TailMasker`);
 *   3. the check reads that composed text once more, as a whole text's second reading does.
 * What it gives is final, each stretch with where it comes from in the text (`Segment`).
 */
class StreamReading {
  private held = '';
  /** Where `held` starts in the text. */
  private heldAt = 0;
  private ruleValues = 0;
  private reader = new TailReader();
  private masker = new TailMasker();
  /** The composed text, placed in the text. */
  private first = new SegmentsThrough();
  private again = new TailStage();
  /** Where the last character of the text given out ends. */
  shownTo = 0;
  /** What was given out of the current line. */
  line = '';

  /** As it stands, to go on from here apart from this one. */
  fork(): StreamReading {
    const fork: StreamReading = Object.assign(new StreamReading(), this);
    fork.reader = this.reader.fork();
    fork.masker = this.masker.fork();
    fork.first = this.first.fork();
    fork.again = this.again.fork();
    return fork;
  }

  /** How many characters have come. */
  get length(): number {
    return this.heldAt + this.held.length;
  }

  /** The characters held back. */
  get holding(): number {
    return this.held.length + this.masker.held + this.again.holding;
  }

  get counts(): Counts {
    const again = this.again.counts;
    return {
      values: this.ruleValues + this.masker.redactedValues + again.values,
      tails: this.reader.tails + again.tails,
      tailChars: this.reader.tailChars + again.tailChars,
    };
  }

  take(slice: string): Segment[] {
    this.held += slice;
    this.reader.push(slice);
    const cut = safeCut(this.held);
    if (cut > 0) {
      this.place(placedBefore(this.held, cut));
      this.held = this.held.slice(cut);
      this.heldAt += cut;
    }
    return this.composeTo(false);
  }

  /** The text ended: what was held back. */
  end(): Segment[] {
    this.place(placedSecretValues(this.held));
    this.heldAt += this.held.length;
    this.held = '';
    return this.composeTo(true);
  }

  /** The rules' reading of the start of `held`, handed to the masker. */
  private place(read: Placed): void {
    this.masker.add(
      read.segments.map((segment) =>
        segment.at < 0 ? segment : { at: this.heldAt + segment.at, text: segment.text },
      ),
    );
    this.ruleValues += read.redactedValues;
  }

  /** What is final of the composition. */
  private composeTo(ended: boolean): Segment[] {
    const { reader, masker, first, again } = this;
    if (ended) reader.end();
    const composed = masker.composePlaced(
      ended ? Number.POSITIVE_INFINITY : reader.safe,
      reader.marksFrom(masker.done),
    );
    if (ended) composed.push(...masker.finishPlaced());
    first.add(composed);
    const out = first.through(again.take(textOf(composed), ended));
    for (const { at, text } of out) {
      if (at >= 0) this.shownTo = at + text.length;
      const lineAt = text.lastIndexOf('\n') + 1;
      this.line = lineAt === 0 ? this.line + text : text.slice(lineAt);
    }
    return out;
  }
}

/**
 * A stream read as it came and, from its first terminal code on, without its codes as well: what
 * either reading hides is hidden, as in a whole text (`readPastCodes` in
 * substrate/redaction/terminal-codes.ts). Until that code the two are one reading.
 */
class ReadingPastCodes {
  private readonly own: StreamReading;
  private readonly bare: StreamReading;
  private readonly hidden: HiddenWithoutCodes;
  private readonly masker = new TailMasker();
  private readonly again = new TailStage();

  constructor(own: StreamReading) {
    this.own = own;
    this.bare = own.fork();
    this.hidden = new HiddenWithoutCodes(own.shownTo);
    this.again.passed(own.line);
  }

  get holding(): number {
    return Math.max(this.own.holding, this.bare.holding) + this.masker.held + this.again.holding;
  }

  get counts(): Counts {
    const own = this.own.counts;
    const bare = this.bare.counts;
    const again = this.again.counts;
    return {
      values: own.values + this.masker.redactedValues + again.values,
      tails: Math.max(own.tails, bare.tails) + again.tails,
      tailChars: Math.max(own.tailChars, bare.tailChars) + again.tailChars,
    };
  }

  take(slice: string, codes: readonly Code[]): Segment[] {
    this.hidden.pass(codes, this.bare.length);
    this.masker.add(this.own.take(slice));
    this.hidden.add(this.bare.take(withoutCodes(slice, codes)));
    return this.again.take(textOf(this.compose(this.hidden.limit)), false);
  }

  end(): Segment[] {
    this.masker.add(this.own.end());
    this.hidden.add(this.bare.end());
    this.hidden.end(this.bare.length);
    const last = [...this.compose(Number.POSITIVE_INFINITY), ...this.masker.finishPlaced()];
    return this.again.take(textOf(last), true);
  }

  private compose(limit: number): Segment[] {
    return this.masker.composePlaced(limit, this.hidden.marksFrom(this.masker.done));
  }
}

/**
 * A stream's pieces, read (`StreamReading`; `ReadingPastCodes` once one holds a terminal code). The
 * start of what may yet be such a code is held back, and read with what comes next. What all of it
 * holds together is bounded by `STREAM_HOLD_MAX_CHARS`: past it, what is final is emitted, then one
 * `[redacted]`, and the stream pauses.
 */
export function createSecretStreamScrubber(): SecretStreamScrubber {
  const nothing: Counts = { values: 0, tails: 0, tailChars: 0 };
  let reading: StreamReading | ReadingPastCodes = new StreamReading();
  /** The start of a code, perhaps. */
  let toCome = '';
  let dropping = false;
  /** What the pieces so far said. */
  let before = nothing;

  /** `value`, with the counts read since the last piece. */
  function said(value: string, extraValues = 0): StreamPiece {
    const counts = reading.counts;
    const piece: StreamPiece = {
      value,
      redactedValues: counts.values + extraValues - before.values,
    };
    const newTails = counts.tails - before.tails;
    const newChars = counts.tailChars - before.tailChars;
    before = counts;
    return newTails > 0 || newChars > 0
      ? { ...piece, redactedTails: newTails, redactedTailChars: newChars }
      : piece;
  }

  /** `text`, with all the codes in it. */
  function read(text: string, codes: readonly Code[]): Segment[] {
    if (reading instanceof StreamReading) {
      if (codes.length === 0) return reading.take(text);
      reading = new ReadingPastCodes(reading);
    }
    return reading.take(text, codes);
  }

  function take(slice: string): StreamPiece {
    const text = toCome + slice;
    const { codes, to } = codesSoFar(text);
    toCome = text.slice(to);
    const out = textOf(read(text.slice(0, to), codes));
    if (reading.holding + toCome.length > STREAM_HOLD_MAX_CHARS) {
      const piece = said(out + REDACTED, 1);
      restart();
      dropping = true;
      return piece;
    }
    return said(out);
  }

  function restart(): void {
    reading = new StreamReading();
    toCome = '';
    before = nothing;
  }

  return {
    push(piece) {
      const wasDropping = dropping;
      let value = '';
      let redactedValues = 0;
      let redactedTails = 0;
      let redactedTailChars = 0;
      for (let at = 0; at < piece.length && !dropping; at += PIECE_SLICE_CHARS) {
        const out = take(piece.slice(at, at + PIECE_SLICE_CHARS));
        value += out.value;
        redactedValues += out.redactedValues;
        redactedTails += out.redactedTails ?? 0;
        redactedTailChars += out.redactedTailChars ?? 0;
      }
      const tails =
        redactedTails > 0 || redactedTailChars > 0 ? { redactedTails, redactedTailChars } : {};
      return dropping && !wasDropping
        ? { value, redactedValues, ...tails, paused: true }
        : { value, redactedValues, ...tails };
    },
    flush() {
      let out: StreamPiece = { value: '', redactedValues: 0 };
      if (!dropping) {
        const last = toCome === '' ? [] : read(toCome, codesIn(toCome));
        out = said(textOf([...last, ...reading.end()]));
      }
      restart();
      dropping = false;
      return out;
    },
  };
}
