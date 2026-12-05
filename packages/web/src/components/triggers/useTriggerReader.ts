import { roleSatisfiesMinRole } from '@nexttime/shared';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { TriggerViewer } from '../../lib/triggers.js';

export interface TriggerReader extends TriggerViewer {
  /** May make a scheduled task that runs a Procedure — builder or owner (`create_trigger`'s rule;
   *  an operator is a builder's peer, not above it). `false` until the role is known. */
  readonly mayRunProcedures: boolean;
  /** The reader's role is read (until then nothing that depends on it is decided). */
  readonly roleKnown: boolean;
  /** Sees every scheduled task of the workspace, not only their own (operator, owner). */
  readonly seesAll: boolean;
  /** Known to see only their own (#1718 UX P3-4): the role is read, and it is not one above. */
  readonly seesOnlyOwn: boolean;
}

/** S11 TR2b: who is reading, as the scheduled task pages need it. */
export function useTriggerReader(http: CapabilityCaller): TriggerReader {
  const identity = useWorkspaceIdentity(http);
  const role = identity.role.kind === 'known' ? identity.role.role : null;
  return {
    principalId: identity.principalId,
    isOwner: role === 'owner',
    mayRunProcedures: role !== null && roleSatisfiesMinRole(role, 'builder'),
    roleKnown: role !== null,
    seesAll: role === 'owner' || role === 'operator',
    seesOnlyOwn: role !== null && role !== 'owner' && role !== 'operator',
  };
}
