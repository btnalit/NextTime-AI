/**
 * lib/chip-style: the shape of a status chip — a tone and a bilingual label — shared by
 * `lib/status-tone` (every status machine) and `lib/approval-tones` (the approval-decision
 * tables, C-003). Its own file so neither of those imports the other for a type.
 */

export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'observe';

/** S8 W1-A9 (audit S4/S7) left the seven pre-S8 machines (action request, task, worker run,
 *  connection request, publishable, grant, role) English-only ("keep the existing wording, only
 *  split the pairs" — out of scope for that lane). S8 W1-A10 (audit S14) gave every one of them a
 *  `{zh, en}` pair, so `label` is always bilingual now; the `string` arm stays on the type only for
 *  an `unknown` value (`statusChipStyle`'s fallback echoes the raw wire string verbatim — see its
 *  own doc comment) and any future machine ported the same way `resolveChipLabel` already supports
 *  either shape without a caller-visible change. */
export interface ChipStyle {
  readonly tone: Tone;
  readonly label: string | { readonly zh: string; readonly en: string };
  /** Pulsing dot — the state is in motion (running, waiting on someone). */
  readonly live?: boolean;
}
