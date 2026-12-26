import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type GoalPlan,
  REVIEW_SCORE_MAX,
  REVIEW_WEIGHT_MAX,
  type WorkerResultArtifact,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { resolveOntologyDir } from '../../substrate/ontology/loader.js';
import {
  REVIEWER_MAX_TOKEN_BUDGET,
  REVIEWER_MIN_TOKEN_BUDGET,
  loadReviewerTemplate,
} from '../task/review-task.js';
import { planHints, roundAcceptance } from './plan.js';
import { PLANNER_OUTPUT_PREVIEW_CHARS } from './planner.js';
import {
  REVIEW_ARTIFACT_LABEL_CHARS,
  REVIEW_ARTIFACT_TEXT_CHARS,
  REVIEW_OUTPUT_PREVIEW_CHARS,
  REVIEW_SEALED,
  reviewArtifactTextChars,
  reviewerInput,
  sameModelOf,
  sealReviews,
  sharedArtifactChars,
  stepOutputPreview,
  unsealPlannerPlan,
} from './review.js';

/**
 * Unit tests for S11 GO18's pure rules (`review.ts`, `plan.ts`): how a plan reads with its reviews
 * sealed for the goal planner (F5), what a planner's proposal stands for once unsealed (the
 * `[redacted]` rule, independent review N7), the same-model flag (N5), and what a plan checked by
 * reviews alone tells whoever confirms it (N4).
 */

const WORKER = { definitionId: '6f1c2d0e-5b7a-4c3e-9d21-0a1b2c3d4e5f', version: 1 };
const REVIEW = {
  kind: 'review' as const,
  key: 'quality',
  subjects: ['draft'],
  criteria: [
    { key: 'clear', description: 'A reader new to the topic follows it', weight: 3 },
    { key: 'complete', description: 'Every section the outline names is there', weight: 1 },
  ],
  passAt: 75,
};
const OBSERVE = {
  kind: 'observe_predicate' as const,
  key: 'published',
  check: {
    gatekeeperId: '0d7e6a51-2c34-4b8f-9e10-3f2a1b0c9d8e',
    operation: 'site.page',
    params: { slug: 'report' },
    expect: { path: 'status', op: 'eq' as const, value: 'live' },
  },
};
const PLAN: GoalPlan = {
  steps: [{ key: 'draft', worker: WORKER, input: { topic: 'q3' }, maxAttempts: 1 }],
  acceptance: [OBSERVE, REVIEW],
};

describe('sealReviews (S11 GO18 F5)', () => {
  it('replaces each review’s criteria and pass line, and keeps its key, subjects and every other check', () => {
    const sealed = sealReviews(PLAN);
    expect(sealed.acceptance).toEqual([
      OBSERVE,
      { ...REVIEW, criteria: REVIEW_SEALED, passAt: REVIEW_SEALED },
    ]);
    expect(JSON.stringify(sealed)).not.toContain('A reader new to the topic');
    // The plan it was given is left as it is.
    expect(PLAN.acceptance?.[1]).toBe(REVIEW);
  });

  it('leaves a plan with no review — or anything that is not a plan — as it is', () => {
    const plain = { ...PLAN, acceptance: [OBSERVE] };
    expect(sealReviews(plain)).toBe(plain);
    expect(sealReviews(null)).toBeNull();
    expect(sealReviews('cut short')).toBe('cut short');
  });
});

describe('unsealPlannerPlan (S11 GO18 F5, independent review N7)', () => {
  const read = sealReviews(PLAN);

  it('a sealed review sent back exactly as read is the stored one', () => {
    const proposed = { ...read, steps: [{ ...PLAN.steps[0], maxAttempts: 2 }] };
    const { plan, problems } = unsealPlannerPlan(PLAN, proposed);
    expect(problems).toEqual([]);
    expect((plan as GoalPlan).acceptance).toEqual([OBSERVE, REVIEW]);
  });

  it('a review left out stays out (a change to the goal’s acceptance, for the requester)', () => {
    const { plan, problems } = unsealPlannerPlan(PLAN, { ...read, acceptance: [OBSERVE] });
    expect(problems).toEqual([]);
    expect((plan as GoalPlan).acceptance).toEqual([OBSERVE]);
  });

  it('refuses a sealed review changed in any way, or under a key the plan has no review of', () => {
    const sealedReview = read.acceptance?.[1] as Record<string, unknown>;
    for (const changed of [
      { ...sealedReview, subjects: ['draft', 'other'] },
      { ...sealedReview, passAt: 10 },
      { ...sealedReview, model: 'some-model' },
      { ...sealedReview, key: 'renamed' },
    ]) {
      const { problems } = unsealPlannerPlan(PLAN, { ...read, acceptance: [OBSERVE, changed] });
      expect(problems).toEqual([
        {
          path: 'output.plan.acceptance.1',
          message: expect.stringContaining('the goal planner writes none'),
        },
      ]);
    }
  });

  it('refuses a review the planner writes itself — whole criteria included', () => {
    const own = { ...REVIEW, key: 'mine', passAt: 10 };
    const { problems } = unsealPlannerPlan(PLAN, {
      ...read,
      acceptance: [...(read.acceptance ?? []), own],
    });
    expect(problems.map((problem) => problem.path)).toEqual(['output.plan.acceptance.2']);
    // The stored review copied whole (the planner never reads it) is no different.
    const copied = unsealPlannerPlan(PLAN, { ...read, acceptance: [OBSERVE, REVIEW] });
    expect(copied.problems.map((problem) => problem.path)).toEqual(['output.plan.acceptance.1']);
  });

  it('passes anything that is not a plan through for the plan checks to refuse', () => {
    expect(unsealPlannerPlan(PLAN, 'not a plan')).toEqual({ plan: 'not a plan', problems: [] });
    expect(unsealPlannerPlan(PLAN, { steps: [] })).toEqual({ plan: { steps: [] }, problems: [] });
  });
});

describe('sameModelOf (S11 GO18, independent review N5)', () => {
  it('true when a reviewed step ran on the reviewer’s model — two defaults count as the same', () => {
    expect(sameModelOf('m-1', [{ model: 'm-2' }, { model: 'm-1' }])).toBe(true);
    expect(sameModelOf(null, [{ model: null }])).toBe(true);
  });

  it('null when one ran on the default and the other names a model — the default may be it', () => {
    expect(sameModelOf(null, [{ model: 'm-1' }])).toBeNull();
    expect(sameModelOf('m-1', [{ model: null }, { model: 'm-2' }])).toBeNull();
  });

  it('false when every model is named and none is the reviewer’s', () => {
    expect(sameModelOf('m-1', [{ model: 'm-2' }, { model: 'm-3' }])).toBe(false);
  });
});

describe('a plan checked by reviews (S11 GO18, independent review N4)', () => {
  const STATEMENT = 'publish the quarterly report';
  const asked = { kind: 'requester_confirm' as const, key: 'ok', prompt: 'Reads well?' };

  it('reviews alone: the round is the reviews, and the plan says the goal is achieved on a model’s scores', () => {
    const reviewsOnly = { ...PLAN, acceptance: [REVIEW] };
    expect(roundAcceptance(reviewsOnly, STATEMENT)).toEqual([REVIEW]);
    expect(planHints(reviewsOnly, { acts: false })).toEqual([
      { code: 'review_only', message: expect.stringContaining('on a model’s scores alone') },
    ]);
  });

  it('with a confirmation, it is achieved when the reviews pass and the requester confirms; with a check the platform makes, no hint', () => {
    const confirmed = { ...PLAN, acceptance: [REVIEW, asked] };
    expect(roundAcceptance(confirmed, STATEMENT)).toEqual([REVIEW, asked]);
    expect(planHints(confirmed, { acts: false })).toEqual([
      {
        code: 'review_and_confirm',
        message: expect.stringContaining('its reviews pass and the requester then confirms it'),
      },
    ]);
    expect(
      planHints({ ...PLAN, acceptance: [asked] }, { acts: false }).map((hint) => hint.code),
    ).toEqual(['requester_confirm_only']);
    expect(roundAcceptance(PLAN, STATEMENT)).toEqual([OBSERVE, REVIEW]);
    expect(planHints(PLAN, { acts: true })).toEqual([]);
  });
});

// #481 on #1102: the prompts write the platform's numbers out; they stay the platform's.
describe('the prompts say the platform’s scoring numbers', () => {
  const flat = (text: string) => text.replace(/\s+/g, ' ');

  it('the reviewer’s template scores 0 to the score maximum', async () => {
    const template = await loadReviewerTemplate();
    const prompt = flat(String(template.definition.systemPrompt));
    expect(prompt).toContain(
      `Score 0 when the criterion is not met at all and ${REVIEW_SCORE_MAX} when`,
    );
  });

  it('the entry template gives a criterion’s weight as 1 to the weight maximum', async () => {
    const entry = flat(await readFile(join(resolveOntologyDir(), 'entry-agent.yaml'), 'utf8'));
    expect(entry).toContain(`a \`weight\` of 1 to ${REVIEW_WEIGHT_MAX})`);
  });
});

describe('stepOutputPreview — the planner’s cut (legacy 834)', () => {
  const EMOJI = '\u{1F600}';
  const MAX = PLANNER_OUTPUT_PREVIEW_CHARS;

  it('keeps an output that fits whole, and cuts one that does not before an emoji it would split', () => {
    const fits = { note: `short ${EMOJI}` };
    expect(stepOutputPreview(fits, MAX)).toBe(fits);
    const output = { note: `${'x'.repeat(MAX - '{"note":"'.length - 1)}${EMOJI} and more` };
    expect(JSON.stringify(output).charCodeAt(MAX - 1)).toBe(0xd83d);
    expect(stepOutputPreview(output, MAX)).toEqual({
      cutShort: true,
      json: `${JSON.stringify(output).slice(0, MAX - 1)}…`,
    });
  });
});

describe('reviewerInput — a step output cut where an emoji falls (legacy 834)', () => {
  it('ends before the emoji, never in half of it: the input is text `jsonb` stores', () => {
    const EMOJI = '\u{1F600}';
    // `"` + filler puts the emoji's first half last before the cut.
    const output = `${'x'.repeat(REVIEW_OUTPUT_PREVIEW_CHARS - 2)}${EMOJI} and more`;
    expect(JSON.stringify(output).charCodeAt(REVIEW_OUTPUT_PREVIEW_CHARS - 1)).toBe(0xd83d);

    const input = reviewerInput(
      { statement: 'write the report' },
      REVIEW,
      [{ key: 'draft', status: 'succeeded', attempt: 1, taskId: null, output, artifacts: [] }],
      new Set(),
    );
    const [subject] = input.subjects as { output: { cutShort: boolean; json: string } }[];
    expect(subject?.output).toEqual({
      cutShort: true,
      json: `"${'x'.repeat(REVIEW_OUTPUT_PREVIEW_CHARS - 2)}…`,
    });
    expect(JSON.stringify(input)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
  });
});

describe('reviewerInput — a step’s report as every read shows it (legacy 1173)', () => {
  const read = (
    subject: { output?: unknown; artifacts?: readonly WorkerResultArtifact[] },
    key = 'draft',
  ) => {
    const input = reviewerInput(
      { statement: 'set the service up' },
      REVIEW,
      [
        {
          key,
          status: 'succeeded',
          attempt: 1,
          taskId: null,
          output: subject.output ?? null,
          artifacts: subject.artifacts ?? [],
        },
      ],
      new Set(),
    );
    const [first] = input.subjects as {
      output: unknown;
      artifacts: { path: string; content: string | null; cutShort?: true }[];
    }[];
    if (!first) throw new Error('no subject');
    return { ...first, rules: input.rules as string[] };
  };

  it('hides a value under a secret-named field of an output, and leaves what is missing missing', () => {
    expect(
      read({
        output: {
          db: { host: 'db-1', password: 'plain-word-1' },
          backup: { password: null },
          mirror: { password: '' },
          config: JSON.stringify({ host: 'db-2', password: 'plain-word-2' }),
        },
      }).output,
    ).toEqual({
      db: { host: 'db-1', password: '[redacted]' },
      backup: { password: null },
      mirror: { password: '' },
      config: JSON.stringify({ host: 'db-2', password: '[redacted]' }),
    });
  });

  it('hides it before it cuts an output', () => {
    const output = { password: 'plain-word-1', body: 'x'.repeat(REVIEW_OUTPUT_PREVIEW_CHARS) };
    const cut = read({ output }).output as { cutShort: boolean; json: string };
    expect(cut.cutShort).toBe(true);
    expect(cut.json.startsWith('{"password":"[redacted]","body":"xxx')).toBe(true);
  });

  it('a cut leaves an output what it was: nothing missing reads as hidden, nothing after it is lost', () => {
    const output = {
      token: null,
      credentials: { login: 'plain-word-1', rotated: true },
      hasPassword: false,
      body: 'x'.repeat(REVIEW_OUTPUT_PREVIEW_CHARS),
    };
    const cut = read({ output }).output as { cutShort: boolean; json: string };
    expect(
      cut.json.startsWith(
        '{"token":null,"credentials":{"login":"[redacted]","rotated":true},"hasPassword":false,"body":"xxx',
      ),
    ).toBe(true);
  });

  it('hides it in an artifact that is JSON text, before it cuts one', () => {
    const settings = (body: string) =>
      JSON.stringify({ host: 'db-1', credentials: { login: 'plain-word-1' }, body }, null, 2);
    const [whole, cut] = read({
      artifacts: [
        { path: 'settings.json', content: settings('short') },
        { path: 'long.json', content: settings('x'.repeat(REVIEW_ARTIFACT_TEXT_CHARS)) },
      ],
    }).artifacts;
    expect(whole?.content).toContain('"login": "[redacted]"');
    expect(whole?.content).toContain('"body": "short"');
    expect(cut?.cutShort).toBe(true);
    for (const artifact of [whole, cut]) {
      expect(artifact?.content).toContain('"host": "db-1"');
      expect(artifact?.content).toContain('[redacted]');
      expect(artifact?.content).not.toContain('plain-word');
    }
  });

  it('a step key that reads like a credential hides nothing', () => {
    expect(read({ output: { rotated: true, on: 'gateway-1' } }, 'rotate_token').output).toEqual({
      rotated: true,
      on: 'gateway-1',
    });
  });

  it('the goal’s statement keeps the value rule: it is refused with a secret when it is written', () => {
    const { goal } = reviewerInput(
      { statement: 'log in with PGPASSWORD=FAKEabcdefghijklmnopqrstuvwxyz' },
      REVIEW,
      [],
      new Set(),
    );
    expect(goal).toEqual({ statement: 'log in with PGPASSWORD=[redacted]' });
  });

  it('tells the reviewer that a hidden value was given', () => {
    expect(read({}).rules).toContainEqual(expect.stringMatching(/\[redacted\].*never .*missing/));
    // Legacy 1182: what a criterion compares with but the reviewer was not given.
    expect(read({}).rules).toContainEqual(expect.stringMatching(/not given.*scored null.*never/));
  });
});

describe('reviewerInput — the reviewed steps’ artifacts (legacy 1150)', () => {
  const read = (bySubject: Record<string, readonly WorkerResultArtifact[]>) =>
    reviewerInput(
      { statement: 'write the report' },
      REVIEW,
      Object.entries(bySubject).map(([key, artifacts]) => ({
        key,
        status: 'succeeded',
        attempt: 1,
        taskId: null,
        output: null,
        artifacts,
      })),
      new Set(),
    ).subjects as {
      artifacts: { path: string; description?: string; content: string | null; cutShort?: true }[];
    }[];

  it('gives each artifact’s text whole when it fits, and null for one that left only its path', () => {
    const [subject] = read({
      draft: [
        { path: '/workspace/report.md', description: 'The report', content: '# Q3\n\nSteady.' },
        { path: '/workspace/chart.png' },
      ],
    });
    expect(subject?.artifacts).toEqual([
      { path: '/workspace/report.md', description: 'The report', content: '# Q3\n\nSteady.' },
      { path: '/workspace/chart.png', content: null },
    ]);
  });

  it('holds all of a review’s artifacts to one bound, over every step, and says which are cut', () => {
    const long = 'x'.repeat(REVIEW_ARTIFACT_TEXT_CHARS);
    const [first, second] = read({
      draft: [
        { path: 'a', content: 'short' },
        { path: 'b', content: long },
      ],
      polish: [{ path: 'c'.repeat(REVIEW_ARTIFACT_LABEL_CHARS + 1), content: long }],
    });
    const [short, cut] = first?.artifacts ?? [];
    const [other] = second?.artifacts ?? [];
    expect(short).toEqual({ path: 'a', content: 'short' });
    expect(cut?.cutShort).toBe(true);
    expect(other?.cutShort).toBe(true);
    expect(other?.path).toBe(`${'c'.repeat(REVIEW_ARTIFACT_LABEL_CHARS)}…`);
    const texts = [short, cut, other].map(
      (entry) => (entry?.content ?? '').replace('…', '').length,
    );
    expect(texts.reduce((sum, length) => sum + length, 0)).toBeLessThanOrEqual(
      REVIEW_ARTIFACT_TEXT_CHARS,
    );
    // One whole artifact on its own is never cut.
    expect(read({ draft: [{ path: 'b', content: long }] })[0]?.artifacts).toEqual([
      { path: 'b', content: long },
    ]);
  });

  it('scrubs a secret before it cuts, so a cut through one leaves no part of it', () => {
    const secret = `ghp_${'A1b2C3d4E5f6'.repeat(3)}`;
    const content = `${'x'.repeat(REVIEW_ARTIFACT_TEXT_CHARS - 12)} ${secret} ${'y'.repeat(50)}`;
    const [subject] = read({ draft: [{ path: 'a', content }] });
    expect(subject?.artifacts[0]?.cutShort).toBe(true);
    expect(JSON.stringify(subject)).not.toContain('ghp_');
    // The path and the description likewise.
    const label = `${'x'.repeat(REVIEW_ARTIFACT_LABEL_CHARS - 12)} ${secret}`;
    const [labelled] = read({ draft: [{ path: label, description: label }] });
    expect(labelled?.artifacts[0]?.path).toContain('xxx');
    expect(JSON.stringify(labelled)).not.toContain('ghp_');
  });

  it('never cuts through an emoji', () => {
    const content = `${'x'.repeat(REVIEW_ARTIFACT_TEXT_CHARS - 1)}\u{1F600} and more`;
    expect(JSON.stringify(read({ draft: [{ path: 'a', content }] }))).not.toMatch(
      /\\ud[89a-f][0-9a-f]{2}/i,
    );
  });

  it('gives a reviewer with few tokens less of the text, one with its full budget all of the bound', () => {
    expect(reviewArtifactTextChars(REVIEWER_MAX_TOKEN_BUDGET)).toBe(REVIEW_ARTIFACT_TEXT_CHARS);
    expect(reviewArtifactTextChars(REVIEWER_MIN_TOKEN_BUDGET)).toBe(3333);
  });

  it('shares a total evenly, what the short leave going to the long', () => {
    expect(sharedArtifactChars([], 10)).toEqual([]);
    expect(sharedArtifactChars([3, 4], 10)).toEqual([3, 4]);
    expect(sharedArtifactChars([100, 2, 100], 10)).toEqual([4, 2, 4]);
    expect(sharedArtifactChars([0, 100], 10)).toEqual([0, 10]);
  });
});
