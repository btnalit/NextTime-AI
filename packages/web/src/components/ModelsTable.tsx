import type { ModelRow } from '../lib/governance.js';
import { useT } from '../lib/i18n.js';
import { InfoLabel } from './kit/info-tip.js';
import { ModelHealthTag } from './kit/model-health.js';
import { EmptyState } from './ui/EmptyState.js';

export interface ModelsTableProps {
  readonly models: readonly ModelRow[];
}

/** components/ModelsTable: the llm-proxy allow-list `list_models` (S3.11) projects — read-only
 *  everywhere it appears (`/govern/models`'s own table and `/me/agent`'s placeholder preview,
 *  S3.13 not being built yet). No provider keys, no rates — just what a caller may pick, whether
 *  it takes images (C-005 AT3), and whether it has a price at all (legacy 967 stage 5: one without
 *  is outside the daily cost budget). */
export function ModelsTable({ models }: ModelsTableProps) {
  const t = useT();
  if (models.length === 0) {
    return (
      <EmptyState
        icon="cpu"
        title={t('平台还没有接入模型', 'The platform has no models yet')}
        body={t(
          '平台管理员接入模型供应商后，模型会出现在这里。',
          'Models appear here once a platform administrator connects a provider.',
        )}
        testId="models-empty"
      />
    );
  }
  return (
    <div className="table-scroll">
      <table className="data-table data-table-cards" data-testid="models-table">
        <thead>
          <tr>
            <th>{t('模型', 'Model')}</th>
            <th>{t('供应商', 'Provider')}</th>
            <th>{t('模型 ID', 'Model ID')}</th>
            <th>{t('图片', 'Images')}</th>
            <th>{t('价格', 'Price')}</th>
            <th>{t('状态', 'Status')}</th>
          </tr>
        </thead>
        <tbody>
          {models.map((row) => (
            <tr key={row.id}>
              <td className="mono">{row.model}</td>
              <td data-label={t('供应商', 'Provider')}>
                <span className="tag">{row.provider}</span>
              </td>
              <td className="mono text-3" data-label={t('模型 ID', 'Model ID')}>
                {row.id}
              </td>
              <td data-label={t('图片', 'Images')} data-testid={`model-vision-${row.id}`}>
                {/* C-005 AT3: images sent in a chat go only to a model marked as taking them. */}
                {row.vision === true ? (
                  <span className="tag">{t('能看图', 'Takes images')}</span>
                ) : (
                  <span className="text-3">{t('只读文字', 'Text only')}</span>
                )}
              </td>
              <td data-label={t('价格', 'Price')} data-testid={`model-priced-${row.id}`}>
                {/* Legacy 967 stage 5: a model without a price has its calls recorded with no
                 *  cost, so the daily cost budget never counts them. Unknown reads as a dash. */}
                {row.priced === true ? (
                  <span className="text-3">{t('已设', 'Set')}</span>
                ) : row.priced === false ? (
                  <InfoLabel
                    className="chip chip-s chip-warn"
                    tip={t(
                      '调用它算不出花费，工作区的日成本上限管不到它',
                      'The cost of its calls cannot be worked out, so the workspace’s daily cost budget does not cover it',
                    )}
                  >
                    {t('没有价格', 'No price')}
                  </InfoLabel>
                ) : (
                  <span className="text-3">—</span>
                )}
              </td>
              <td data-label={t('状态', 'Status')}>
                {/* No health from the kernel reads 状态未知 (review M1), never a blank. */}
                <ModelHealthTag model={row} showOk testId={`model-health-${row.id}`} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
