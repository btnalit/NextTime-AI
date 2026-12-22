import type { ChangeScope } from '../change-scope.js';

/** A change scope that lets every change through, for tests about what the transport does once a
 *  change is allowed. What is allowed is `change-scope.test.ts`'s subject. */
export const OPEN_CHANGE_SCOPE: ChangeScope = {
  assertMayChange: async () => undefined,
  announced: async () => ({ kind: 'compose_project', platform: null, available: [] }),
};
