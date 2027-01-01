import type { ExternalRuntimeWire } from '@nexttime/shared';
import { useCallback } from 'react';
import type { CapabilityCaller } from '../../../lib/clients.js';

/**
 * components/platform/integrations/useRevokeRuntime: one external runtime's 吊销 Revoke, as its
 * `Confirm` runs it (batch 10c): a failure is thrown to it, and stays there to be read and retried.
 */
export function useRevokeRuntime(
  http: CapabilityCaller,
  runtime: ExternalRuntimeWire,
  onRevoked: () => void,
): () => Promise<void> {
  const { workspaceId, sessionId } = runtime;
  return useCallback(async () => {
    await http.call('revoke_external_runtime', { workspaceId, sessionId });
    onRevoked();
  }, [http, workspaceId, sessionId, onRevoked]);
}
