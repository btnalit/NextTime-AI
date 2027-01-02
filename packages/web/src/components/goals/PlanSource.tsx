import { type PlanSourceProcedureWire, visibleText } from '@nexttime/shared';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { planSourceParameters } from '../../lib/goals.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { useProcedureParameterDescriptions } from './useProcedureParameterDescriptions.js';

/**
 * components/goals/PlanSource (S11 GO5d-2): 「由流程 X vN 生成」 — the published Procedure a goal's
 * plan was made from (`fromProcedure` on revision 1), its name a link to the Procedure in the
 * catalog for a reader who may open it.
 */
export function PlanSource({
  source,
  testId,
}: {
  readonly source: PlanSourceProcedureWire;
  readonly testId?: string;
}) {
  const t = useT();
  const canOpen = useCanOpen();
  const href = hrefs.catalog('procedures', source.procedureId);
  const name =
    canOpen(href) === false ? (
      <strong>{source.name}</strong>
    ) : (
      <a href={href} className="link-inline" data-testid={testId ? `${testId}-link` : undefined}>
        {source.name}
      </a>
    );
  return (
    <span data-testid={testId}>
      {t(
        <>
          由流程 {name} v{source.version} 生成
        </>,
        <>
          Made from the Procedure {name} v{source.version}
        </>,
      )}
    </span>
  );
}

/**
 * Legacy 454: the start parameters a plan made from a Procedure was proposed with, `name = value`
 * (masked as the read gives them) — nothing when none were kept: none were given, or the goal was
 * proposed before the platform kept them. Legacy 474: a parameter the Procedure describes reads
 * by its description first, its name beside it.
 */
export function PlanSourceParameters({
  http,
  source,
  testId,
}: {
  readonly http: CapabilityCaller;
  readonly source: PlanSourceProcedureWire | null;
  readonly testId?: string;
}) {
  const descriptions = useProcedureParameterDescriptions(http, source);
  const rows = planSourceParameters(source, descriptions);
  if (rows.length === 0) return null;
  return (
    <span className="row-wrap" data-testid={testId}>
      {rows.map((row) => (
        <span key={row.name} data-parameter={row.name}>
          {row.description !== undefined ? (
            <>
              <span>{visibleText(row.description)}</span>{' '}
              <span className="mono text-3 text-small">{visibleText(row.name)}</span>
            </>
          ) : (
            <span className="mono">{visibleText(row.name)}</span>
          )}
          <span className="text-3"> = </span>
          <span className="mono">{visibleText(row.value)}</span>
        </span>
      ))}
    </span>
  );
}
