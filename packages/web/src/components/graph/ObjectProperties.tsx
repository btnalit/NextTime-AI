import { visibleText } from '@nexttime/shared';
import { prettyJsonVisible, redactSensitive } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { EmptyState } from '../kit/empty-state.js';
import { KeyValue } from '../kit/key-value.js';

/** components/graph/ObjectProperties: what the focused Object carries, a line for each property.
 *  A secret-named field is masked and an unseen character spelled out, as in every other dump of
 *  values the console shows. */
export function ObjectProperties({
  properties,
}: {
  readonly properties: Readonly<Record<string, unknown>>;
}) {
  const t = useT();
  const entries = Object.entries(redactSensitive(properties) as Record<string, unknown>);
  if (entries.length === 0) {
    return (
      <EmptyState
        title={t('没有属性', 'No properties')}
        body={t('写入它的来源没有带属性。', 'The source that wrote it gave none.')}
        testId="graph-properties-empty"
      />
    );
  }
  return (
    <div className="graph-card graph-properties" data-testid="graph-object-properties">
      <KeyValue
        items={entries.map(([key, value]) => ({
          key,
          label: <span className="mono">{visibleText(key)}</span>,
          value:
            typeof value === 'object' && value !== null ? (
              <pre className="code-block pre-wrap">{prettyJsonVisible(value)}</pre>
            ) : (
              visibleText(String(value))
            ),
          mono: true,
        }))}
      />
    </div>
  );
}
