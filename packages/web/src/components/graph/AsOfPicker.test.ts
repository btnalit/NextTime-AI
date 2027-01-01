import { describe, expect, it } from 'vitest';
import { monthsSince } from './AsOfPicker.js';

describe('monthsSince', () => {
  const at = (year: number, month: number, day: number) => new Date(year, month - 1, day).getTime();

  it('runs from this month back to the one the Object was first written in, across a year', () => {
    expect(monthsSince(at(2026, 11, 30), at(2027, 1, 31))).toEqual([
      '2027-01',
      '2026-12',
      '2026-11',
    ]);
  });

  it('skips no month on the 31st, and offers this one for an Object written just now', () => {
    expect(monthsSince(at(2027, 2, 1), at(2027, 3, 31))).toEqual(['2027-03', '2027-02']);
    expect(monthsSince(at(2027, 3, 31), at(2027, 3, 31))).toEqual(['2027-03']);
    // A clock that runs behind the kernel's.
    expect(monthsSince(at(2027, 4, 1), at(2027, 3, 31))).toEqual(['2027-03']);
  });
});
