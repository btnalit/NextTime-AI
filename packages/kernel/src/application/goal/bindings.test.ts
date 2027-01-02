import {
  OUTPUT_MAX_CHARS,
  type OperationPlanStep,
  type StepBinding,
  type StepRunStatus,
  type WorkerPlanStep,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  READ_JUDGED_MAX_CHARS,
  assembleStepInput,
  judging,
  operationParamsNow,
  planBindingHints,
} from './bindings.js';
import { planAsRead } from './plan.js';
import type { StepRunRow } from './types.js';

/**
 * Unit tests of the check a step's input goes through (S11 GO5d-1) and what a paused run says of it
 * (legacy 1216), over outputs held here. `goal-output-contract.integration.test.ts` has the rest,
 * on real Postgres.
 */

const { outputs, readStepAttemptOutput } = vi.hoisted(() => {
  const outputs = new Map<string, unknown>();
  return {
    /** By StepRun and attempt: `sr-scan#1`. */
    outputs,
    readStepAttemptOutput: vi.fn(
      async (_client: unknown, _workspaceId: string, stepRunId: string, attempt: number) => {
        const key = `${stepRunId}#${attempt}`;
        return outputs.has(key) ? { found: true, output: outputs.get(key) } : { found: false };
      },
    ),
  };
});
vi.mock('../task/index.js', () => ({ readStepAttemptOutput }));

beforeEach(() => {
  outputs.clear();
  readStepAttemptOutput.mockClear();
});

/** Synthetic — `.gitleaks.toml` allows fixtures spelled out from the alphabet. */
const FAKE = 'abcdefghijklmnopqrstuvwxyz0123';
const client = {} as PoolClient;
const worker = { definitionId: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff', version: 1 };

const run = (id: string, stepKey: string, attemptCount = 1, status: StepRunStatus = 'succeeded') =>
  ({ id, stepKey, status, attemptCount }) as StepRunRow;
const scanned = [run('sr-scan', 'scan')];

const applyStep = (...bindings: StepBinding[]): WorkerPlanStep => ({
  key: 'apply',
  worker,
  dependsOn: ['scan'],
  input: { mode: 'dry' },
  bindings,
});
const taking = (path: string, to = 'note') => applyStep({ to, from: 'scan', path });

const assembled = (step: WorkerPlanStep, steps: readonly StepRunRow[] = scanned) =>
  assembleStepInput(client, 'ws', step, steps);
const unavailable = async (step: WorkerPlanStep, steps: readonly StepRunRow[] = scanned) =>
  (await planBindingHints(judging(client, 'ws', steps), [step])).hints.flatMap(
    (hint) => hint.unavailableBindings ?? [],
  );

/** What `step` starts with, and what a read of the paused goal says, once scan reported `output`. */
async function judged(output: unknown, step: WorkerPlanStep) {
  outputs.set('sr-scan#1', output);
  return {
    input: await assembled(step),
    hints: (await planBindingHints(judging(client, 'ws', scanned), [step])).hints,
  };
}

describe('where a value comes from', () => {
  it('the step it names: that step’s live StepRun, its accepted attempt — each output read once', async () => {
    outputs.set('sr-old#1', { host: 'superseded' });
    outputs.set('sr-scan#1', { host: 'first-attempt' });
    outputs.set('sr-scan#2', { host: 'h1', port: 22 });
    outputs.set('sr-probe#1', { host: 'h2' });
    const steps = [
      run('sr-old', 'scan', 1, 'superseded'),
      run('sr-scan', 'scan', 2),
      run('sr-probe', 'probe'),
    ];
    const step = applyStep(
      { to: 'from.scan', from: 'scan', path: 'host' },
      { to: 'from.probe', from: 'probe', path: 'host' },
      { to: 'port', from: 'scan', path: 'port' },
    );
    expect(await assembled(step, steps)).toEqual({
      kind: 'ready',
      input: { mode: 'dry', from: { scan: 'h1', probe: 'h2' }, port: 22 },
    });
    expect(readStepAttemptOutput).toHaveBeenCalledTimes(2);
    expect(await unavailable(step, steps)).toEqual([]);
  });

  it('a step skipped, and one that reported nothing, stop the attempt and are said; one not ended yet stops it and is not', async () => {
    const steps = [
      run('sr-scan', 'scan', 0, 'skipped'),
      run('sr-probe', 'probe'),
      run('sr-look', 'look', 1, 'running'),
    ];
    const from = (key: string) => ({ to: key, from: key, path: 'host' });
    for (const [key, detail] of [
      ['scan', 'step scan was skipped, so there is no output'],
      ['probe', 'attempt 1 of step probe reported no output'],
      ['look', 'step look has not succeeded, so there is no output'],
    ] as const) {
      expect(await assembled(applyStep(from(key)), steps), key).toEqual({
        kind: 'blocked',
        detail: expect.stringContaining(detail),
      });
    }
    expect(await unavailable(applyStep(from('scan'), from('probe'), from('look')), steps)).toEqual([
      { reason: 'source_skipped', ...from('scan') },
      { reason: 'no_output', ...from('probe') },
    ]);
  });

  it('a value redacted in part that also looks like a credential where it would sit is said as redacted', async () => {
    outputs.set('sr-scan#1', { db: { note: '[redacted]', word: 'plain-word-1' } });
    expect((await unavailable(taking('db', 'password')))[0]?.reason).toBe('credential_redacted');
  });
});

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
      const step = taking(path);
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
      const { input, hints } = await judged(outputWith('plain-word-1', 4711), taking(path));
      expect(input, path).toEqual({ kind: 'ready', input: { mode: 'dry', note: value } });
      expect(hints, path).toEqual([]);
    }
  });

  it('judges each binding of a step by itself', async () => {
    const paths = ["starts_with(db.password, 'p')", "users[?state=='up'].name"];
    const step = applyStep(...paths.map((path, i) => ({ to: `field${i}`, from: 'scan', path })));
    const { hints } = await judged(outputWith('plain-word-1', 4711), step);
    expect(hints[0]?.unavailableBindings?.map((binding) => binding.path)).toEqual([paths[0]]);
  });

  it('refuses a value longer than a step takes, and says nothing of the length of one a read hides', async () => {
    const text = 'the disk is full '.repeat(OUTPUT_MAX_CHARS / 20);
    const many = await judged({ text }, taking('[text, text, text, text, text, text]'));
    expect(many.input).toEqual({
      kind: 'blocked',
      detail: expect.stringContaining('selects more of the output of step scan than a step takes'),
    });
    expect(many.hints[0]?.unavailableBindings?.[0]?.reason).toBe('value_too_long');
    expect((await judged({ text }, taking('[text, text]'))).input.kind).toBe('ready');

    const copies = taking(`db.password | [${Array(60).fill('@').join(', ')}]`);
    const short = await judged(outputWith('plain-word-1', 4711), copies);
    expect(short.hints[0]?.unavailableBindings?.[0]?.reason).toBe('credential_field');
    expect(await judged(outputWith('plain word '.repeat(300), 4711), copies)).toEqual(short);
  });

  it('one read judges so much and no more: the steps the run tried to start first, and it says which it left', async () => {
    outputs.set('sr-scan#1', { hosts: Array.from({ length: 2_000 }, (_, i) => `host-${i}`) });
    const checked = Array.from({ length: 20 }, (_, i) => ({
      ...taking(i % 5 === 4 ? 'missing' : 'hosts'),
      key: `s${i}`,
    }));
    const runs = [...scanned, run('sr-19', 's19', 0, 'ready')];
    const { hints, notJudged } = await planBindingHints(judging(client, 'ws', runs), checked);
    // In the plan's order, whichever was judged first.
    expect(hints.map((hint) => hint.stepKey)).toEqual(['s4', 's9', 's19']);
    expect([...notJudged]).toEqual(['s13', 's14', 's15', 's16', 's17', 's18']);

    const few = await planBindingHints(judging(client, 'ws', runs), checked.slice(0, 5));
    expect(few.notJudged.size).toBe(0);
  });

  it('GO19b: what its actions are called with and what stops its steps are one read: no value judged twice, none past the bound', async () => {
    outputs.set('sr-scan#1', { hosts: Array.from({ length: 2_000 }, (_, i) => `host-${i}`) });
    const acts = Array.from(
      { length: 40 },
      (_, i): OperationPlanStep => ({
        key: `a${i}`,
        kind: 'operation',
        operation: { gatekeeperId: worker.definitionId, name: 'apply' },
        dependsOn: ['scan'],
        bindings: [
          { to: 'hosts', from: 'scan', path: 'hosts' },
          { to: 'later', from: 'report', path: 'text' },
        ],
      }),
    );
    const one = judging(client, 'ws', scanned);
    await operationParamsNow(one, acts[0] as OperationPlanStep);
    const whole = judging(client, 'ws', scanned);
    const { notJudged } = await planBindingHints(whole, acts);
    const spent = whole.chars;
    expect(spent).toBeLessThanOrEqual(READ_JUDGED_MAX_CHARS + one.chars);

    const states: string[][] = [];
    for (const act of acts) {
      const { params, open } = await operationParamsNow(whole, act);
      // A value still to come is said as such, wherever the read stopped.
      expect(open.at(-1)).toMatchObject({ state: 'later' });
      expect(Object.keys(params)).toEqual(open.length === 1 ? ['hosts'] : []);
      states.push(open.map(({ state }) => state));
    }
    expect(whole.chars).toBe(spent);
    const unread = acts.filter((_, i) => states[i]?.[0] === 'unread').map((act) => act.key);
    expect(unread).toEqual([...notJudged]);
    expect(unread.length).toBeGreaterThan(0);
    expect(unread.length).toBeLessThan(acts.length);
  });

  it('a value that is not to be had is said where the read stopped too: nothing has to be read for it', async () => {
    outputs.set('sr-scan#1', { text: 'the disk is full '.repeat(1_000) });
    const runs = [...scanned, run('sr-gone', 'gone', 0, 'skipped')];
    const checked = Array.from({ length: 60 }, (_, i) => ({
      ...applyStep(
        { to: 'note', from: 'scan', path: 'text' },
        ...(i === 59 ? [{ to: 'host', from: 'gone', path: 'host' }] : []),
      ),
      key: `s${i}`,
      dependsOn: ['scan', 'gone'],
    }));
    const { hints, notJudged } = await planBindingHints(judging(client, 'ws', runs), checked);
    expect(notJudged.has('s58')).toBe(true);
    expect(hints).toMatchObject([
      { stepKey: 's59', unavailableBindings: [{ to: 'host', from: 'gone' }] },
    ]);
    expect(notJudged.has('s59')).toBe(false);
  });

  it('where a read stops says nothing of the length of a value a read hides', async () => {
    const checked = Array.from({ length: 60 }, (_, i) => ({
      ...taking(['db.password', 'text', 'length(reverse(text))'][i % 3] as string),
      key: `s${i}`,
    }));
    const read = async (password: string) => {
      outputs.set('sr-scan#1', { db: { password }, text: 'the disk is full '.repeat(1_000) });
      return planBindingHints(judging(client, 'ws', scanned), checked);
    };
    const short = await read('plain-word-1');
    expect(short.notJudged.size).toBeGreaterThan(0);
    expect(await read('plain word '.repeat(900))).toEqual(short);
  });

  it('a value taken with one a read hides is refused for that, whatever the hidden one looks like', async () => {
    const step = taking('db');
    const plain = await judged({ db: { host: 'h1', password: 'plain-word-1' } }, step);
    expect(plain.hints[0]?.unavailableBindings?.[0]?.reason).toBe('credential_field');
    for (const password of [
      `sk-ant-${FAKE}`,
      `sk-ant-${FAKE} sk-ant-${FAKE}x`,
      'w '.repeat(70_000),
    ]) {
      expect(await judged({ db: { host: 'h1', password } }, step)).toEqual(plain);
    }
  });

  it('what a read leaves unjudged the attempt still checks: no step starts on part of its input', async () => {
    outputs.set('sr-scan#1', {
      hosts: Array.from({ length: 2_000 }, (_, i) => `host-${i}`),
      db: { password: 'plain-word-1' },
    });
    const many = Array.from({ length: 15 }, (_, i) => ({
      to: `field${i}`,
      from: 'scan',
      path: 'hosts',
    }));
    const step = applyStep(...many, { to: 'note', from: 'scan', path: 'db.password' });
    expect([...(await planBindingHints(judging(client, 'ws', scanned), [step])).notJudged]).toEqual(
      ['apply'],
    );
    expect(await assembled(step)).toEqual({
      kind: 'blocked',
      detail: expect.stringContaining('bindings[15]'),
    });

    // One binding without a value is enough to say so, though the read left the others.
    const { hints, notJudged } = await planBindingHints(judging(client, 'ws', scanned), [
      applyStep({ to: 'zone', from: 'scan', path: 'zone' }, ...many),
    ]);
    expect(hints).toHaveLength(1);
    expect(notJudged.size).toBe(0);
  });

  it('a path past the bound in a plan stored before it takes nothing from the read', async () => {
    outputs.set('sr-scan#1', { name: 'web' });
    const checked = [
      applyStep({ to: 'note', from: 'scan', path: 'name | join(@, [@]) | [@, @]' }),
      { ...applyStep({ to: 'note', from: 'scan', path: 'name' }), key: 'after' },
    ];
    const { hints, notJudged } = await planBindingHints(judging(client, 'ws', scanned), checked);
    expect(hints.map((hint) => hint.stepKey)).toEqual(['apply']);
    expect(notJudged.size).toBe(0);
  });

  it('a read judges the filters of an ordinary plan', async () => {
    const items = Array.from({ length: 250 }, (_, i) => ({
      name: `host-${i}`,
      state: i % 2 === 0 ? 'up' : 'down',
      note: 'the disk is full '.repeat(5),
    }));
    outputs.set('sr-scan#1', { items });
    const paths = Array.from({ length: 4 }, (_, i) => ({ to: `field${i}`, from: 'scan' }));
    const checked = Array.from({ length: 10 }, (_, i) => ({
      ...applyStep(...paths.map((to) => ({ ...to, path: "items[?state=='up'].name" }))),
      key: `s${i}`,
    }));
    expect((await planBindingHints(judging(client, 'ws', scanned), checked)).notJudged.size).toBe(
      0,
    );
  });

  it('counts what a path does on every value: a read stops there too', async () => {
    outputs.set('sr-scan#1', { items: Array.from({ length: 5_000 }, () => 1) });
    const steps = (path: string) =>
      Array.from({ length: 10 }, (_, i) => ({ ...taking(path), key: `s${i}` }));
    const nested = steps(`length(items[*].${'['.repeat(60)}@${']'.repeat(60)})`);
    expect((await planBindingHints(judging(client, 'ws', scanned), nested)).notJudged.size).toBe(6);

    outputs.set('sr-scan#1', { text: 'the disk is full '.repeat(1_800) });
    const reversed = steps(`length(${'reverse('.repeat(20)}text${')'.repeat(20)})`);
    const { notJudged } = await planBindingHints(judging(client, 'ws', scanned), reversed);
    expect(notJudged.size).toBeGreaterThan(0);
  });
});

it('legacy 1215: the start counts every text with a redacted value and names the first twenty', async () => {
  outputs.set('sr-scan#1', { lines: Array.from({ length: 25 }, (_, i) => `${i} [redacted]`) });
  const taken = await assembled(applyStep({ to: 'lines', from: 'scan', path: 'lines' }));
  expect(taken).toMatchObject({ kind: 'ready', redacted: { count: 25 } });
  expect(taken.kind === 'ready' && taken.redacted?.paths).toEqual(
    Array.from({ length: 20 }, (_, i) => `lines[${i}]`),
  );
});

it('legacy 1216: a hint hides in a binding what a read of the plan hides', async () => {
  const path = `items[?key=='sk-ant-${FAKE}'].id | [0]`;
  const to = `sk-ant-${FAKE}`;
  const step = taking(path, to);
  const { hints } = await judged({ items: [] }, step);
  const [shown] = planAsRead({ steps: [step] }).steps;
  const binding = shown && 'bindings' in shown ? shown.bindings?.[0] : undefined;
  expect(binding?.path).not.toBe(path);
  expect(hints[0]?.unavailableBindings).toEqual([{ reason: 'nothing_selected', ...binding }]);
  expect(JSON.stringify(hints)).not.toContain(FAKE);
});
