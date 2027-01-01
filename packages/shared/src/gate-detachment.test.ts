import { describe, expect, it } from 'vitest';
import { gateDetachedDecisionReason, gateDetachedReasonSystem } from './wire/gate-detachment.js';

describe('the reason detaching a gate records on the requests it rejects (C-011)', () => {
  it('names the system, and is read back from nothing else', () => {
    for (const name of ['Warehouse', 'a "quoted" name', 'two\nlines']) {
      expect(gateDetachedReasonSystem(gateDetachedDecisionReason(name)), name).toBe(name);
    }
    for (const typed of ['not now', '"Warehouse" was detached from the workspace', '']) {
      expect(gateDetachedReasonSystem(typed), typed).toBeNull();
    }
  });
});
