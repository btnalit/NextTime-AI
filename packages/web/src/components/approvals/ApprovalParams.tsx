import { visibleLines, visibleText } from '@nexttime/shared';
import { prettyJsonVisible, redactSensitive } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';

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

/**
 * components/approvals/ApprovalParams (docs/console/modules-design-2026-12-24.md 11.6): the
 * request's parameters as a table, one row for each — what the gate will be called with, for the
 * person deciding. The same masking and the same visible escapes as the JSON block it replaces; a
 * nested value stays JSON.
 */
export function ApprovalParams({ params }: { readonly params: Readonly<Record<string, unknown>> }) {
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
                  {typeof value === 'string' && plainString(value)
                    ? visibleLines(value)
                    : prettyJsonVisible(value)}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
