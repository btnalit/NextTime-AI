import { useCanOpen } from '../../hooks/useCanOpen.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { actionRequestHref } from '../../lib/my-requests.js';
import { RefChip } from '../kit/ref-chip.js';

/** An action of a goal (its ActionRequest) as a chip, linking to where the reader's role opens it
 *  (`actionRequestHref`): its approval in the queue, or — the member who asked for the goal — its
 *  place among their own requests (C-017); a plain chip for anyone else. `name`: the action's kind, when the caller already has it
 *  (otherwise the chip reads it). */
export function ActionChip({
  actionRequestId,
  name,
  http,
}: {
  readonly actionRequestId: string;
  readonly name?: string;
  readonly http: CapabilityCaller;
}) {
  const canOpen = useCanOpen();
  return (
    <RefChip
      kind="actionRequest"
      id={actionRequestId}
      name={name}
      http={http}
      href={actionRequestHref(actionRequestId, canOpen) ?? undefined}
      size="s"
    />
  );
}
