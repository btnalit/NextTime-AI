import { visibleLines, visibleText } from '@nexttime/shared';
import type { ReactNode } from 'react';
import { prettyJsonVisible, redactSensitive } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { type PlannedAction, settledSinceText } from '../../lib/planned-action.js';

/** A string reads as itself, unless that would hide what it is: `"30"` beside the number 30, an
 *  empty one, or one with spaces at an end keeps its JSON quotes. */
function plainString(value: string): boolean {
  if (value === '' || value.trim() !== value) return false;
  try {
    JSON.parse(value);
    return false;
  } catch {
    return true;
  }
}

/** White space, and the letters that take room and show nothing. */
const BLANK = /[\s\u115F\u1160\u2800\u3164\uFFA0]{8,}/g;

/** `text` with a long blank stretch said in words, so the reader knows that more follows it. */
function ShownText({ text }: { readonly text: string }) {
  const t = useT();
  const parts: ReactNode[] = [];
  let from = 0;
  for (const { 0: blank, index } of text.matchAll(BLANK)) {
    const lines = blank.split('\n').length - 1;
    if (lines < 4 && blank.length < 80) continue;
    parts.push(
      text.slice(from, index),
      <span key={index} className="text-3" data-testid="approval-param-blank">
        {lines < 4
          ? t(`（空了 ${blank.length} 个字符）`, `(${blank.length} blank characters)`)
          : t(`\n（空了 ${lines - 1} 行）\n`, `\n(${lines - 1} blank lines)\n`)}
      </span>,
    );
    // What is left on the next line is its indent, unless that is a blank stretch of its own.
    const indent = blank.length - blank.lastIndexOf('\n') - 1;
    from = index + blank.length - (lines < 4 || indent >= 80 ? 0 : indent);
  }
  return (
    <>
      {parts}
      {text.slice(from)}
    </>
  );
}

/**
 * components/approvals/ApprovalParams (docs/console/modules-design-2026-12-24.md 11.6): the
 * request's parameters as a table, one row for each — what the gate will be called with, for the
 * person deciding. The same masking and the same visible escapes as the JSON block it replaces; a
 * nested value stays JSON. GO19b: of a goal's operation step, `planned` marks each value the plan
 * could not show.
 */
export function ApprovalParams({
  params,
  planned,
}: {
  readonly params: Readonly<Record<string, unknown>>;
  readonly planned?: PlannedAction | undefined;
}) {
  const t = useT();
  const shown = redactSensitive(params) as Readonly<Record<string, unknown>>;
  return (
    <div className="approval-params">
      <table data-testid="approval-params">
        <thead>
          <tr>
            <th scope="col">{t('参数', 'Parameter')}</th>
            <th scope="col">{t('值', 'Value')}</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(shown).map(([name, value]) => (
            <tr key={name}>
              <td className="mono">{visibleText(name)}</td>
              <td className="mono">
                <div className="approval-param-value">
                  <ShownText
                    text={
                      typeof value === 'string' && plainString(value)
                        ? visibleLines(value)
                        : prettyJsonVisible(value)
                    }
                  />
                </div>
                {planned?.settledSince.includes(name) ? (
                  <div className="text-small text-2" data-testid="approval-param-settled-since">
                    {settledSinceText(planned, t)}
                  </div>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
