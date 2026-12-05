import { describe, expect, it } from 'vitest';
import { mergedLocators } from './used.js';

/** C-005 AT2 — a Turn's `usedAttachments` lists each part of a file it read once (`used.ts`). */
describe('mergedLocators', () => {
  it('whole covers every other part', () => {
    expect(
      mergedLocators([
        { kind: 'lines', from: 1, to: 20 },
        { kind: 'whole' },
        { kind: 'lines', from: 40, to: 60 },
      ]),
    ).toEqual([{ kind: 'whole' }]);
  });

  it('merges line ranges that overlap or touch, in order; keeps those apart apart', () => {
    expect(
      mergedLocators([
        { kind: 'lines', from: 21, to: 40 },
        { kind: 'lines', from: 1, to: 20 },
        { kind: 'lines', from: 30, to: 35 },
        { kind: 'lines', from: 50, to: 60 },
        { kind: 'lines', from: 60, to: 61 },
        { kind: 'lines', from: 1, to: 20 },
      ]),
    ).toEqual([
      { kind: 'lines', from: 1, to: 40 },
      { kind: 'lines', from: 50, to: 61 },
    ]);
  });

  it('keeps pages and rows as read, once each', () => {
    expect(
      mergedLocators([
        { kind: 'pages', from: 1, to: 2 },
        { kind: 'rows', sheet: 'Q1', from: 1, to: 9 },
        { kind: 'pages', from: 1, to: 2 },
      ]),
    ).toEqual([
      { kind: 'pages', from: 1, to: 2 },
      { kind: 'rows', sheet: 'Q1', from: 1, to: 9 },
    ]);
    expect(mergedLocators([])).toEqual([]);
  });
});
