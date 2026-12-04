/**
 * substrate/redaction/separators: what stands between a secret's name and its value, written once
 * (redaction boundary design §4.2). The value rules of secret-values.ts, the tail check and the
 * stream's held names each wrote their own, and where they differed or were all too narrow the
 * value showed: a `--flag` with blanks before its `=` (`--token = <密钥>`), or with `:` after it
 * (`--token: <密钥>`), read the `=` or `:` as its value. Each reader builds its patterns from
 * these, so a way to write a separator is read by all of them or by none.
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
