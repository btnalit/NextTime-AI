/** An English count with its noun: 「1 draft」, 「3 drafts」. */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
