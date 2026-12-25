import type { OutputSchema } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { WORKER_ID, goalDetail, stepRun } from '../components/goals/goal-fixtures.test-helpers.js';
import { deliverableChange, deliverableFields, goalDeliverable } from './goal-deliverable.js';
import type { Translate } from './i18n.js';

const zh: Translate = (zhText) => zhText;
const deliverable = { step: 'fetch', field: 'report.md' };
const goal = (overrides: Parameters<typeof goalDetail>[0] = {}) =>
  goalDetail({
    planRevision: {
      ...goalDetail().planRevision,
      plan: {
        steps: [{ key: 'fetch', worker: { definitionId: WORKER_ID, version: 2 } }],
        deliverable,
      },
    },
    ...overrides,
  });

describe('lib/goal-deliverable (A3)', () => {
  it('a plan that declares none has none, whatever its outputs are called', () => {
    expect(
      goalDeliverable(
        goalDetail({ steps: [stepRun({ status: 'succeeded', output: { report: '# 报告' } })] }),
      ),
    ).toBeNull();
  });

  it('is the live step’s field, by its own name — a dot in it is not a path', () => {
    const output = { 'report.md': '# 报告', report: { md: '不是这个' } };
    expect(
      goalDeliverable(
        goal({
          steps: [
            stepRun({
              id: 'old',
              status: 'superseded',
              supersededInRevision: 2,
              output: { 'report.md': '旧的一份' },
            }),
            stepRun({ status: 'succeeded', output }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'ready', text: '# 报告' });
  });

  it.each([
    ['running', { status: 'running' as const, output: null }, {}, 'waiting'],
    [
      'done with an empty text',
      { status: 'succeeded' as const, output: { 'report.md': ' \n' } },
      {},
      'empty',
    ],
    [
      'done without the field',
      { status: 'succeeded' as const, output: { other: 'x' } },
      {},
      'none',
    ],
    ['failed', { status: 'failed' as const, output: null }, {}, 'none'],
    ['skipped', { status: 'skipped' as const, output: null }, {}, 'none'],
    [
      'pending in a cancelled goal',
      { status: 'pending' as const, output: null },
      { status: 'cancelled' as const },
      'unfinished',
    ],
    [
      'cancelled with its goal',
      { status: 'cancelled' as const, output: null },
      { status: 'cancelled' as const },
      'unfinished',
    ],
    [
      'failed before its goal was cancelled',
      { status: 'failed' as const, output: null },
      { status: 'cancelled' as const },
      'none',
    ],
  ])('%s', (_name, run, overrides, state) => {
    expect(goalDeliverable(goal({ steps: [stepRun(run)], ...overrides }))?.state).toBe(state);
  });

  it('a proposal waits for its step', () => {
    expect(goalDeliverable(goal({ status: 'proposed', steps: [] }))).toMatchObject({
      state: 'waiting',
      step: { run: null },
    });
  });

  it('a rejected proposal ended before its step, which failed nothing', () => {
    expect(goalDeliverable(goal({ status: 'cancelled', steps: [] }))?.state).toBe('unfinished');
  });

  it('offers what the kernel takes: required texts at the top, not named like a secret or with an unseen character', () => {
    const schema: OutputSchema = {
      type: 'object',
      properties: {
        report: { type: 'string' },
        summary: { type: ['string'] },
        note: { type: 'string' },
        maybe: { type: ['string', 'null'] },
        count: { type: 'integer' },
        apiKey: { type: 'string' },
        're\u200Dport': { type: 'string' },
      },
      required: ['report', 'summary', 'maybe', 'count', 'apiKey', 're\u200Dport'],
    };
    expect(deliverableFields(schema)).toEqual(['report', 'summary']);
    expect(deliverableFields(undefined)).toEqual([]);
  });

  it('says a change in one line, and nothing when it is the same', () => {
    const other = { step: 'write', field: 'text' };
    expect(deliverableChange({ deliverable }, { deliverable: { ...deliverable } }, zh)).toBeNull();
    expect(deliverableChange({}, {}, zh)).toBeNull();
    expect(deliverableChange({}, { deliverable }, zh)).toBe(
      `交付物定为步骤「fetch」的 ${deliverable.field}`,
    );
    expect(deliverableChange({ deliverable }, { deliverable: other }, zh)).toBe(
      `交付物从步骤「fetch」的 ${deliverable.field} 改为步骤「write」的 ${other.field}`,
    );
    expect(deliverableChange({ deliverable }, {}, zh)).toBe('不再声明交付物');
  });
});
