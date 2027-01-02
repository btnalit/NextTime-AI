import { readFile } from 'node:fs/promises';
import { getCapability } from '@nexttime/shared';
import { OWNER_API_KEY, loginAsOwner, signedInOwner } from './lib/auth.js';
import { type Page, expect, test } from './lib/test.js';

/**
 * e2e/goal-detail.spec.ts (S11 GO6): the 目标 list and one goal's page with real content, and the
 * operations on it (confirm card, lifting a hold, ending with a refused note), in a real browser
 * at the widths UX checks (1440, 390). Nothing on the CI stack can propose a goal yet
 * (`propose_goal` is GO5c), so the goal reads are stand-ins answered in the browser (`page.route`,
 * as approval-failure-reason.spec.ts does): `list_goals`, `get_goal`, `get_goal_revision`,
 * `list_goal_unresolved_actions`, and the names they point at (`list_principals`,
 * `list_gatekeepers`, `resolve_refs`); the operations the second suite fires, and the audit read
 * behind 解除锁定, are answered the same way. Everything else on the page is the real stack — the
 * signed-in owner among it (`get_workspace`). Full-page captures land in `test-results/` (uploaded
 * as the `playwright-report-1` artifact) for the UX acceptance to read; they are not a screenshot
 * gate.
 */

const GOAL = '66000000-0000-4000-8000-000000000001';
const GOAL_DONE = '66000000-0000-4000-8000-000000000002';
const GOAL_OTHER = '66000000-0000-4000-8000-000000000003';
const ALICE = '66000000-0000-4000-8000-0000000000a1';
const BOB = '66000000-0000-4000-8000-0000000000b1';
const AGENT = '66000000-0000-4000-8000-0000000000c1';
const GATE = '66000000-0000-4000-8000-0000000000d1';
const WORKER = '66000000-0000-4000-8000-0000000000e1';
const ACTION = '66000000-0000-4000-8000-0000000000f1';
const TASK_FETCH = '66000000-0000-4000-8000-000000000101';
const TASK_APPLY = '66000000-0000-4000-8000-000000000102';
const TASK_FETCH_REWORK = '66000000-0000-4000-8000-000000000103';
const PROCEDURE = '66000000-0000-4000-8000-000000000201';
// GO17b: an earlier goal of alice's that revision 1 was written from.
const PRECEDENT = '66000000-0000-4000-8000-000000000301';

// Within the last hour, so the wall-clock budget reads as it would on a goal running today.
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const T0 = minutesAgo(45);
const T1 = minutesAgo(44);
const T2 = minutesAgo(25);
const T3 = minutesAgo(5);

const worker = { definitionId: WORKER, version: 2 };

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: GOAL,
    status: 'paused',
    pauseReason: 'awaiting_reconcile',
    pausedBy: null,
    pausedByAuthority: null,
    cleanupPending: false,
    outcome: null,
    outcomeBasis: null,
    outcomeDecisionId: null,
    onBehalfOf: ALICE,
    turnId: null,
    statement: '把三台主机的证书都换成新签发的，旧证书确认不再使用后删除',
    currentRevision: 2,
    budget: { maxTokens: 200000, maxSteps: 12, maxRevisions: 3, maxWallClockSeconds: 14400 },
    usage: {
      tokens: 48200,
      tokensCounted: 48200,
      steps: 3,
      revisions: 1,
      plannerTokens: 0,
      plannerRounds: 0,
    },
    stepCounts: {
      pending: 1,
      ready: 0,
      running: 0,
      waiting: 1,
      succeeded: 1,
      failed: 0,
      superseded: 1,
      cancelled: 0,
      skipped: 0,
    },
    createdAt: T0,
    updatedAt: T3,
    confirmedAt: T1,
    endedAt: null,
    readOnly: false,
    awaitingConfirmation: false,
    refutation: null,
    ...overrides,
  };
}

// S11 GO5d-1: fetch declares what it hands back; apply takes its hosts from that output.
const FETCH_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    hosts: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      minItems: 1,
      description: '要换证书的主机',
    },
    expiresInDays: { type: 'integer', minimum: 0 },
  },
  required: ['hosts'],
  additionalProperties: false,
};

const PLAN_V1 = {
  steps: [
    { key: 'fetch', worker, input: { hosts: 3 }, outputSchema: FETCH_OUTPUT_SCHEMA },
    {
      key: 'apply',
      worker,
      dependsOn: ['fetch'],
      maxAttempts: 2,
      bindings: [{ to: 'target.hosts', from: 'fetch', path: 'hosts' }],
    },
    { key: 'notify', worker, dependsOn: ['apply'] },
  ],
  acceptance: [
    {
      kind: 'observe_predicate',
      key: 'certs',
      check: {
        gatekeeperId: GATE,
        operation: 'cert.list',
        expect: { path: 'expiring', op: 'eq', value: 0 },
      },
    },
    { kind: 'requester_confirm', key: 'looks-right', prompt: '证书看起来对' },
  ],
};

const PLAN_V2 = {
  ...PLAN_V1,
  steps: [
    PLAN_V1.steps[0],
    PLAN_V1.steps[1],
    { key: 'remove-old', worker, dependsOn: ['apply'], input: { keep: 'none' } },
  ],
};

function revision(n: 1 | 2) {
  return {
    id: `rev-${n}`,
    goalRunId: GOAL,
    revision: n,
    status: 'accepted',
    basedOnRevision: n === 1 ? null : 1,
    plan: n === 1 ? PLAN_V1 : PLAN_V2,
    proposedBy: n === 1 ? AGENT : ALICE,
    proposer: 'person',
    acceptedBy: 'person',
    reason: n === 1 ? null : '通知改成人工发；旧证书要在换完后删掉',
    decidedBy: ALICE,
    decidedAt: n === 1 ? T1 : T2,
    createdAt: n === 1 ? T0 : T2,
    removals: n === 1 ? {} : { notify: { mode: 'terminate' } },
    hints: [],
    checkedStepKeys: [] as string[],
    // GO5d-2: revision 1 was made from a published Procedure; revision 2 is alice's own edit.
    fromProcedure:
      n === 1
        ? {
            procedureId: PROCEDURE,
            version: 3,
            name: '证书续期',
            parameters: { site: 'main' },
            // Legacy 454: Procedure step 2 had no check of its own, so it became this one.
            confirmCheck: { key: 'looks-right', procedureSteps: [2] },
          }
        : null,
    // GO17b: revision 1 was written from one of alice's earlier goals.
    citedPrecedents:
      n === 1
        ? [
            {
              goalRunId: PRECEDENT,
              statement: '上个月续期主站证书',
              outcome: 'achieved',
              outcomeBasis: 'verified_by_check',
              polarity: 'positive',
              refutedAt: null,
            },
          ]
        : [],
  };
}

function summary(n: 1 | 2) {
  const { plan: _plan, hints: _hints, checkedStepKeys: _checked, ...rest } = revision(n);
  return rest;
}

/** One attempt of a step as `get_goal` reads it (`StepAttemptWire`). */
function attempt(
  n: number,
  taskId: string,
  status: string,
  createdAt: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    attempt: n,
    taskId,
    status,
    createdAt,
    failureReason: null,
    rework: false,
    outputProblems: null,
    outputProblemCount: 0,
    ...overrides,
  };
}

const DETAIL = {
  ...run(),
  planRevision: revision(2),
  revisions: [summary(1), summary(2)],
  steps: [
    {
      id: 'sr-fetch',
      stepKey: 'fetch',
      kind: 'worker',
      introducedInRevision: 1,
      supersededInRevision: null,
      status: 'succeeded',
      waitingReason: null,
      failureCategory: null,
      attemptCount: 2,
      createdAt: T1,
      updatedAt: T2,
      endedAt: T2,
      // The first attempt never handed back an output its contract accepted; the platform redid
      // it once (GO5d-1).
      attempts: [
        attempt(1, TASK_FETCH, 'failed', T1, {
          failureReason: 'no_result',
          outputProblems: [
            { path: 'output.hosts', message: 'expected array, got string' },
            { path: 'output.expiresInDays', message: 'expected integer, got number' },
          ],
          outputProblemCount: 2,
        }),
        attempt(2, TASK_FETCH_REWORK, 'completed', T1, { rework: true }),
      ],
      actions: [],
      output: { hosts: ['web-1', 'web-2', 'web-3'], expiresInDays: 6 },
    },
    {
      id: 'sr-apply',
      stepKey: 'apply',
      kind: 'worker',
      introducedInRevision: 1,
      supersededInRevision: null,
      status: 'waiting',
      waitingReason: 'reconcile',
      failureCategory: null,
      attemptCount: 1,
      createdAt: T2,
      updatedAt: T3,
      endedAt: null,
      attempts: [attempt(1, TASK_APPLY, 'failed', T2, { failureReason: 'worker_failed' })],
      actions: [
        {
          actionRequestId: ACTION,
          status: 'failed',
          failureKind: 'outcome_unknown',
          failureCode: null,
          reconciliation: null,
        },
      ],
      output: null,
    },
    {
      id: 'sr-notify',
      stepKey: 'notify',
      kind: 'worker',
      introducedInRevision: 1,
      supersededInRevision: 2,
      status: 'superseded',
      waitingReason: null,
      failureCategory: null,
      attemptCount: 0,
      createdAt: T1,
      updatedAt: T2,
      endedAt: T2,
      attempts: [],
      actions: [],
      output: null,
    },
    {
      id: 'sr-remove-old',
      stepKey: 'remove-old',
      kind: 'worker',
      introducedInRevision: 2,
      supersededInRevision: null,
      status: 'pending',
      waitingReason: null,
      failureCategory: null,
      attemptCount: 0,
      createdAt: T2,
      updatedAt: T2,
      endedAt: null,
      attempts: [],
      actions: [],
      output: null,
    },
  ],
  acceptance: {
    rounds: [],
    steps: [],
    absenceBaselines: [],
    baselinesRequired: true,
    checkBaselines: [],
    overriddenChecks: [],
  },
  leftovers: null,
  trialApprovals: [],
  planner: null,
  planningRounds: [],
  requesterAgentsPaused: false,
  refutations: [],
};

const UNRESOLVED = [
  {
    actionRequestId: ACTION,
    stepRunId: 'sr-apply',
    stepKey: 'apply',
    gatekeeperId: GATE,
    actionKindTag: 'cert.replace',
    failedAt: T3,
    needs: 'finding',
    platformCheck: null,
  },
];

const GOALS = [
  run(),
  run({
    id: GOAL_DONE,
    status: 'completed',
    pauseReason: null,
    outcome: 'achieved',
    outcomeBasis: 'verified_by_check',
    statement: '给备份库加一块盘并确认挂载',
    currentRevision: 1,
    usage: {
      tokens: 9100,
      tokensCounted: 9100,
      steps: 2,
      revisions: 0,
      plannerTokens: 0,
      plannerRounds: 0,
    },
    stepCounts: { ...run().stepCounts, pending: 0, waiting: 0, succeeded: 2, superseded: 0 },
    endedAt: T3,
  }),
  run({
    id: GOAL_OTHER,
    status: 'running',
    pauseReason: null,
    onBehalfOf: BOB,
    statement: '升级数据库到下一个小版本',
    currentRevision: 1,
    usage: {
      tokens: 1200,
      tokensCounted: 1200,
      steps: 1,
      revisions: 0,
      plannerTokens: 0,
      plannerRounds: 0,
    },
  }),
];

const NAMES: Record<string, { kind: string; name: string }> = {
  [ALICE]: { kind: 'principal', name: 'alice' },
  [BOB]: { kind: 'principal', name: 'bob' },
  [AGENT]: { kind: 'principal', name: '智能体' },
  [GATE]: { kind: 'gatekeeper', name: 'cert-gate' },
  [WORKER]: { kind: 'workerDefinition', name: 'cert-rotator' },
  [ACTION]: { kind: 'actionRequest', name: 'cert.replace' },
  [TASK_FETCH]: { kind: 'task', name: 'cert-rotator' },
  [TASK_APPLY]: { kind: 'task', name: 'cert-rotator' },
  [TASK_FETCH_REWORK]: { kind: 'task', name: 'cert-rotator' },
};

/** A stand-in's answer, checked first against the capability's own result contract (review of
 *  #683): when the contract changes, the stand-in fails here instead of the page going green on a
 *  shape the kernel no longer sends. */
function answer(name: string, result: unknown) {
  const contract = getCapability(name)?.resultSchema;
  if (!contract) throw new Error(`no result contract for ${name}`);
  return { json: { ok: true, result: contract.parse(result) } };
}

const member = (id: string, displayName: string) => ({
  id,
  kind: 'human',
  role: 'member',
  displayName,
  createdAt: T0,
  hasApiKey: true,
  disabledAt: null,
  internal: false,
});

async function answerGoalReads(page: Page): Promise<void> {
  await page.route('**/api/cap/list_goals', (route) =>
    route.fulfill(answer('list_goals', { items: GOALS })),
  );
  await page.route('**/api/cap/get_goal', (route) => route.fulfill(answer('get_goal', DETAIL)));
  await page.route('**/api/cap/get_goal_revision', async (route) => {
    const body = route.request().postDataJSON() as { revision?: number } | null;
    const n = body?.revision === 2 ? 2 : 1;
    await route.fulfill(answer('get_goal_revision', revision(n)));
  });
  await page.route('**/api/cap/list_goal_unresolved_actions', (route) =>
    route.fulfill(answer('list_goal_unresolved_actions', { items: UNRESOLVED })),
  );
  // Legacy 474: the Procedure the plan was made from, for what its start parameter is.
  await page.route('**/api/cap/list_procedures', (route) =>
    route.fulfill(
      answer('list_procedures', {
        items: [
          {
            id: PROCEDURE,
            version: 3,
            status: 'published',
            name: '证书续期',
            description: '续期一个站点的证书',
            steps: [],
            parameters: {
              type: 'object',
              properties: { site: { type: 'string', description: '要续期的站点' } },
            },
            proposedBy: ALICE,
          },
        ],
      }),
    ),
  );
  await page.route('**/api/cap/list_principals', (route) =>
    route.fulfill(
      answer('list_principals', { items: [member(ALICE, 'alice'), member(BOB, 'bob')] }),
    ),
  );
  await page.route('**/api/cap/list_gatekeepers', (route) =>
    route.fulfill(
      answer('list_gatekeepers', {
        items: [
          {
            id: GATE,
            name: 'cert-gate',
            kind: 'http',
            status: 'active',
            operationCount: 2,
            createdAt: T0,
          },
        ],
      }),
    ),
  );
  await page.route('**/api/cap/resolve_refs', async (route) => {
    const body = route.request().postDataJSON() as { ids?: string[] } | null;
    const items = (body?.ids ?? []).flatMap((id) => {
      const ref = NAMES[id];
      return ref ? [{ id, ...ref }] : [];
    });
    await route.fulfill(answer('resolve_refs', { items }));
  });
}

test.describe('S11 GO6: a goal’s pages with content (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const width of [1440, 390] as const) {
    test(`list and detail read at ${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      await loginAsOwner(page);

      await page.goto('/#/work/goals');
      const rows = page.getByTestId('goal-row');
      await expect(rows).toHaveCount(3, { timeout: 15_000 });
      await expect(page.getByTestId('goals-requester-filter')).toBeVisible();
      await expect(rows.first()).toContainText('alice');
      await page.screenshot({
        path: testInfo.outputPath(`goals-list-${width}.png`),
        fullPage: true,
      });

      // Console batch 11b: the filter is in the address, so going back from a goal finds it again.
      await page.getByRole('tab', { name: /已暂停/ }).click();
      const paused = await rows.count();
      expect(paused).toBeLessThan(3);
      await expect(page).toHaveURL(/#\/work\/goals\?status=paused$/);
      await rows.first().getByRole('link').click();
      await expect(page).toHaveURL(/#\/work\/goals\/[0-9a-f-]+$/);
      await page.goBack();
      await expect(rows).toHaveCount(paused);
      await page.getByRole('tab', { name: /^全部 ?3/ }).click();
      await expect(rows).toHaveCount(3);

      await rows.first().getByRole('link').click();
      await expect(page).toHaveURL(new RegExp(`#/work/goals/${GOAL}$`));
      // Three steps in the plan in force; the one revision 2 replaced sits folded below them.
      await expect(
        page.locator('[data-testid="goal-step"]:not([data-step-status="superseded"])'),
      ).toHaveCount(3, { timeout: 15_000 });
      await expect(
        page.locator('[data-testid="goal-step"][data-step-status="superseded"]'),
      ).toBeHidden();
      await expect(page.getByTestId('goal-state-note')).toContainText('有动作结果不明');
      await expect(page.getByTestId('goal-unresolved-check')).toContainText('删除');
      await expect(page.getByTestId('goal-step-waiting')).toBeVisible();
      // GO5d-1: apply's input comes from fetch's output; fetch's first attempt was refused and
      // redone once by the platform.
      await expect(page.getByTestId('goal-step-binding')).toHaveText(
        '输入 target.hosts 来自步骤 fetch 输出的 hosts',
      );
      await expect(page.getByTestId('goal-step-attempt-rework')).toHaveCount(1);
      await expect(page.getByTestId('goal-step-attempt-problems')).toContainText('output.hosts');
      const contract = page.getByTestId('goal-step-output-contract');
      // Its own summary: the schema's disclosure nested inside has one too.
      await contract.locator(':scope > summary').click();
      await expect(contract.getByTestId('output-contract-field')).toHaveCount(2);
      const output = page.getByTestId('goal-step-output');
      await output.locator('summary').click();
      await expect(output).toContainText('web-2');
      await expect(page.getByTestId('goal-revision')).toHaveCount(2);
      // GO5d-2: where the plan came from, on the plan and on revision 1, linked to the Procedure.
      await expect(page.getByTestId('goal-plan-source')).toHaveText('由流程 证书续期 v3 生成');
      await expect(page.getByTestId('goal-plan-source-link')).toHaveAttribute(
        'href',
        `#/govern/catalog/procedures/${PROCEDURE}`,
      );
      await expect(page.getByTestId('goal-revision-from-procedure')).toHaveCount(1);
      // GO17b: and the earlier goal it was written from, opening that goal's page.
      const precedents = page.getByTestId('goal-revision-precedents');
      await expect(precedents).toHaveText('参考了先例上个月续期主站证书（达成，平台检查通过）');
      await expect(precedents.getByRole('listitem')).toHaveCount(1);
      await expect(precedents.getByRole('link', { name: '上个月续期主站证书' })).toHaveAttribute(
        'href',
        `#/work/goals/${PRECEDENT}`,
      );
      // Legacy 454: the start parameters it was made with, and where the requester's
      // confirmation came from.
      await expect(page.getByTestId('goal-plan-parameters')).toHaveText('要续期的站点 site = main');
      await expect(page.getByTestId('goal-revision-parameters')).toHaveText(
        '要续期的站点 site = main',
      );
      await expect(page.getByTestId('goal-check-procedure-steps').first()).toContainText(
        '来自流程第 2 步',
      );
      // The owner on alice's paused goal: hold it or cancel it, record what was found about the
      // action; resuming it is alice's alone.
      await expect(page.getByTestId('goal-op-hold')).toBeVisible();
      await expect(page.getByTestId('goal-op-cancel')).toBeVisible();
      await expect(page.getByTestId('goal-op-resume')).toHaveCount(0);
      await expect(page.getByTestId('goal-reconcile-record')).toBeVisible();

      const diff = page.getByTestId('goal-revision-diff').first();
      await diff.locator('summary').click();
      await expect(diff.getByTestId('goal-revision-diff-body')).toContainText('remove-old');
      await page.screenshot({
        path: testInfo.outputPath(`goal-detail-${width}.png`),
        fullPage: true,
      });
    });
  }
});

// Plan 2026-12-23 B3: a report handed back as one string of a step's output. The image and the raw
// HTML stay text; the page asks no other host for anything.
const REPORT = `# 证书巡检报告

**三台主机的证书在 6 天内到期**，建议本周内续期。下面是逐台的结果和建议的先后。

## 逐台结果

| 主机 | 证书 | 剩余天数 | 建议 |
| --- | --- | --- | --- |
| web-1 | 主站 | 6 | 先续期 |
| web-2 | 主站 | 6 | 与 web-1 同一批 |
| web-3 | 静态资源 | 21 | 下周再处理 |

## 建议的先后

1. 先在 web-1 上续期并检查。
2. 没有问题再处理 web-2。

> 续期会重新加载服务，请避开业务高峰。

检查用的命令：

\`\`\`sh
openssl s_client -connect web-1:443
\`\`\`

<b>原样显示</b> ![示意图](https://images.invalid/cert.png)
`;

test.describe('Plan B3: a step’s report reads as a document (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const width of [1440, 390] as const) {
    test(`read, copy and download it at ${width}`, async ({ page, context }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      await page.route('**/api/cap/get_goal', (route) =>
        route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            steps: DETAIL.steps.map((step) =>
              step.stepKey === 'fetch' && step.output
                ? { ...step, output: { ...step.output, report: REPORT } }
                : step,
            ),
          }),
        ),
      );
      const outside: string[] = [];
      page.on('request', (request) => {
        if (request.url().includes('images.invalid')) outside.push(request.url());
      });
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await loginAsOwner(page);
      await page.goto(`/#/work/goals/${GOAL}`);

      const output = page.getByTestId('goal-step-output');
      await output.getByText('这一步交回的输出').click({ timeout: 15_000 });
      const text = output.getByTestId('output-text');
      await expect(text.getByRole('heading', { name: '证书巡检报告', level: 3 })).toBeVisible();
      await expect(text.getByRole('row')).toHaveCount(4);
      await expect(text).toContainText('<b>原样显示</b>');
      await expect(text.locator('img')).toHaveCount(0);

      await text.getByRole('button', { name: '复制 report' }).click();
      await expect(text.getByTestId('output-text-outcome')).toHaveText('已复制');
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(REPORT);

      const download = page.waitForEvent('download');
      await text.getByRole('button', { name: '下载 report' }).click();
      const file = await download;
      expect(file.suggestedFilename()).toBe('fetch-report.md');
      expect(await readFile(await file.path(), 'utf8')).toBe(REPORT);

      await output.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`goal-step-report-${width}.png`) });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBe(0);

      await output.getByRole('tab', { name: '原始数据' }).click();
      await expect(output).toContainText('"expiresInDays": 6');
      expect(outside).toEqual([]);
    });
  }
});

// A3: the plan names `fetch`'s report as what the goal hands its requester.
test.describe('A3: a goal’s page opens with its deliverable (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  const plan = {
    ...PLAN_V2,
    steps: [
      {
        ...PLAN_V2.steps[0],
        outputSchema: {
          ...FETCH_OUTPUT_SCHEMA,
          properties: { ...FETCH_OUTPUT_SCHEMA.properties, report: { type: 'string' } },
          required: [...FETCH_OUTPUT_SCHEMA.required, 'report'],
        },
      },
      ...PLAN_V2.steps.slice(1),
    ],
    deliverable: { step: 'fetch', field: 'report' },
  };

  for (const width of [1440, 390] as const) {
    for (const written of [true, false]) {
      const state = written ? 'written' : 'waiting';
      test(`${state} at ${width}`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        await answerGoalReads(page);
        await page.route('**/api/cap/get_goal', (route) =>
          route.fulfill(
            answer('get_goal', {
              ...DETAIL,
              planRevision: { ...revision(2), plan },
              steps: DETAIL.steps.map((step) =>
                step.stepKey !== 'fetch' || step.supersededInRevision !== null
                  ? step
                  : written
                    ? { ...step, output: { ...step.output, report: REPORT } }
                    : { ...step, status: 'running', endedAt: null, output: null },
              ),
            }),
          ),
        );
        await loginAsOwner(page);
        await page.goto(`/#/work/goals/${GOAL}`);

        const card = page.getByTestId('goal-deliverable');
        await expect(card).toHaveAttribute('data-state', written ? 'ready' : 'waiting', {
          timeout: 15_000,
        });
        await expect(card.getByRole('heading', { name: '交付物', level: 2 })).toBeVisible();
        if (written) {
          await expect(card.getByRole('heading', { name: '证书巡检报告', level: 3 })).toBeVisible();
          await expect(card.getByRole('button', { name: '下载 report' })).toBeVisible();
        } else {
          await expect(card).toContainText('步骤「fetch」做完后，这份结果会显示在这里。');
        }
        // Above the overview: the first section of the page that is not a decision to make.
        const top = async (testId: string) =>
          (await page.getByTestId(testId).boundingBox())?.y ?? Number.NaN;
        expect(await top('goal-deliverable')).toBeLessThan(await top('goal-overview'));
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBe(0);
        await page.screenshot({
          path: testInfo.outputPath(`goal-deliverable-${state}-${width}.png`),
          fullPage: true,
        });
      });
    }
  }
});

// GO19: a plan that asks a person and acts itself: a checkpoint, then an operation step.
const PLAN_KINDS = {
  steps: [
    PLAN_V1.steps[0],
    {
      key: 'go',
      kind: 'approval',
      prompt: '三台主机的证书都要换。旧证书换完就失效，确认现在可以换吗？',
      approver: { kind: 'gate', gatekeeperId: GATE },
      timeoutSeconds: 24 * 3600,
      dependsOn: ['fetch'],
    },
    {
      key: 'apply',
      kind: 'operation',
      operation: { gatekeeperId: GATE, name: 'cert.replace' },
      params: { hosts: ['web-1', 'web-2', 'web-3'], reload: true },
      dependsOn: ['go'],
      reconcile: {
        check: {
          gatekeeperId: GATE,
          operation: 'cert.list',
          expect: { path: 'expiring', op: 'eq', value: 0 },
        },
      },
    },
  ],
};

test.describe('GO19: a goal whose plan asks and acts itself (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const width of [1440, 390] as const) {
    test(`each kind of step and why the run stopped read at ${width}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      const waits = { attempts: [], actions: [], attemptCount: 0, output: null };
      await page.route('**/api/cap/get_goal', (route) =>
        route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            pauseReason: 'needs_decision',
            planRevision: {
              ...revision(2),
              plan: PLAN_KINDS,
              hints: [
                {
                  code: 'step_operation_changed',
                  message: 'the definition was replaced',
                  stepKey: 'apply',
                  gatekeeperIds: [GATE],
                  operationName: 'cert.replace',
                },
              ],
              checkedStepKeys: ['apply'],
            },
            steps: [
              DETAIL.steps[0],
              {
                ...DETAIL.steps[0],
                ...waits,
                id: 'sr-go',
                stepKey: 'go',
                kind: 'approval',
                status: 'succeeded',
              },
              {
                ...DETAIL.steps[0],
                ...waits,
                id: 'sr-act',
                stepKey: 'apply',
                kind: 'operation',
                status: 'ready',
                endedAt: null,
              },
            ],
          }),
        ),
      );
      await page.route('**/api/cap/list_goal_unresolved_actions', (route) =>
        route.fulfill(answer('list_goal_unresolved_actions', { items: [] })),
      );
      await loginAsOwner(page);
      await page.goto(`/#/work/goals/${GOAL}`);

      const steps = page.getByTestId('goal-step');
      await expect(steps).toHaveCount(3, { timeout: 15_000 });
      await expect(page.getByTestId('goal-step-kind')).toHaveText(['检查点', '动作步']);
      await expect(page.getByTestId('goal-state-note')).toContainText(
        '步骤「apply」要执行的 cert.replace，定义在计划定下之后换过，这一步没有开始',
      );
      await expect(steps.nth(1)).toContainText('确认现在可以换吗？');
      await expect(steps.nth(1)).toContainText('最多等 24 小时');
      await expect(steps.nth(2)).toContainText('在门「cert-gate」上执行 cert.replace');
      await expect(steps.nth(2)).toContainText('没有开始（被拦下）');
      const params = steps.nth(2).getByTestId('goal-step-operation-params');
      await params.getByText('动作的参数').click();
      await expect(params).toContainText('web-2');
      await page.screenshot({
        path: testInfo.outputPath(`goal-step-kinds-${width}.png`),
        fullPage: true,
      });
    });
  }
});

// OC-0: a plan a later version stored, whose first step it verified by comparing readings; this
// version shows the check and does not make it.
const PLAN_COMPARE = {
  steps: [
    {
      ...PLAN_V1.steps[0],
      acceptance: [
        {
          kind: 'observe_predicate',
          key: 'listed',
          check: {
            gatekeeperId: GATE,
            operation: 'cert.list',
            expect: { path: 'total', op: 'gt', value: 0 },
          },
        },
        {
          kind: 'observe_compare',
          key: 'as_reported',
          // Two paths with nowhere to break but inside a word.
          reading: { path: 'services[].status.loadBalancer.ingress[].hostname' },
          observe: {
            gatekeeperId: GATE,
            operation: 'cert.list',
            params: { withinDays: 30 },
            path: 'data.result[0].status.loadBalancer.ingress[].hostname',
          },
          relation: 'same_set',
        },
      ],
    },
  ],
};

test.describe('OC-0: a goal with a check this version does not make (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const width of [1440, 390] as const) {
    test(`the check and why the run stopped read at ${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      const owner = (await signedInOwner(page)).id;
      await page.route('**/api/cap/get_goal', async (route) => {
        const ownerId = await owner;
        NAMES[ownerId] = { kind: 'principal', name: 'owner' };
        await route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            onBehalfOf: ownerId,
            pauseReason: 'needs_decision',
            planRevision: { ...revision(2), plan: PLAN_COMPARE },
            steps: [
              {
                ...DETAIL.steps[0],
                status: 'waiting',
                waitingReason: 'acceptance',
                endedAt: null,
              },
            ],
          }),
        );
      });
      await page.route('**/api/cap/list_goal_unresolved_actions', (route) =>
        route.fulfill(answer('list_goal_unresolved_actions', { items: [] })),
      );
      await loginAsOwner(page);
      await page.goto(`/#/work/goals/${GOAL}`);

      await expect(page.getByTestId('goal-state-note')).toContainText(
        '步骤「fetch」的验收里有读数对照检查，这个版本的平台不做这种检查。平台升级到能做它的版本后按「继续」，或者取消目标。',
        { timeout: 15_000 },
      );
      const step = page.getByTestId('goal-step');
      await expect(step).toHaveCount(1);
      await expect(step).toContainText('读数对照');
      await expect(step).toContainText(
        '在门「cert-gate」上以参数 {"withinDays":30} 观察 cert.list',
      );
      await expect(step).toContainText(
        '要和这一步报告的 services[].status.loadBalancer.ingress[].hostname 是同一组',
      );
      await expect(step).toContainText('等平台升级后再验收');
      await expect(step).not.toContainText('平台正在验收这一步');
      // Shown and waiting, with why: what the page says elsewhere sends its requester to it.
      await expect(page.getByTestId('goal-op-revise')).toBeDisabled();
      await expect(page.locator('#goal-op-revise-wait')).toContainText('编辑器装不下它');
      // The check's sentence breaks inside a path rather than widening the page.
      await step.getByText('这一步的验收检查').click();
      await expect(step.getByTestId('goal-step-check').last()).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBe(0);
      await page.screenshot({
        path: testInfo.outputPath(`goal-check-compare-${width}.png`),
        fullPage: true,
      });
    });
  }
});

// Legacy 1216: the step a run paused at takes a value of an earlier step's output that holds a
// suspected credential.
const LONG_PATH = 'config.certificate_rotation.previous_fingerprint_sha256';
const PLAN_BOUND = {
  steps: [
    PLAN_V1.steps[0],
    {
      ...PLAN_V1.steps[1],
      bindings: [
        { to: 'hosts', from: 'fetch', path: 'hosts' },
        { to: 'notes', from: 'fetch', path: 'config.notes' },
        { to: 'previous', from: 'fetch', path: LONG_PATH },
      ],
    },
  ],
};

test.describe('Legacy 1216: a goal paused at a step whose input holds a suspected credential (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const width of [1440, 390] as const) {
    test(`which step, which value, why and what to do read at ${width}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      await page.route('**/api/cap/get_goal', (route) =>
        route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            pauseReason: 'needs_decision',
            planRevision: {
              ...revision(2),
              plan: PLAN_BOUND,
              checkedStepKeys: ['apply'],
              hints: [
                {
                  code: 'step_binding_unavailable',
                  message: 'step apply: bindings[1] …',
                  stepKey: 'apply',
                  unavailableBindings: [
                    {
                      reason: 'credential_redacted',
                      to: 'notes',
                      from: 'fetch',
                      path: 'config.notes',
                    },
                    {
                      reason: 'credential_redacted',
                      to: 'previous',
                      from: 'fetch',
                      path: LONG_PATH,
                    },
                  ],
                },
              ],
            },
            steps: [
              DETAIL.steps[0],
              {
                ...DETAIL.steps[0],
                attempts: [],
                actions: [],
                attemptCount: 0,
                output: null,
                id: 'sr-bound',
                stepKey: 'apply',
                status: 'ready',
                endedAt: null,
              },
            ],
          }),
        ),
      );
      await page.route('**/api/cap/list_goal_unresolved_actions', (route) =>
        route.fulfill(answer('list_goal_unresolved_actions', { items: [] })),
      );
      await loginAsOwner(page);
      await page.goto(`/#/work/goals/${GOAL}`);

      await expect(page.getByTestId('goal-state-note')).toContainText(
        '步骤「apply」没有开始。它要取步骤「fetch」交回的结果，里面有疑似密钥的内容',
        { timeout: 15_000 },
      );
      await expect(page.getByTestId('goal-step-hint')).toContainText(
        '取不到步骤「fetch」输出的「config.notes」',
      );
      await expect(page.getByTestId('goal-step').nth(1)).toContainText('输入里有疑似密钥');
      // UX on #1962: the note stands apart from the first step, and a long path wraps.
      const [note, first] = await Promise.all([
        page.getByTestId('goal-step-hint').boundingBox(),
        page.getByTestId('goal-step').first().boundingBox(),
      ]);
      expect((first?.y ?? 0) - ((note?.y ?? 0) + (note?.height ?? 0))).toBeGreaterThanOrEqual(8);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBe(0);
      await page.screenshot({
        path: testInfo.outputPath(`goal-binding-unavailable-${width}.png`),
        fullPage: true,
      });
    });
  }
});

test.describe('S11 GO6: operations on a goal (stand-in reads and operations)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  for (const width of [1440, 390] as const) {
    test(`confirm card, lifting a hold and a refused note at ${width}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      const owner = (await signedInOwner(page)).id;
      let detail: (ownerId: string) => unknown = () => DETAIL;
      let unresolved: unknown[] = [];
      await page.route('**/api/cap/get_goal', async (route) => {
        const ownerId = await owner;
        NAMES[ownerId] = { kind: 'principal', name: 'owner' };
        await route.fulfill(answer('get_goal', detail(ownerId)));
      });
      await page.route('**/api/cap/list_goal_unresolved_actions', (route) =>
        route.fulfill(answer('list_goal_unresolved_actions', { items: unresolved })),
      );
      const fired: { name: string; params: unknown }[] = [];
      const operations: Record<string, unknown> = {
        confirm_goal: { goalRunId: GOAL, status: 'running', changed: true, createdStepRunIds: [] },
        release_goal_hold: { goalRunId: GOAL, status: 'paused', changed: true },
      };
      for (const [name, result] of Object.entries(operations)) {
        await page.route(`**/api/cap/${name}`, async (route) => {
          fired.push({ name, params: route.request().postDataJSON() });
          await route.fulfill(answer(name, result));
        });
      }
      await page.route('**/api/cap/end_goal', async (route) => {
        fired.push({ name: 'end_goal', params: route.request().postDataJSON() });
        await route.fulfill({
          status: 400,
          json: {
            ok: false,
            error: {
              code: 'credentials_in_text',
              message: 'note: looks like it carries a credential',
              details: { field: 'note', suspectedSecretValues: 1 },
            },
          },
        });
      });
      await page.route('**/api/cap/audit_query', (route) =>
        route.fulfill(
          answer('audit_query', {
            items: [
              {
                id: 'audit-hold',
                actorPrincipalId: BOB,
                action: 'goal_run.pause',
                resourceType: 'goal_run',
                resourceId: GOAL,
                payload: { pausedByAuthority: 'owner' },
                createdAt: T1,
                // Batch D3: the owner paused it from the console.
                actingThrough: 'person',
                actingSessionId: null,
                actingName: null,
              },
            ],
          }),
        ),
      );
      await loginAsOwner(page);

      // 1. The owner's own proposal: the confirm card says what confirming starts.
      const proposal = {
        ...revision(1),
        status: 'proposed',
        acceptedBy: null,
        decidedBy: null,
        decidedAt: null,
      };
      detail = (ownerId) => ({
        ...DETAIL,
        ...run({ status: 'proposed', pauseReason: null, currentRevision: null, confirmedAt: null }),
        onBehalfOf: ownerId,
        planRevision: proposal,
        revisions: [
          { ...summary(1), status: 'proposed', acceptedBy: null, decidedBy: null, decidedAt: null },
        ],
        steps: [],
        usage: {
          tokens: 0,
          tokensCounted: 0,
          steps: 0,
          revisions: 0,
          plannerTokens: 0,
          plannerRounds: 0,
        },
      });
      await page.goto(`/#/work/goals/${GOAL}`);
      await page.getByTestId('goal-op-confirm').click({ timeout: 15_000 });
      const confirm = page.getByTestId('goal-op-confirm-confirm');
      await expect(confirm.getByTestId('confirm-impact')).toContainText('3 个步骤');
      await expect(confirm.getByTestId('confirm-impact')).toContainText(
        '从流程 证书续期 v3 生成，启动参数如下',
      );
      await expect(confirm.getByTestId('confirm-impact')).toContainText(
        '启动参数：要续期的站点（site） = main',
      );
      await expect(confirm.getByTestId('confirm-impact')).toContainText(
        '要你亲自确认「证书看起来对」（验收检查 looks-right），来自流程第 2 步',
      );
      await expect(page.getByTestId('goal-op-reject')).toBeVisible();
      // S11 GO9a/GO9b: the goal planner's leave is offered on the confirm card, as three choices;
      // proposals for the requester to decide is the default.
      await expect(confirm.getByTestId('goal-op-confirm-planner').getByRole('radio')).toHaveCount(
        3,
      );
      await expect(confirm.getByTestId('goal-op-confirm-planner-propose')).toBeChecked();
      await page.screenshot({
        path: testInfo.outputPath(`goal-confirm-${width}.png`),
        fullPage: true,
      });
      await confirm.getByTestId('confirm-button').click();
      await expect(page.getByTestId('goal-op-done')).toContainText('目标已确认');
      expect(fired.find((call) => call.name === 'confirm_goal')?.params).toEqual({
        goalRunId: GOAL,
        revision: 1,
        planner: 'propose',
      });

      // 2. Alice's goal the owner held: lifting the hold says alice revised the plan since.
      detail = () => ({
        ...DETAIL,
        pauseReason: 'requested',
        pausedBy: BOB,
        pausedByAuthority: 'owner',
      });
      await page.reload();
      await page.getByTestId('goal-op-release').click({ timeout: 15_000 });
      const release = page.getByTestId('goal-op-release-confirm');
      await expect(release.getByTestId('goal-hold-plan')).toContainText('第 2 版');
      await page.screenshot({
        path: testInfo.outputPath(`goal-release-${width}.png`),
        fullPage: true,
      });
      await release.getByTestId('confirm-button').click();
      await expect(page.getByTestId('goal-op-done')).toContainText('锁定已解除');

      // 3. The owner's own paused goal: a note refused for a credential says how to rewrite it.
      detail = (ownerId) => ({
        ...DETAIL,
        onBehalfOf: ownerId,
        pauseReason: 'awaiting_reconcile',
        steps: DETAIL.steps.map((step) =>
          step.stepKey === 'apply' ? { ...step, status: 'failed', waitingReason: null } : step,
        ),
      });
      unresolved = UNRESOLVED;
      await page.reload();
      await expect(page.getByTestId('goal-reconcile-record')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('goal-op-end').click();
      const end = page.getByTestId('goal-op-end-confirm');
      await end.getByTestId('goal-op-note').fill('token=not-a-real-value');
      await end.getByTestId('confirm-button').click();
      await expect(end).toContainText('比如「token 过期了」');
      await expect(end.getByTestId('goal-op-note')).toHaveValue('token=not-a-real-value');
      await page.screenshot({
        path: testInfo.outputPath(`goal-end-refused-${width}.png`),
        fullPage: true,
      });
    });
  }
});

/**
 * S11 「门确认不存在」 B: a goal that removes the old certificates, judged by absence checks — the
 * goal's (the old certificate is gone) and remove-old's own (its host binding is gone). Beside each,
 * and on the confirm card, what its "not there" rests on: the answers the Operation declares mean
 * so and who confirmed, publishing it, that the gate's credentials can see what it looks up — or,
 * for an Operation nobody confirmed, that the platform does not make the check. B-c: under each,
 * how the platform's look before the goal's work went (`absenceBaselines`). `list_operations` is a
 * stand-in like the goal reads.
 */
test.describe('S11 「门确认不存在」 B: absence checks on a goal (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  const OLD_CERT = { gatekeeperId: GATE, operation: 'cert.get', params: { serial: 'old-2025' } };
  const PLAN_ABSENT = {
    steps: [
      PLAN_V2.steps[0],
      PLAN_V2.steps[1],
      {
        ...PLAN_V2.steps[2],
        acceptance: [
          {
            kind: 'observe_absent',
            key: 'binding-gone',
            check: { gatekeeperId: GATE, operation: 'binding.get', params: { host: 'web-1' } },
          },
        ],
        // S11 「门确认不存在」 reconcile: a lost removal is checked with the same call.
        reconcile: [
          {
            action: { gatekeeperId: GATE, operation: 'binding.delete', params: { host: 'web-1' } },
            check: { gatekeeperId: GATE, operation: 'binding.get', params: { host: 'web-1' } },
          },
        ],
      },
    ],
    acceptance: [
      { kind: 'observe_absent', key: 'old-cert-gone', check: OLD_CERT },
      ...PLAN_V1.acceptance,
    ],
  };
  /** B-c: the platform's look before the goal's work, settled once. */
  const LOOK = {
    take: 1,
    look: 1,
    attempts: 1,
    lastError: null,
    observationId: null,
    createdAt: T0,
  };
  const operation = (name: string, extra: Record<string, unknown>) => ({
    gatekeeperId: GATE,
    name,
    mode: 'observe',
    blastRadius: 'low',
    autoApprovable: true,
    version: 2,
    status: 'published',
    ...extra,
  });

  for (const width of [1440, 390] as const) {
    test(`the goal page and its confirm card at ${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      const owner = (await signedInOwner(page)).id;
      let proposed = false;
      await page.route('**/api/cap/get_goal', async (route) => {
        const ownerId = await owner;
        NAMES[ownerId] = { kind: 'principal', name: 'owner' };
        const planRevision = { ...revision(2), plan: PLAN_ABSENT };
        await route.fulfill(
          answer(
            'get_goal',
            proposed
              ? {
                  ...DETAIL,
                  ...run({
                    status: 'proposed',
                    pauseReason: null,
                    currentRevision: null,
                    confirmedAt: null,
                  }),
                  onBehalfOf: ownerId,
                  planRevision: {
                    ...planRevision,
                    revision: 1,
                    basedOnRevision: null,
                    status: 'proposed',
                    acceptedBy: null,
                    decidedBy: null,
                    decidedAt: null,
                    removals: {},
                    fromProcedure: null,
                    citedPrecedents: [],
                  },
                  revisions: [
                    {
                      ...summary(1),
                      status: 'proposed',
                      acceptedBy: null,
                      decidedBy: null,
                      decidedAt: null,
                    },
                  ],
                  steps: [],
                  usage: {
                    tokens: 0,
                    tokensCounted: 0,
                    steps: 0,
                    revisions: 0,
                    plannerTokens: 0,
                    plannerRounds: 0,
                  },
                }
              : {
                  ...DETAIL,
                  ...run({ pauseReason: 'needs_decision' }),
                  planRevision,
                  // B-c: the platform saw the old certificate before the work; revision 2 added
                  // remove-old's check once the steps had started (its look comes after their
                  // attempts), and its Operation nobody confirmed, so that look was refused.
                  acceptance: {
                    ...DETAIL.acceptance,
                    absenceBaselines: [
                      {
                        ...LOOK,
                        stepKey: null,
                        checkKey: 'old-cert-gone',
                        status: 'seen_present',
                        observationId: '6d1f0c2a-7b9e-4e1a-9c33-0a7b5e2f1c01',
                        settledAt: T0,
                      },
                      {
                        ...LOOK,
                        stepKey: 'remove-old',
                        checkKey: 'binding-gone',
                        status: 'unavailable',
                        lastError: 'absence_not_reviewed',
                        createdAt: T3,
                        settledAt: T3,
                      },
                    ],
                    baselinesRequired: true,
                    checkBaselines: [],
                  },
                },
          ),
        );
      });
      await page.route('**/api/cap/list_operations', async (route) => {
        const ownerId = await owner;
        const body = route.request().postDataJSON() as { q?: string } | null;
        const items = [
          operation('cert.get', {
            absentAnswers: { statuses: [404] },
            absentAnswersReview: { reviewedBy: ownerId, reviewedAt: T0 },
          }),
          // Imported before a person had to confirm it: declared, nobody confirmed.
          operation('binding.get', { absentAnswers: { statuses: [404, 410] } }),
        ].filter((row) => !body?.q || row.name.includes(body.q));
        await route.fulfill(answer('list_operations', { items }));
      });
      await loginAsOwner(page);

      // 1. A goal running on the plan: each absence check with what it rests on.
      await page.goto(`/#/work/goals/${GOAL}`);
      const acceptance = page.getByTestId('goal-acceptance');
      const goalBasis = acceptance.getByTestId('goal-absence-basis');
      await expect(goalBasis).toHaveAttribute('data-basis', 'confirmed', { timeout: 15_000 });
      await expect(goalBasis).toContainText('目标系统回答 404 时，门回答“不存在”。');
      await expect(goalBasis).toContainText('owner');
      await expect(acceptance).toContainText(
        '以参数 {"serial":"old-2025"} 调用 cert.get，门回答“要查的东西不存在”才算通过',
      );
      await expect(acceptance.getByTestId('goal-absence-baseline')).toHaveAttribute(
        'data-baseline',
        'seen_present',
      );
      await expect(acceptance.getByTestId('goal-absence-baseline')).toContainText(
        '之后门回答它不在，就说明是在目标运行期间删掉的。',
      );
      const removeOld = page.locator('[data-testid="goal-step"][data-step-key="remove-old"]');
      // The summary, not the reconcile note below that names this step's check too.
      await removeOld.locator('summary', { hasText: '这一步的验收检查' }).click();
      const stepBasis = removeOld.getByTestId('goal-absence-basis');
      await expect(stepBasis).toHaveAttribute('data-basis', 'unconfirmed');
      await expect(stepBasis).toContainText('所以平台不做这条检查。');
      const stepLook = removeOld.getByTestId('goal-absence-baseline');
      await expect(stepLook).toHaveAttribute('data-baseline', 'unavailable');
      // #786 review #501: a look made after the work began does not say "before the work".
      await expect(stepLook).toContainText('平台没能看它在不在：');
      await expect(stepLook).toContainText('所以目标暂停，没有往下做');
      await expect(stepLook).not.toContainText('开始前');
      await removeOld.locator('summary', { hasText: '结果不明时平台怎么核对' }).click();
      const reconcileNote =
        '门回答它不在，就算这个动作生效了。前提是动作之前平台看到过它在：用的是这一步的验收检查「binding-gone」那次事先查看。';
      await expect(removeOld.getByTestId('goal-reconcile-absence')).toHaveText(reconcileNote);
      // #799 UX P2-1: the note is a line of its own under what the platform asks — the rendered
      // text breaks before it, so it cannot run on from the sentence above.
      const declaration = removeOld.getByTestId('goal-reconcile-declaration');
      await expect(declaration).toHaveText(
        `对门「cert-gate」上的 binding.delete：在门「cert-gate」上以参数 {"host":"web-1"} 调用 binding.get，看要查的东西还在不在\n${reconcileNote}`,
        { useInnerText: true },
      );
      await page.screenshot({
        path: testInfo.outputPath(`goal-absence-${width}.png`),
        fullPage: true,
      });

      // 2. The same plan proposed: the confirm card lists both checks before anything starts.
      proposed = true;
      await page.reload();
      await page.getByTestId('goal-op-confirm').click({ timeout: 15_000 });
      const listed = page
        .getByTestId('goal-op-confirm-confirm')
        .getByTestId('goal-confirm-absence');
      await expect(listed.getByTestId('goal-confirm-absence-check')).toHaveCount(2);
      await expect(listed.getByTestId('goal-confirm-absence-check').nth(0)).toContainText(
        '验收检查 old-cert-gone',
      );
      await expect(listed.getByTestId('goal-confirm-absence-check').nth(1)).toContainText(
        '步骤 remove-old 的检查 binding-gone',
      );
      await expect(
        listed.locator('[data-testid="goal-absence-basis"][data-basis="unconfirmed"]'),
      ).toHaveCount(1);
      await expect(listed.getByTestId('goal-confirm-absence-params')).toContainText(
        '门说它本来就不在时，目标会暂停等你处理',
      );
      await page.screenshot({
        path: testInfo.outputPath(`goal-confirm-absence-${width}.png`),
        fullPage: true,
      });
    });
  }
});

/**
 * RS2: a goal whose own checks the platform looked at before its first step
 * (docs/pre-work-baseline-design-2026-12-23.md §4). `certs` expects this goal to bring it about and
 * held already, `site-answers` has to stay so and does: the goal is paused before any step, and its
 * page says what was seen and what its requester can do. Then the same plan as a proposal, whose
 * confirm card lists what each check asks of the time before the work.
 */
test.describe('RS2: a goal’s checks before its work (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  const OBSERVATION = '6d1f0c2a-7b9e-4e1a-9c33-0a7b5e2f1c02';
  const plan = {
    ...PLAN_V1,
    acceptance: [
      PLAN_V1.acceptance[0],
      {
        kind: 'observe_predicate',
        key: 'site-answers',
        intent: 'hold',
        check: {
          gatekeeperId: GATE,
          operation: 'site.probe',
          expect: { path: 'status', op: 'eq', value: 200 },
        },
      },
      ...PLAN_V1.acceptance.slice(1),
    ],
  };
  const LOOK = {
    kind: 'observe_predicate',
    take: 1,
    look: 1,
    status: 'satisfied',
    afterStepsStarted: false,
    attempts: 1,
    lastError: null,
    observationId: OBSERVATION,
    factId: null,
    factConfirmedAt: null,
    createdAt: T1,
    settledAt: T1,
  };
  const checkBaselines = [
    {
      ...LOOK,
      checkKey: 'certs',
      intent: 'change',
      verdict: 'not_as_expected',
      holdMayBeDeclared: true,
    },
    {
      ...LOOK,
      checkKey: 'site-answers',
      intent: 'hold',
      verdict: 'as_expected',
      holdMayBeDeclared: null,
    },
  ];
  const usage = {
    tokens: 0,
    tokensCounted: 0,
    steps: 0,
    revisions: 0,
    plannerTokens: 0,
    plannerRounds: 0,
  };
  const untouched = (status: string) => ({
    ...DETAIL.steps[3],
    status,
    createdAt: T1,
    updatedAt: T1,
    introducedInRevision: 1,
  });

  for (const width of [1440, 390] as const) {
    test(`the paused goal and its confirm card at ${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      await page.route('**/api/cap/list_goal_unresolved_actions', (route) =>
        route.fulfill(answer('list_goal_unresolved_actions', { items: [] })),
      );
      const owner = (await signedInOwner(page)).id;
      let proposed = false;
      await page.route('**/api/cap/get_goal', async (route) => {
        const ownerId = await owner;
        NAMES[ownerId] = { kind: 'principal', name: 'owner' };
        const undecided = {
          status: 'proposed',
          acceptedBy: null,
          decidedBy: null,
          decidedAt: null,
          fromProcedure: null,
          citedPrecedents: [],
        };
        await route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            ...run(
              proposed
                ? {
                    status: 'proposed',
                    pauseReason: null,
                    currentRevision: null,
                    confirmedAt: null,
                  }
                : { pauseReason: 'needs_decision', currentRevision: 1 },
            ),
            usage,
            onBehalfOf: ownerId,
            planRevision: { ...revision(1), ...(proposed ? undecided : {}), plan },
            revisions: [{ ...summary(1), ...(proposed ? undecided : {}) }],
            steps: proposed
              ? []
              : PLAN_V1.steps.map((step, index) => ({
                  ...untouched(index === 0 ? 'ready' : 'pending'),
                  id: `sr-${step.key}`,
                  stepKey: step.key,
                })),
            acceptance: {
              ...DETAIL.acceptance,
              baselinesRequired: !proposed,
              checkBaselines: proposed ? [] : checkBaselines,
            },
          }),
        );
      });
      await loginAsOwner(page);

      // 1. Paused before its first step: what was seen under each check, and what to do once.
      await page.goto(`/#/work/goals/${GOAL}`);
      const looks = page.getByTestId('goal-acceptance').getByTestId('goal-check-baseline');
      await expect(looks).toHaveCount(2, { timeout: 15_000 });
      await expect(looks.nth(0)).toHaveAttribute('data-verdict', 'not_as_expected');
      await expect(looks.nth(0)).toContainText('开工前平台看过：已经成立。');
      await expect(looks.nth(0)).toContainText('所以目标一步都没有开始。');
      await expect(looks.nth(1)).toHaveAttribute('data-verdict', 'as_expected');
      await expect(page.getByTestId('goal-acceptance').getByTestId('goal-check-intent')).toHaveText(
        ['期望变化', '要求保持'],
      );
      const advice = page.getByText('需要人决定：平台在开工前先看了验收检查');
      await expect(advice).toHaveCount(1);
      await expect(advice).toContainText('把「certs」改成「要求保持」');
      await expect(advice).not.toContainText('用「结束目标…」');
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBe(0);
      await page.screenshot({
        path: testInfo.outputPath(`goal-baselines-paused-${width}.png`),
        fullPage: true,
      });

      // 2. The same plan proposed: what the platform will look at, on the page and on the card.
      proposed = true;
      await page.reload();
      await expect(page.getByTestId('goal-baselines-ahead')).toBeVisible({ timeout: 15_000 });
      await page.getByRole('button', { name: '确认并开始', exact: true }).click();
      const listed = page.getByTestId('goal-op-confirm-confirm').getByTestId('goal-confirm-intent');
      const checks = listed.getByTestId('goal-confirm-intent-check');
      await expect(checks).toHaveCount(2);
      await expect(checks.nth(0)).toContainText('开工前应当还不成立，做完才成立');
      await expect(checks.nth(1)).toContainText('开工前就应当成立，做完仍然成立');
      await page.screenshot({
        path: testInfo.outputPath(`goal-baselines-confirm-${width}.png`),
        fullPage: true,
      });
    });
  }
});

/**
 * The plan editor (`revise_goal`) on the owner's own paused goal. `revise_goal` refuses a text
 * holding a credential (400 `credentials_in_text`) or the `[redacted]` mark a read put in its place
 * (400 `redacted_text_submitted`) only once GO5c lands, so both refusals — and the revision that
 * then goes through — are stand-ins here, each naming its field in `details.field` the way GO5c's
 * contract says (`reason`, `plan.steps.<i>.input…`, every place in `paths`). The Workers to choose from are a stand-in too:
 * the CI stack has none published under the plan's Worker id.
 */
test.describe('S11 GO6: revising the plan (stand-in reads, refusals and revision)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  const refusal = (code: string, field: string, details: Record<string, unknown>) => ({
    status: 400,
    json: {
      ok: false,
      error: { code, message: `${field}: refused`, details: { field, ...details } },
    },
  });
  const workerVersion = (version: number) => ({
    id: WORKER,
    version,
    kind: 'worker',
    status: 'published',
    definition: { name: 'cert-rotator' },
    proposedBy: ALICE,
    publishedBy: ALICE,
    createdAt: T0,
    publishedAt: T0,
    goalPlanner: false,
  });
  /** The error `kit/field` shows under a control, by the control's id. */
  const fieldError = async (page: Page, control: ReturnType<Page['getByTestId']>) =>
    page.locator(`[id="${await control.getAttribute('id')}-error"]`);

  for (const width of [1440, 390] as const) {
    test(`masked input, both refusals on their fields and the revision at ${width}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      const owner = (await signedInOwner(page)).id;
      await page.route('**/api/cap/get_goal', async (route) => {
        const ownerId = await owner;
        NAMES[ownerId] = { kind: 'principal', name: 'owner' };
        await route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            onBehalfOf: ownerId,
            pauseReason: 'requested',
            pausedBy: ownerId,
            pausedByAuthority: 'requester',
            planRevision: {
              ...revision(2),
              plan: {
                ...PLAN_V2,
                steps: [
                  PLAN_V2.steps[0],
                  PLAN_V2.steps[1],
                  { ...PLAN_V2.steps[2], input: { keep: 'none', auth: '[redacted]' } },
                ],
              },
            },
          }),
        );
      });
      await page.route('**/api/cap/list_worker_definitions', (route) =>
        route.fulfill(
          answer('list_worker_definitions', {
            items: [workerVersion(3), workerVersion(2)],
            maxTokenBudget: null,
          }),
        ),
      );
      const sent: unknown[] = [];
      const answers = [
        refusal('credentials_in_text', 'reason', { suspectedSecretValues: 1 }),
        refusal('redacted_text_submitted', 'plan.steps.2.input.auth', {
          paths: ['plan.steps.2.input.auth'],
        }),
        answer('revise_goal', {
          goalRunId: GOAL,
          status: 'paused',
          changed: true,
          revision: 3,
          planRevisionId: 'rev-3',
          supersededStepRunIds: ['sr-apply'],
          createdStepRunIds: ['sr-apply-3'],
          withdrawnActionRequestIds: [],
          releasedActionRequestIds: [],
          hints: [
            {
              code: 'step_gate_not_held',
              message: 'step: gate not held',
              stepKey: 'apply',
              gatekeeperIds: [GATE],
            },
          ],
        }),
      ];
      await page.route('**/api/cap/revise_goal', async (route) => {
        sent.push(route.request().postDataJSON());
        const next = answers.shift();
        if (!next) throw new Error('revise_goal sent more often than scripted');
        await route.fulfill(next);
      });
      await loginAsOwner(page);
      await page.goto(`/#/work/goals/${GOAL}`);
      await page.getByTestId('goal-op-revise').click({ timeout: 15_000 });

      // 1. Prefilled from v2. The masked input left alone would keep its original; changed with
      //    the mark still in it, it is held back before anything is sent.
      const editor = page.getByTestId('goal-plan-editor');
      await expect(editor).toContainText('基于第 2 版');
      const stepOf = (key: string) =>
        editor.locator(`[data-testid="goal-plan-step"][data-step-key="${key}"]`);
      const removeOldInput = stepOf('remove-old').getByTestId('goal-plan-step-input');
      await expect(removeOldInput).toHaveValue(/\[redacted\]/);
      await expect(stepOf('remove-old')).toContainText('不改这一项，提交时原文原样保留');
      await expect(await fieldError(page, removeOldInput)).toHaveCount(0);
      await expect(stepOf('apply').getByTestId('goal-plan-step-worker')).toHaveValue(WORKER);
      await expect(page.getByTestId('goal-plan-wait')).toContainText('还没有改动');
      await removeOldInput.fill('{"keep": "all", "auth": "[redacted]"}');
      await expect(await fieldError(page, removeOldInput)).toContainText(
        '此处原文已遮蔽，请重新填写',
      );
      await expect(page.getByTestId('goal-plan-submit')).toBeDisabled();
      await page.screenshot({
        path: testInfo.outputPath(`goal-plan-masked-${width}.png`),
        fullPage: true,
      });

      // 2. Written again, apply moved to v3, a reason that reads like a credential: refused on it.
      await removeOldInput.fill('{"keep": "none", "auth": "用 deploy 账号的令牌"}');
      await stepOf('apply').getByTestId('goal-plan-step-version').selectOption('3');
      const reason = page.getByTestId('goal-plan-reason');
      await reason.fill('token=not-a-real-value');
      const send = async () => {
        await page.getByTestId('goal-plan-submit').click();
        await page.getByTestId('goal-plan-confirm').getByTestId('confirm-button').click();
      };
      await send();
      await expect(await fieldError(page, reason)).toContainText('用 deploy 账号的令牌');
      await expect(page.getByTestId('goal-plan-refused')).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath(`goal-plan-credentials-${width}.png`),
        fullPage: true,
      });

      // 3. The reason rewritten; the kernel still finds the mark in remove-old's input.
      await reason.fill('apply 换用 v3 的 Worker');
      await send();
      await expect(await fieldError(page, removeOldInput)).toContainText(
        '此处原文已遮蔽，请重新填写',
      );
      await expect(await fieldError(page, reason)).toHaveCount(0);
      await page.screenshot({
        path: testInfo.outputPath(`goal-plan-redacted-${width}.png`),
        fullPage: true,
      });

      // 4. Written again: the revision goes through on v2, and the page says the goal waits.
      await removeOldInput.fill('{"keep": "none"}');
      await send();
      await expect(page.getByTestId('goal-op-done')).toContainText('计划已改为第 3 版');
      // What the requester's authority would stop in the revised plan: only the result says it.
      await expect(page.getByTestId('goal-op-note')).toHaveCount(1);
      await expect(page.getByTestId('goal-op-note')).toContainText('门「cert-gate」');
      await expect(page.getByTestId('goal-op-note')).toContainText('再修订计划');
      await expect(page.getByTestId('goal-plan-editor')).toHaveCount(0);
      await page.screenshot({
        path: testInfo.outputPath(`goal-plan-done-${width}.png`),
        fullPage: true,
      });
      expect(sent).toHaveLength(3);
      expect(sent[2]).toMatchObject({
        goalRunId: GOAL,
        basedOnRevision: 2,
        reason: 'apply 换用 v3 的 Worker',
        plan: {
          steps: [
            PLAN_V2.steps[0],
            { ...PLAN_V2.steps[1], worker: { definitionId: WORKER, version: 3 } },
            { ...PLAN_V2.steps[2], input: { keep: 'none' } },
          ],
        },
      });
    });
  }
});

/**
 * S11 GO18b: an independent review (`review` acceptance check, GO18a) on the goal's page — the
 * criteria it scores, their weights, how many points pass and which model scores, then what the
 * review of a round came to: each criterion's score and points, the points against the line, the
 * verdict, the models and whether they were the same, the reviewer's Task — and in the plan editor,
 * where a review is written with nothing typed but what each criterion asks. The goal reads and
 * the revision are stand-ins as above; the models and the workspace's policy are the stack's own.
 */
test.describe('S11 GO18b: an independent review on a goal (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  const TASK_REVIEW = '66000000-0000-4000-8000-000000000104';
  const REVIEW = {
    kind: 'review' as const,
    key: 'quality',
    subjects: ['apply', 'remove-old'],
    criteria: [
      { key: 'complete', description: '三台主机的证书都换成了新签发的', weight: 3 },
      { key: 'clear', description: '报告逐台写清楚换了什么、旧证书在哪删的', weight: 1 },
    ],
    passAt: 75,
  };
  const PLAN_REVIEWED = { ...PLAN_V2, acceptance: [PLAN_V2.acceptance[0], REVIEW] };
  const ROUND = {
    round: 1,
    planRevision: 2,
    openedAt: T3,
    checks: [
      {
        checkKey: 'certs',
        kind: 'observe_predicate',
        status: 'passed',
        check:
          PLAN_V2.acceptance[0]?.kind === 'observe_predicate' ? PLAN_V2.acceptance[0].check : null,
        fact: null,
        prompt: null,
        review: null,
        attempts: 1,
        lastError: null,
        observationId: null,
        factId: null,
        decisionId: null,
        nextAttemptAt: null,
        settledAt: T3,
        overridden: false,
      },
      {
        checkKey: 'quality',
        kind: 'review',
        status: 'passed',
        check: null,
        fact: null,
        prompt: null,
        review: {
          subjects: REVIEW.subjects,
          criteria: REVIEW.criteria,
          passAt: 75,
          model: null,
          taskId: TASK_REVIEW,
          assessment: {
            reviewTaskId: TASK_REVIEW,
            reviewerModel: 'model-a',
            executorModels: [
              { stepKey: 'apply', attempt: 1, model: 'model-a' },
              { stepKey: 'remove-old', attempt: 1, model: 'model-a' },
            ],
            sameModel: true,
            lines: [
              {
                criterion: 'complete',
                weight: 3,
                score: 4,
                reason: '三台主机的新证书指纹都对得上。',
                points: 12,
                maxPoints: 12,
              },
              {
                criterion: 'clear',
                weight: 1,
                score: 2,
                reason: '报告列了主机，但没写旧证书在哪删的。',
                points: 2,
                maxPoints: 4,
              },
            ],
            comment: '换证书本身做完了，报告还可以更清楚。',
            points: 14,
            maxPoints: 16,
            passAt: 75,
            unassessed: [],
            verdict: 'passed',
            createdAt: T3,
          },
        },
        attempts: 1,
        lastError: null,
        observationId: null,
        factId: null,
        decisionId: null,
        nextAttemptAt: null,
        settledAt: T3,
        overridden: false,
      },
    ],
  };

  for (const width of [1440, 390] as const) {
    test(`a review declared in the plan and scored in a round at ${width}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      NAMES[TASK_REVIEW] = { kind: 'task', name: 'goal-reviewer' };
      await page.route('**/api/cap/get_goal', (route) =>
        route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            ...run({ status: 'verifying', pauseReason: null }),
            planRevision: { ...revision(2), plan: PLAN_REVIEWED },
            acceptance: { ...DETAIL.acceptance, rounds: [ROUND] },
          }),
        ),
      );
      await loginAsOwner(page);
      await page.goto(`/#/work/goals/${GOAL}`);

      const declaration = page.getByTestId('goal-review-declaration');
      await expect(declaration).toBeVisible({ timeout: 15_000 });
      await expect(declaration.getByTestId('goal-review-criterion')).toHaveCount(2);
      await expect(declaration).toContainText('至少 12 分（满分 16 的 75%）算通过');
      await expect(declaration.getByTestId('goal-review-model')).toContainText('请求人的模型');
      await expect(declaration.getByTestId('goal-review-model-note')).toBeVisible();

      const outcome = page.getByTestId('goal-review-outcome');
      await expect(outcome).toHaveAttribute('data-verdict', 'passed');
      await expect(outcome.getByTestId('goal-review-line')).toHaveCount(2);
      await expect(outcome.getByTestId('goal-review-points')).toHaveText(
        '得分 14 / 16（87%），至少 12 分（75%）通过',
      );
      await expect(outcome.getByTestId('goal-review-same-model')).toContainText('同一个模型');
      await expect(outcome.getByTestId('goal-review-task')).toContainText('独立评审');
      await expect(outcome.getByTestId('goal-review-line').first()).toContainText('打分');
      await page.getByTestId('goal-review-declaration').scrollIntoViewIfNeeded();
      await page.screenshot({
        path: testInfo.outputPath(`goal-review-${width}.png`),
        fullPage: true,
      });
    });

    test(`11d: a review Task leads to its check of the goal’s 验收 at ${width}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      const task = {
        id: TASK_REVIEW,
        status: 'completed',
        purpose: 'review',
        onBehalfOf: ALICE,
        workerDefinitionId: WORKER,
        workerDefinitionVersion: 1,
        input: { goal: { statement: DETAIL.statement }, criteria: REVIEW.criteria },
        result: {
          summary: '两条标准都打了分。',
          output: {
            scores: [
              { criterion: 'complete', score: 4, reason: '三台主机的新证书指纹都对得上。' },
              { criterion: 'clear', score: 2, reason: '报告列了主机，但没写旧证书在哪删的。' },
            ],
          },
        },
        tokenBudget: null,
        tokensUsed: 900,
        tokensCounted: 900,
        cacheReadPermille: 100,
        durationLimitSec: null,
        failureReason: null,
        createdAt: T3,
        completedAt: T3,
        failedAt: null,
        cancelledAt: null,
        workerRuns: [],
        turnId: null,
        turn: null,
        objectiveOutcome: null,
        outputSchema: null,
        rejectedOutput: null,
        reworkOf: null,
        observeScope: null,
        goalRun: { goalRunId: GOAL, planRevision: 2, checkKey: 'quality', round: 1 },
      };
      await page.route('**/api/cap/list_tasks', (route) =>
        route.fulfill(answer('list_tasks', { items: [task] })),
      );
      // The review was made in an earlier round, which the goal's page keeps folded.
      const later = { ...ROUND, round: 2, checks: ROUND.checks.slice(0, 1) };
      await page.route('**/api/cap/get_goal', (route) =>
        route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            ...run({ status: 'verifying', pauseReason: null }),
            planRevision: { ...revision(2), plan: PLAN_REVIEWED },
            acceptance: { ...DETAIL.acceptance, rounds: [ROUND, later] },
          }),
        ),
      );
      await loginAsOwner(page);
      await page.goto(`/#/work/tasks/${TASK_REVIEW}`);
      await expect(page.getByTestId('task-review-line')).toHaveCount(2, { timeout: 15_000 });
      await expect(page.getByTestId('task-review-line').first()).toContainText('4 / 4');
      await expect(page.getByTestId('task-attribution')).toHaveCount(0);

      await page.getByRole('link', { name: '去目标的验收看结论' }).click();
      const check = page
        .locator('[data-testid="goal-acceptance-round"][data-round="1"]')
        .locator('[data-check-key="quality"]');
      await expect(check).toBeFocused({ timeout: 15_000 });
      await expect(check).toBeInViewport();
      await expect(check.getByTestId('goal-review-verdict')).toBeVisible();
    });

    test(`a review written in the plan editor at ${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      const owner = (await signedInOwner(page)).id;
      await page.route('**/api/cap/get_goal', async (route) => {
        const ownerId = await owner;
        NAMES[ownerId] = { kind: 'principal', name: 'owner' };
        await route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            onBehalfOf: ownerId,
            pauseReason: 'requested',
            pausedBy: ownerId,
            pausedByAuthority: 'requester',
            planRevision: { ...revision(2), plan: PLAN_REVIEWED },
          }),
        );
      });
      await page.route('**/api/cap/list_worker_definitions', (route) =>
        route.fulfill(
          answer('list_worker_definitions', {
            maxTokenBudget: null,
            items: [
              {
                id: WORKER,
                version: 2,
                kind: 'worker',
                status: 'published',
                definition: { name: 'cert-rotator' },
                proposedBy: ALICE,
                publishedBy: ALICE,
                createdAt: T0,
                publishedAt: T0,
                goalPlanner: false,
              },
            ],
          }),
        ),
      );
      const sent: unknown[] = [];
      await page.route('**/api/cap/revise_goal', async (route) => {
        sent.push(route.request().postDataJSON());
        await route.fulfill(
          answer('revise_goal', {
            goalRunId: GOAL,
            status: 'paused',
            changed: true,
            revision: 3,
            planRevisionId: 'rev-3',
            supersededStepRunIds: [],
            createdStepRunIds: [],
            withdrawnActionRequestIds: [],
            releasedActionRequestIds: [],
            hints: [],
          }),
        );
      });
      await loginAsOwner(page);
      await page.goto(`/#/work/goals/${GOAL}`);
      await page.getByRole('button', { name: '修订计划…' }).click({ timeout: 15_000 });

      const editor = page.getByTestId('goal-plan-editor');
      const quality = editor.locator('[data-testid="goal-plan-check"][data-check-key="quality"]');
      await expect(quality.getByTestId('goal-plan-review')).toBeVisible();
      await expect(quality.getByTestId('goal-plan-review-criterion')).toHaveCount(2);
      // A third criterion: written, weighted 2; the line moves to 80%.
      await quality.getByRole('button', { name: '加一条标准' }).click();
      const third = quality.getByRole('textbox', { name: '第 3 条标准', exact: true });
      await expect(third).toBeFocused();
      await third.fill('旧证书删掉之前确认过没有服务还在用');
      await quality.getByRole('combobox', { name: '第 3 条标准的权重' }).selectOption('2');
      await quality.getByRole('combobox', { name: '通过线' }).selectOption('80');
      await expect(quality).toContainText('至少 20 分（满分 24 的 80%）算通过');
      await expect(quality.getByTestId('goal-plan-review-model')).toHaveValue('');
      await expect(quality.getByTestId('goal-plan-review-model-note')).toBeVisible();
      await quality.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: testInfo.outputPath(`goal-plan-review-${width}.png`),
        fullPage: true,
      });

      // Another review, of what the plan ends with: its first criterion takes the focus.
      await editor.getByRole('button', { name: '加一条独立评审' }).click();
      const added = editor.locator('[data-testid="goal-plan-check"][data-check-key="review"]');
      const addedFirst = added.getByRole('textbox', { name: '第 1 条标准', exact: true });
      await expect(addedFirst).toBeFocused();
      await expect(addedFirst).toHaveAttribute('aria-invalid', 'true');
      await addedFirst.fill('删证书前后各有一份清单');
      await page
        .getByLabel('修订原因', { exact: true })
        .fill('评审多看一条：旧证书删之前确认没在用');
      await page.getByRole('button', { name: '提交修订…' }).click();
      await page.getByRole('dialog').getByRole('button', { name: '提交修订', exact: true }).click();
      await expect(page.getByTestId('goal-op-done')).toContainText('计划已改为第 3 版');
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        plan: {
          acceptance: [
            PLAN_V2.acceptance[0],
            {
              ...REVIEW,
              criteria: [
                ...REVIEW.criteria,
                { key: 'c1', description: '旧证书删掉之前确认过没有服务还在用', weight: 2 },
              ],
              passAt: 80,
            },
            {
              kind: 'review',
              key: 'review',
              subjects: ['remove-old'],
              criteria: [{ key: 'c1', description: '删证书前后各有一份清单', weight: 1 }],
              passAt: 75,
            },
          ],
        },
      });
    });
  }
});

/**
 * Legacy 1065: a goal whose every check the platform makes passed, so it waits for its requester's
 * word alone. The requester — the signed-in owner here — finds it under 等你决定 in the bell, and on
 * its page the note says the wait is theirs, beside 确认达成. The goal reads are stand-ins as above.
 */
test.describe('legacy 1065: a goal that waits for its requester’s word (stand-in reads)', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  const pendingCheck = (checkKey: string, kind: string, status: string, prompt: string | null) => ({
    checkKey,
    kind,
    status,
    check:
      kind === 'observe_predicate' && PLAN_V2.acceptance[0]?.kind === 'observe_predicate'
        ? PLAN_V2.acceptance[0].check
        : null,
    fact: null,
    prompt,
    review: null,
    attempts: status === 'passed' ? 1 : 0,
    lastError: null,
    observationId: null,
    factId: null,
    decisionId: null,
    nextAttemptAt: null,
    settledAt: status === 'passed' ? T3 : null,
    overridden: false,
  });
  const ROUND = {
    round: 1,
    planRevision: 2,
    openedAt: T3,
    checks: [
      pendingCheck('certs', 'observe_predicate', 'passed', null),
      pendingCheck('looks-right', 'requester_confirm', 'pending', '证书看起来对'),
    ],
  };

  for (const width of [1440, 390] as const) {
    test(`the bell and the goal’s page say it waits for its requester at ${width}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await answerGoalReads(page);
      const owner = (await signedInOwner(page)).id;
      const waiting = async () => {
        const ownerId = await owner;
        NAMES[ownerId] = { kind: 'principal', name: 'owner' };
        return run({
          status: 'verifying',
          pauseReason: null,
          onBehalfOf: ownerId,
          awaitingConfirmation: true,
          stepCounts: { ...run().stepCounts, pending: 0, waiting: 0, succeeded: 3 },
        });
      };
      await page.route('**/api/cap/list_goals', async (route) =>
        route.fulfill(answer('list_goals', { items: [await waiting()] })),
      );
      await page.route('**/api/cap/get_goal', async (route) =>
        route.fulfill(
          answer('get_goal', {
            ...DETAIL,
            ...(await waiting()),
            planRevision: revision(2),
            // Every step is done (UX P3 on #1749): nothing runs, so 结束目标… is open beside
            // 确认达成, as the note says.
            steps: DETAIL.steps.map((step) =>
              step.status === 'superseded'
                ? step
                : { ...step, status: 'succeeded', waitingReason: null, endedAt: T3, actions: [] },
            ),
            acceptance: { ...DETAIL.acceptance, rounds: [ROUND] },
          }),
        ),
      );
      await page.route('**/api/cap/list_goal_unresolved_actions', (route) =>
        route.fulfill(answer('list_goal_unresolved_actions', { items: [] })),
      );
      await loginAsOwner(page);

      // Something waits on the reader, so the bell opens on 等你决定.
      await expect(page.getByTestId('decisions-bell')).toHaveAttribute('data-count', /^[1-9]\d*$/, {
        timeout: 15_000,
      });
      await page.getByRole('button', { name: /^等你决定：\d+ 件/ }).click();
      const popover = page.getByTestId('decisions-popover');
      const row = popover.locator('[data-testid="decision-row"][data-kind="goal"]');
      await expect(row).toHaveCount(1, { timeout: 15_000 });
      await expect(row).toContainText('目标 · 等你确认是否达成');
      // Not the full page: that resizes the window when the page is taller, which closes the bell.
      await page.screenshot({
        path: testInfo.outputPath(`goal-awaiting-confirmation-bell-${width}.png`),
      });

      await row.getByRole('link').click();
      await expect(page).toHaveURL(new RegExp(`#/work/goals/${GOAL}$`));
      const note = page.getByTestId('goal-state-note');
      // UX P3 on #1749: the reader is the requester, so the wait is said to them; the chip atop
      // the page and the check that waits read as that wait, not as the platform still checking.
      await expect(note).toContainText(
        '平台能做的验收检查都已通过（或没有），只等你确认是否达成：用「确认达成」，或用「结束目标…」按未达成结束。',
      );
      await expect(page.getByTestId('goal-status').locator('.chip').first()).toHaveText(
        '等请求人确认',
      );
      const checkChip = (key: string) =>
        page.locator(`[data-testid="goal-acceptance-check"][data-check-key="${key}"] .chip`);
      await expect(checkChip('looks-right')).toHaveText('等请求人确认');
      await expect(checkChip('certs')).toHaveText('通过');
      await expect(page.getByRole('button', { name: '确认达成' })).toBeEnabled();
      await expect(page.getByRole('button', { name: '结束目标…' })).toBeEnabled();
      await page.screenshot({
        path: testInfo.outputPath(`goal-awaiting-confirmation-${width}.png`),
        fullPage: true,
      });
    });
  }
});
