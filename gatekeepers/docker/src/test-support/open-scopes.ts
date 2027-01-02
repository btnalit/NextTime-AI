import type { GateScopes } from '../transport.js';

/** Scopes that let every change and every log read through, for tests about what the transport does
 *  once a call is allowed. What is allowed is `change-scope.test.ts`'s and `log-scope.test.ts`'s
 *  subject. */
export const OPEN_SCOPES: GateScopes = {
  change: {
    assertMayChange: async () => undefined,
    announced: async () => ({ kind: 'compose_project', platform: null, available: [] }),
  },
  log: {
    assertMayReadLog: async () => undefined,
    announced: async () => ({ kind: 'compose_service', available: null }),
  },
};
