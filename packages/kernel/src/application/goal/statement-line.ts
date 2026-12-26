import { GOAL_STEP_STATEMENT_MAX_CHARS, clipCodePoints } from '@nexttime/shared';
import { shownFreeText } from '../../governance/redaction/index.js';

/** A goal's statement as one line on a card: shown as every read shows it (`shownFreeText` — the
 *  credentials masked before anything is cut, so a cut never leaves part of one unmasked), then its
 *  first line with text on it, at most {@link GOAL_STEP_STATEMENT_MAX_CHARS} characters (code
 *  points, `…` where cut). `truncated` when any text was left out. */
export function statementLine(statement: string): { text: string; truncated: boolean } {
  const shown = shownFreeText(statement).trim();
  const first = (shown.split('\n')[0] ?? '').trim();
  const text = clipCodePoints(first, GOAL_STEP_STATEMENT_MAX_CHARS);
  return { text, truncated: text !== first || first !== shown };
}
