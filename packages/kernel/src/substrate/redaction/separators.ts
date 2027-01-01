/**
 * substrate/redaction/separators: what stands between a secret's name and its value, written once
 * (redaction boundary design §4.2). The value rules of secret-values.ts, the tail check and the
 * stream's held names each wrote their own, and where they differed or were all too narrow the
 * value showed: a `--flag` with blanks before its `=` (`--token = <密钥>`), or with `:` after it
 * (`--token: <密钥>`), read the `=` or `:` as its value. Each reader builds its patterns from
 * these, so a way to write a separator is read by all of them or by none. So too what stands before
 * the name, where that is an escape of the string it is written in (`AFTER_JSON_ESCAPE`).
 */

/** How many blanks may stand on either side of the sign. */
export const BLANKS_MAX = 8;

/** Up to `BLANKS_MAX` blanks. */
export const BLANKS = String.raw`[ \t]{0,${BLANKS_MAX}}`;

/** The sign between a name and its value: `=>` (PHP, Ruby), `:=` (Go, Make), `:` or `=`. The
 *  longer ones first: `token=>x`'s value is `x`, not `>x`. Each starts with `:` or `=`, so text
 *  that ends partway through one ends with one of those. */
export const ASSIGN = String.raw`(?:=>|:=|[:=])`;

/** A name's separator: blanks, the sign, blanks (`token=`, `password: `, `api_key = `,
 *  `'token' => `). */
export const NAME_SEPARATOR = `${BLANKS}${ASSIGN}${BLANKS}`;

/** A `--flag`'s separator: a name's, or blanks alone, the command line's way (`--token x`). A
 *  name's first: `--token = x`'s value is `x`, not `=`. */
export const FLAG_SEPARATOR = String.raw`(?:${NAME_SEPARATOR}|[ \t]{1,${BLANKS_MAX}})`;

/**
 * What, written just before a secret or its name, stands for a character the text was encoded from
 * rather than ending a word, though it ends in a letter or a digit: a JSON string escape (`\n`,
 * `\t`, `\r`, `\b`, `\f`, `\u4e2d`). A tool's result is JSON text, so a secret alone on its line
 * of output (`cat` of a file holding only a key) reaches a scrub as `…\nntk_…` or `…\neyJ…`;
 * Python's `json.dumps` writes Chinese as `\uXXXX`, so `密钥：` before it becomes `…\uff1a`. Review
 * #493 and #501 on #1571. Every rule that starts where a word or a run of a secret's characters
 * starts takes it as a start too (legacy 1016: some did not), and so do the tail check's `--flag`
 * and the stream's hold on a scheme word. A bare name takes the escape's letters in instead: the
 * tail check reads it without them as well (`nameAfterEscape`), in a stream too, so the stream's
 * holds on a name need neither. A lookbehind: it takes nothing in.
 */
export const AFTER_JSON_ESCAPE = String.raw`(?<=\\[bfnrt]|\\u[0-9A-Fa-f]{4})`;

/** The most characters `AFTER_JSON_ESCAPE` looks back over (`\u4e2d`): what reads a text on from
 *  some point must have that much of what stands before it. */
export const JSON_ESCAPE_MAX = 6;

/** The rest of an escape, `\` before it, at the start of a run of name characters. */
const REST_OF_AN_ESCAPE = /^(?:[bfnrt]|u[0-9A-Fa-f]{4})/;

/** `name`, a run of name characters read at `at` in `text`, without the letters of an escape it
 *  starts with (`\ntoken` → `token`): a name rule takes the longest run, and the escape's own
 *  letters are name characters too. `undefined` where no escape stands there. `\token` may be
 *  either (a path's, a `\t`), so a reader asks about both. */
export function nameAfterEscape(text: string, at: number, name: string): string | undefined {
  if (text.charAt(at - 1) !== '\\') return undefined;
  const rest = REST_OF_AN_ESCAPE.exec(name)?.[0];
  return rest === undefined ? undefined : name.slice(rest.length);
}
