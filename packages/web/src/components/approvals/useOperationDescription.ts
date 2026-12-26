import type { OperationSummaryWire } from '@nexttime/shared';
import { useMemo } from 'react';
import { useCapabilityList } from '../../hooks/useCapability.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { ActionRequestRow } from '../../lib/governance.js';

export interface OperationDescription {
  readonly version: number;
  readonly text: string;
}

/**
 * components/approvals/useOperationDescription: what the published definition says the request's
 * action does (docs/console/modules-design-2026-12-24.md 11.6, 「会发生什么」). Only for a request
 * the kernel says was made under the definition published now (`publishedDefinition`), and only that
 * version's own words: a later definition's description beside an older request would tell the
 * approver something the gate was not asked to do. `null` for every other request, while it is
 * read, and when it cannot be — the page then says what the request itself says.
 */
export function useOperationDescription(
  http: CapabilityCaller,
  row: ActionRequestRow | undefined,
): OperationDescription | null {
  const version =
    row?.publishedDefinition?.requestIsCurrent === true ? row.publishedDefinition.version : null;
  const gatekeeperId = row?.gatekeeperId;
  const name = row?.actionKindTag;
  const params = useMemo(() => ({ gatekeeperId, q: name }), [gatekeeperId, name]);
  const { state } = useCapabilityList<OperationSummaryWire>(http, 'list_operations', params, {
    enabled: version !== null,
  });
  if (version === null || state.status !== 'ready') return null;
  const text = state.data.items.find(
    (operation) =>
      operation.name === name &&
      operation.gatekeeperId === gatekeeperId &&
      operation.version === version &&
      operation.status === 'published',
  )?.description;
  return text ? { version, text } : null;
}
