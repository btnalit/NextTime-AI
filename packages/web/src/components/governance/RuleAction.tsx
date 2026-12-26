import type { BlastRadius, OperationSummaryWire } from '@nexttime/shared';
import { actionKindTagText } from '../../lib/format.js';

/** What an action does, by the system it is on (`list_operations`' own descriptions). */
export type ActionDescriptions = (
  gatekeeperId: string | null,
  actionKindTag: string,
) => string | undefined;

/** Looks a description up in the published actions; a rule for every system takes the first
 *  system's that has one. Nothing read yet, or nothing described, is `undefined`. */
export function actionDescriptions(
  operations: readonly OperationSummaryWire[] | undefined,
): ActionDescriptions {
  const byName = new Map<string, string>();
  const byGate = new Map<string, string>();
  for (const operation of operations ?? []) {
    if (operation.status !== 'published' || !operation.description) continue;
    byGate.set(`${operation.gatekeeperId}\n${operation.name}`, operation.description);
    if (!byName.has(operation.name)) byName.set(operation.name, operation.description);
  }
  return (gatekeeperId, actionKindTag) =>
    gatekeeperId === null
      ? byName.get(actionKindTag)
      : byGate.get(`${gatekeeperId}\n${actionKindTag}`);
}

/** The impact of the version a system publishes now; `undefined` while it is not read. */
export type PublishedImpact = (
  gatekeeperId: string | null,
  actionKindTag: string,
) => BlastRadius | undefined;

export function publishedImpact(
  operations: readonly OperationSummaryWire[] | undefined,
): PublishedImpact {
  const byGate = new Map<string, BlastRadius>();
  for (const operation of operations ?? []) {
    if (operation.status !== 'published' || operation.blastRadius === null) continue;
    byGate.set(`${operation.gatekeeperId}\n${operation.name}`, operation.blastRadius);
  }
  return (gatekeeperId, actionKindTag) => byGate.get(`${gatekeeperId}\n${actionKindTag}`);
}

/** An action as a rule names it: its exact name, and under it what the system says it does. */
export function RuleAction({
  tag,
  description,
  testId,
}: {
  readonly tag: string;
  readonly description: string | undefined;
  readonly testId?: string;
}) {
  return (
    <span className="rule-action">
      <span className="rule-action-name mono" data-testid={testId}>
        {actionKindTagText(tag)}
      </span>
      {description !== undefined ? (
        <span className="rule-action-description">{description}</span>
      ) : null}
    </span>
  );
}
