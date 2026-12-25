import { describe, expect, it } from 'vitest';
import { goalPrecedentPolarity } from './goal-precedents.js';

describe('goalPrecedentPolarity (S11 GO17)', () => {
  it('positive when achieved on the platform’s own checks', () => {
    expect(goalPrecedentPolarity('achieved', 'verified_by_check', 0, true, false)).toBe('positive');
  });

  it('negative when not achieved, whatever it rests on', () => {
    for (const basis of ['verified_by_check', 'requester', 'reviewer_assessed'] as const) {
      expect(goalPrecedentPolarity('not_achieved', basis, 0, true, false)).toBe('negative');
      expect(goalPrecedentPolarity('not_achieved', basis, 0, false, false)).toBe('negative');
    }
  });

  it('negative when achieved over checks a person overrode', () => {
    expect(goalPrecedentPolarity('achieved', 'requester', 1, false, false)).toBe('negative');
    // Never a verified_by_check one in practice (an override rests on the requester's word); the
    // overridden checks still decide.
    expect(goalPrecedentPolarity('achieved', 'verified_by_check', 2, true, false)).toBe('negative');
  });

  it('unverified when achieved on someone’s word or a review alone', () => {
    expect(goalPrecedentPolarity('achieved', 'requester', 0, false, false)).toBe('unverified');
    expect(goalPrecedentPolarity('achieved', 'reviewer_assessed', 0, false, false)).toBe(
      'unverified',
    );
  });

  // S11 GO18 (independent review N2): a review or a confirmation on top of the platform's passed
  // checks moves the basis off `verified_by_check` (F7), never the precedent below positive.
  it('positive when the last round passed whole with a platform check, whatever was added on top', () => {
    expect(goalPrecedentPolarity('achieved', 'requester', 0, true, false)).toBe('positive');
    expect(goalPrecedentPolarity('achieved', 'reviewer_assessed', 0, true, false)).toBe('positive');
  });

  // RS3 (I-G20): the requester's later word that it was not achieved outweighs whatever it ended on.
  it('negative once refuted, whatever the outcome rests on', () => {
    for (const basis of ['verified_by_check', 'requester', 'reviewer_assessed'] as const) {
      expect(goalPrecedentPolarity('achieved', basis, 0, true, true)).toBe('negative');
      expect(goalPrecedentPolarity('achieved', basis, 0, false, true)).toBe('negative');
    }
  });
});
