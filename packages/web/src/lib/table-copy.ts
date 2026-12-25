/** What a spreadsheet would run rather than show; `-5%`, `--force` and `@name` are not that. */
const FORMULA = /^=|^[+@-].*[(|]/;

/** One table cell on its way to the clipboard: on one line, and always a text where it is pasted
 *  — every copy of a table the console offers goes through here. */
export function cellForClipboard(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return FORMULA.test(line) ? `'${line}` : line;
}
