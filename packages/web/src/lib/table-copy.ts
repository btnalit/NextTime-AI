/** What a spreadsheet would run rather than show; `-5%`, `--force` and `@name` are not that. */
const FORMULA = /^=|^[+@-].*[(|]/;

/** Whether a cell's text, pasted into a spreadsheet, would be run. */
export function isFormula(text: string): boolean {
  return FORMULA.test(text.replace(/\s+/g, ' ').trim());
}

/** One table cell on its way to the clipboard: on one line, and always a text where it is pasted
 *  — every copy of a table the console offers goes through here. */
export function cellForClipboard(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return isFormula(line) ? `'${line}` : line;
}
