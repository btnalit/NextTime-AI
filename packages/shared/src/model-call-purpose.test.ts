import { describe, expect, it } from 'vitest';
import { MODEL_CALL_PURPOSE_HEADER, modelCallPurpose } from './index.js';

describe('model call purpose', () => {
  it('names one header, lower-case as Node reads it', () => {
    expect(MODEL_CALL_PURPOSE_HEADER).toBe('x-nexttime-purpose');
  });

  it('reads a known purpose', () => {
    expect(modelCallPurpose('memory')).toBe('memory');
  });

  it('reads anything else as no purpose', () => {
    for (const raw of [undefined, '', 'Memory', ' memory', 'memory, memory', 'turn', ['memory']]) {
      expect(modelCallPurpose(raw)).toBeUndefined();
    }
  });
});
