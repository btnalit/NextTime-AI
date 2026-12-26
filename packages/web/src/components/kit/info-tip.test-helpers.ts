/** What a control says when it is opened: the text it names with `aria-describedby` (`InfoLabel`,
 *  `InfoTip`, a disabled select…), or null when it has nothing more to say. */
export function tipOf(element: Element): string | null {
  const id = element.getAttribute('aria-describedby');
  return id === null ? null : (document.getElementById(id)?.textContent ?? null);
}
