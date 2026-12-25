import { OUTPUT_MAX_CHARS, type WorkerPlanStep } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { assembleStepInput, planBindingHints } from './bindings.js';
import { planAsRead } from './plan.js';
import type { StepRunRow } from './types.js';

/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
const worker = { definitionId: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff', version: 1 };
const scanned = [
  { id: 'sr-scan', stepKey: 'scan', status: 'succeeded', attemptCount: 1 },
] as unknown as readonly StepRunRow[];

const applyStep = (path: string, to = 'note'): WorkerPlanStep => ({
  key: 'apply',
  worker,
  dependsOn: ['scan'],
  bindings: [{ to, from: 'scan', path }],
});

/** What `step` starts with, and what a read of the paused goal says, once scan reported `output`. */
async function judged(output: unknown, step: WorkerPlanStep) {
  const client = {
    query: async () => ({ rows: [{ status: 'completed', output, has_output: true }] }),
  } as unknown as PoolClient;
  return {
    input: await assembleStepInput(client, 'ws', step, scanned),
    hints: (await planBindingHints(client, 'ws', [step], scanned)).hints,
  };
}

const outputWith = (password: string, pin: number) => ({
  db: { host: 'h1', password },
  tokens: [password, 'x'],
  users: [
    { name: 'web', state: 'up', password },
    { name: 'app', state: 'down', password: 'other-word' },
  ],
  credentials: { pin },
});

describe('a binding and the values a read of the output hides', () => {
  it('refuses a path that weighs one, and says the same whatever the value is', async () => {
    for (const path of [
      "starts_with(db.password, 'p')",
      "db.password == 'plain-word-1'",
      "contains(tokens[0], 'w')",
      "users[?password=='plain-word-1'].name | [0]",
      "users[?starts_with(password, 'p')].name",
      'credentials.pin > `5000`',
      "values(db)[?@=='plain-word-1'] | length(@)",
      "{ok: ends_with(db.password, '1')}",
      "db.password == 'plain-word-1' && host || 'none'",
    ]) {
      const step = applyStep(path);
      const one = await judged(outputWith('plain-word-1', 4711), step);
      expect(one.input.kind, path).toBe('blocked');
      expect(one.hints[0]?.unavailableBindings?.[0]?.reason, path).toBe('credential_field');
      expect(await judged(outputWith('another', 9000), step), path).toEqual(one);
    }
  });

  it('hands on what a path selects by the other fields', async () => {
    for (const [path, value] of [
      ["users[?state=='up'].name", ['web']],
      ['length(users)', 2],
      ["join(',', users[*].name)", 'web,app'],
      ['sort_by(users, &name)[0].name', 'app'],
      ['*.host', ['h1']],
      ['db.* | [0]', 'h1'],
      ['keys(db)', ['host', 'password']],
    ] as const) {
      const { input, hints } = await judged(outputWith('plain-word-1', 4711), applyStep(path));
      expect(input, path).toEqual({ kind: 'ready', input: { note: value } });
      expect(hints, path).toEqual([]);
    }
  });

  it('judges each binding of a step by itself', async () => {
    const paths = ["starts_with(db.password, 'p')", "users[?state=='up'].name"];
    const step: WorkerPlanStep = {
      ...applyStep('note'),
      bindings: paths.map((path, i) => ({ to: `field${i}`, from: 'scan', path })),
    };
    const { hints } = await judged(outputWith('plain-word-1', 4711), step);
    expect(hints[0]?.unavailableBindings?.map((binding) => binding.path)).toEqual([paths[0]]);
  });

  it('refuses a value longer than a step takes, and says nothing of the length of one a read hides', async () => {
    const text = 'the disk is full '.repeat(OUTPUT_MAX_CHARS / 20);
    const many = await judged({ text }, applyStep('[text, text, text, text, text, text]'));
    expect(many.input).toEqual({
      kind: 'blocked',
      detail: expect.stringContaining('selects more of the output of step scan than a step takes'),
    });
    expect(many.hints[0]?.unavailableBindings?.[0]?.reason).toBe('value_too_long');
    expect((await judged({ text }, applyStep('[text, text]'))).input.kind).toBe('ready');

    const copies = applyStep(`db.password | [${Array(60).fill('@').join(', ')}]`);
    const short = await judged(outputWith('plain-word-1', 4711), copies);
    expect(short.hints[0]?.unavailableBindings?.[0]?.reason).toBe('credential_field');
    expect(await judged(outputWith('plain word '.repeat(300), 4711), copies)).toEqual(short);
  });

  it('one read judges so much and no more: the steps the run tried to start first, and it says which it left', async () => {
    const output = { hosts: Array.from({ length: 2_000 }, (_, i) => `host-${i}`) };
    const client = {
      query: async () => ({ rows: [{ status: 'completed', output, has_output: true }] }),
    } as unknown as PoolClient;
    const checked = Array.from({ length: 20 }, (_, i) => ({
      ...applyStep(i % 5 === 4 ? 'missing' : 'hosts'),
      key: `s${i}`,
    }));
    const runs = [
      ...scanned,
      { id: 'sr-19', stepKey: 's19', status: 'ready', attemptCount: 0 },
    ] as unknown as readonly StepRunRow[];
    const { hints, notJudged } = await planBindingHints(client, 'ws', checked, runs);
    // In the plan's order, whichever was judged first.
    expect(hints.map((hint) => hint.stepKey)).toEqual(['s4', 's9', 's19']);
    expect([...notJudged]).toEqual(['s14', 's15', 's16', 's17', 's18']);

    const few = await planBindingHints(client, 'ws', checked.slice(0, 5), runs);
    expect(few.notJudged.size).toBe(0);
  });
});

it('legacy 1216: a hint hides in a binding what a read of the plan hides', async () => {
  const path = `items[?key=='sk-ant-${FAKE}'].id | [0]`;
  const to = `sk-ant-${FAKE}`;
  const step = applyStep(path, to);
  const { hints } = await judged({ items: [] }, step);
  const [shown] = planAsRead({ steps: [step] }).steps;
  const binding = shown && 'bindings' in shown ? shown.bindings?.[0] : undefined;
  expect(binding?.path).not.toBe(path);
  expect(hints[0]?.unavailableBindings).toEqual([{ reason: 'nothing_selected', ...binding }]);
  expect(JSON.stringify(hints)).not.toContain(FAKE);
});
