import type { WorkerDefinitionWire, WorkerPlanStep } from '@nexttime/shared';
import type { CapabilityCaller } from '../lib/clients.js';
import { type WorkerSpecBase, workerSpecBaseOf } from '../lib/worker-spec-detail.js';
import { useCapability } from './useCapability.js';

/** The WorkerDefinition version a goal's step names, read by version (`get_worker_definition`), as
 *  what the step sets or keeps is compared with it: `undefined` while it is read, `null` where the
 *  reader cannot read it (another's draft, gone) or no version is named yet. */
export function useWorkerSpecBase(
  http: CapabilityCaller,
  worker: WorkerPlanStep['worker'] | null,
): WorkerSpecBase | null | undefined {
  const { state } = useCapability<WorkerDefinitionWire | null>(
    http,
    'get_worker_definition',
    { definitionId: worker?.definitionId, version: worker?.version },
    { enabled: worker !== null },
  );
  if (worker === null || state.status === 'error') return null;
  if (state.status !== 'ready') return undefined;
  return state.data ? workerSpecBaseOf(state.data.definition) : null;
}
