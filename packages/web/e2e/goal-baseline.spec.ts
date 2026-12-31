import type {
  EnableGateInstanceResultWire,
  GoalDetailWire,
  PreviewGateInstanceEnableResultWire,
  ProposeGoalResultWire,
  WorkerDefinitionWire,
} from '@nexttime/shared';
import { goToByLabel } from './journeys/helpers.js';
import { OWNER_API_KEY, loginAsOwner } from './lib/auth.js';
import { type Page, expect, test } from './lib/test.js';

/**
 * e2e/goal-baseline.spec.ts (RS2, docs/pre-work-baseline-design-2026-12-23.md): a goal whose
 * acceptance check holds before any work, on the real stack. The platform looks at the check once
 * the requester confirms the goal, and pauses it before its first step; the page says what was seen
 * and what can be done. The goal only confirms how things are, so the requester sets the check to
 * 「要求保持」 under 「修订计划」 and resumes: the platform looks again, the step runs and the goal
 * ends achieved, with that look on its page.
 *
 * It needs a gate that answers. The one the CI stack has is the hosted fixture `gate-host.spec.ts`
 * creates, so this file sorts after that one, in the same half of the run (`PART_1`,
 * playwright.config.ts); a journey under `journeys/` runs in the other half. That spec enables it in
 * the administrator's own workspace only, so this one enables it in the owner's. The echo tool
 * answers with the text it is given, so the check holds whenever it is made. A Worker is published
 * and the goal proposed outside the page (the console proposes none); the CI stack's fake executor
 * runs the step.
 */

/** The gate instance `gate-host.spec.ts` creates. */
const GATE_ID = 'e2e-hosted-mcp';
const RUN = Date.now().toString(36);

interface CapResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

/** A capability called with the owner's API key from Node — setup and reads only. */
async function callCap<T>(page: Page, name: string, data: unknown): Promise<T> {
  const res = await page.request.post(`/api/cap/${name}`, {
    headers: { authorization: `Bearer ${OWNER_API_KEY}` },
    data,
  });
  const body = (await res.json()) as CapResult;
  if (!body.ok) throw new Error(`capability ${name} failed: ${JSON.stringify(body.error)}`);
  return body.result as T;
}

test.describe('RS2: a goal whose check holds before the work', () => {
  test.skip(!OWNER_API_KEY, 'set WEB_E2E_BASE_URL and WEB_E2E_API_KEY to run this suite');

  test('it pauses before its first step; told that the check has to stay so, it goes on', async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    // Enabling it again (a retry) returns the Gatekeeper the workspace already has.
    const { manifestDigest } = await callCap<PreviewGateInstanceEnableResultWire>(
      page,
      'preview_gate_instance_enable',
      { gateId: GATE_ID },
    );
    const gate = await callCap<EnableGateInstanceResultWire>(page, 'enable_gate_instance', {
      gateId: GATE_ID,
      manifestDigest,
    });
    const draft = await callCap<WorkerDefinitionWire>(page, 'propose_worker_definition', {
      kind: 'worker',
      definition: {
        name: `baseline-worker-${RUN}`,
        description: 'Fixture Worker: looks at a site and says how it is.',
        systemPrompt: 'You look at a site and report how it is.',
      },
    });
    const worker = { definitionId: draft.id, version: draft.version };
    await callCap(page, 'publish_worker_definition', worker);
    const { goalRunId } = await callCap<ProposeGoalResultWire>(page, 'propose_goal', {
      statement: `看一遍站点是不是正常（${RUN}）`,
      plan: {
        steps: [{ key: 'inspect', worker }],
        acceptance: [
          {
            kind: 'observe_predicate',
            key: 'site-running',
            check: {
              gatekeeperId: gate.gatekeeperId,
              operation: 'accept_s2_mcp_echo',
              params: { text: 'running' },
              expect: { path: 'content[0].text', op: 'eq', value: 'echo: running' },
            },
          },
        ],
      },
      budget: { maxTokens: 100_000, maxSteps: 5, maxRevisions: 3, maxWallClockSeconds: 14_400 },
      idempotencyKey: `goal-baseline-${RUN}-${testInfo.retry}`,
    });
    const readGoal = () => callCap<GoalDetailWire>(page, 'get_goal', { goalRunId });
    const reaches = (status: GoalDetailWire['status']) =>
      expect
        .poll(async () => (await readGoal()).status, { timeout: 60_000, intervals: [500, 1_000] })
        .toBe(status);

    // 1. The confirm card says what the platform looks at first; confirmed, the goal starts nothing.
    await loginAsOwner(page);
    await goToByLabel(page, '目标');
    await page
      .getByRole('main')
      .getByRole('link', { name: new RegExp(RUN) })
      .click({ timeout: 15_000 });
    await page.getByRole('button', { name: '确认并开始', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '确认这个目标' });
    await expect(confirm).toContainText('site-running');
    await expect(confirm).toContainText('开工前应当还不成立，做完才成立');
    await confirm.getByRole('button', { name: '确认并开始', exact: true }).click();
    await reaches('paused');
    const paused = await readGoal();
    expect(paused.pauseReason).toBe('needs_decision');
    expect(paused.steps.map((step) => step.attemptCount)).toEqual([0]);

    const look = page.getByTestId('goal-check-baseline');
    await expect(look).toContainText('开工前平台看过：已经成立。', { timeout: 15_000 });
    const note = page.getByTestId('goal-state-note');
    await expect(note).toContainText('需要人决定：平台在开工前先看了验收检查');
    await expect(note.getByRole('listitem').first()).toHaveText(
      '只是要确认现状的话，在「修订计划…」里把「site-running」改成「要求保持」',
    );
    // The planner the confirm card offers by default opens no round for this pause, and the page
    // no longer says that the goal is starting.
    await expect(note).toContainText('目标规划器不处理这种暂停，要你来决定。');
    const said = page.getByRole('status').filter({ hasText: /^目标/ });
    await expect(said).toHaveText(/^目标停下了：平台先看了验收检查，和计划说的对不上/);

    // Resumed as it is, the platform looks once more and the goal stops again.
    const resume = async () => {
      await page.getByRole('button', { name: '继续', exact: true }).click();
      await page
        .getByRole('dialog', { name: '继续这个目标' })
        .getByRole('button', { name: '继续', exact: true })
        .click();
    };
    await resume();
    await expect(look).toContainText('开工前平台看过（第 2 次看）：已经成立。', {
      timeout: 30_000,
    });
    await reaches('paused');
    await expect(said).toHaveText(/^目标停下了：/);

    // 2. The requester says the check has to stay so; the revision names that change.
    await page.getByRole('button', { name: '修订计划…', exact: true }).click();
    await page
      .getByRole('combobox', { name: '检查 site-running 开工前的要求' })
      .selectOption({ label: '要求保持' });
    await page.getByRole('button', { name: '提交修订…', exact: true }).click();
    const send = page.getByRole('dialog', { name: '提交这次修订' });
    await expect(send).toContainText('验收检查 site-running 从「期望变化」改成「要求保持」');
    await send.getByRole('button', { name: '提交修订', exact: true }).click();
    await expect(page.getByText(/^计划已改为第 2 版。目标仍然暂停/)).toBeVisible({
      timeout: 15_000,
    });

    // 3. Resumed, the platform looks again; the step runs and the goal is achieved.
    await resume();
    await reaches('completed');
    const done = await readGoal();
    expect(done).toMatchObject({ outcome: 'achieved', outcomeBasis: 'verified_by_check' });
    expect(done.acceptance.checkBaselines).toMatchObject([
      { checkKey: 'site-running', intent: 'hold', status: 'satisfied', verdict: 'as_expected' },
    ]);
    await expect(look).toContainText('已经成立，和计划要求的一样。', { timeout: 15_000 });
  });
});
