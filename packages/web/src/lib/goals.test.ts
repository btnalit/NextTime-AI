import {
  type AcceptanceCheck,
  GOAL_RUN_CHANGE_VALUES,
  type GoalDetailWire,
  type GoalPlan,
  type GoalRunStatus,
  type OutputSchema,
  type PlanHint,
  type StepAttemptWire,
  type StepRunWire,
  type UnresolvedGoalActionWire,
  type WorkerPlanStep,
  isWorkerPlanStep,
  outputContractProblems,
  validateOutput,
} from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import {
  GATE_ID,
  checkBaseline,
  goalDetail,
  goalRun,
  stepRun,
} from '../components/goals/goal-fixtures.test-helpers.js';
import {
  type GoalMilestone,
  absenceOperationKey,
  actionFailureCodeText,
  actionNotRunOf,
  bindingPauseStep,
  checkErrorLabel,
  checkErrorReason,
  checkKindLabel,
  citedPrecedentOutcomeText,
  confirmRefusedText,
  exhaustedBudget,
  factCheckSentence,
  goalBudgetRows,
  goalFirstAttemptAt,
  goalHintStage,
  goalMilestoneText,
  goalPauseReasonLabel,
  goalStateNote,
  goalStepProgress,
  isStepAuthorityHint,
  isStepContractHint,
  observationSentence,
  outputProblemText,
  planAbsenceChecks,
  planActionsSentence,
  planCheckSentence,
  planDiff,
  planHintKey,
  planHintLines,
  planHintText,
  plannerRoundsRow,
  predicateSentence,
  reconcileAbsenceCheckOf,
  reconcileCheckSentence,
  retriedStepKeys,
  sameActionsOnce,
  sealRefusedReasonOf,
  skillRefShown,
  skillVersionShown,
  stepFailureText,
  stepHeldLabel,
  stepHintChipLabel,
  stepHintTone,
  unresolvedActionText,
  unresolvedCheckErrorText,
  waitPastLeftText,
  workerSpecCombination,
  workerSpecFields,
  workerSpecSummary,
} from './goals.js';
import type { Translate } from './i18n.js';

const zh: Translate = (zhText) => zhText;

function unresolved(overrides: Partial<UnresolvedGoalActionWire> = {}): UnresolvedGoalActionWire {
  return {
    actionRequestId: 'ar-1',
    stepRunId: 'sr-1',
    stepKey: 'apply',
    gatekeeperId: 'gk-1',
    actionKindTag: 'cert.replace',
    failedAt: '2026-10-20T00:05:00.000Z',
    needs: 'finding',
    platformCheck: null,
    ...overrides,
  };
}

const en: Translate = (_zhText, enText) => enText;

describe('lib/goals', () => {
  it('legacy 582: a ready step a paused run held back reads as the pause says, never 「可以开始」', () => {
    const hint = { code: 'step_skill_draft' as const, message: '…', stepKey: 'fetch' };
    const contract = {
      code: 'step_output_contract_unused' as const,
      message: '…',
      stepKey: 'fetch',
    };
    const goal = (
      status: 'paused' | 'running',
      fetch: { status: 'ready' | 'pending' | 'running'; attemptCount: number },
      hints: readonly (typeof hint | typeof contract)[] = [hint],
    ) =>
      goalDetail({
        status,
        pauseReason: status === 'paused' ? 'needs_decision' : null,
        steps: [stepRun({ ...fetch, attempts: [] })],
        planRevision: { ...goalDetail().planRevision, hints: [...hints] },
      });
    expect(stepHeldLabel(goal('paused', { status: 'ready', attemptCount: 0 }), 'fetch', zh)).toBe(
      '没有开始（被拦下）',
    );
    expect(stepHeldLabel(goal('paused', { status: 'ready', attemptCount: 1 }), 'fetch', zh)).toBe(
      '没有再试（被拦下）',
    );
    // Not held back: another step, a step not ready, a running goal, or only contract advice.
    expect(
      stepHeldLabel(goal('paused', { status: 'ready', attemptCount: 0 }), 'apply', zh),
    ).toBeNull();
    expect(
      stepHeldLabel(goal('paused', { status: 'pending', attemptCount: 0 }), 'fetch', zh),
    ).toBeNull();
    expect(
      stepHeldLabel(goal('running', { status: 'ready', attemptCount: 0 }), 'fetch', zh),
    ).toBeNull();
    expect(
      stepHeldLabel(goal('paused', { status: 'ready', attemptCount: 0 }, [contract]), 'fetch', zh),
    ).toBeNull();
    // UX P3-1 on #1473: paused by a person, the step did not start because of that.
    const requested = {
      ...goal('paused', { status: 'ready', attemptCount: 0 }),
      pauseReason: 'requested' as const,
    };
    expect(stepHeldLabel(requested, 'fetch', zh)).toBeNull();
    const authority = {
      ...goal('paused', { status: 'ready', attemptCount: 0 }),
      pauseReason: 'authority_lost' as const,
    };
    expect(stepHeldLabel(authority, 'fetch', zh)).toBe('没有开始（被拦下）');
  });

  it('GO19a: checkpoints that may wait too long are held against the whole limit of a proposal, and what is left of a goal under way', () => {
    const outlasts = {
      code: 'approval_outlasts_budget' as const,
      message: 'm',
      waitSeconds: 14_400,
    };
    expect(planHintText(outlasts, zh)).toMatch(/最多可能等 4 小时，比目标的用时上限长。.*可以驳回/);
    expect(planHintText(outlasts, zh, new Map(), 'revision')).toMatch(
      /最多可能等 4 小时，超过目标还剩的用时。.*「修订计划…」/,
    );
    expect(planHintText(outlasts, en, new Map(), 'revision')).toContain(
      'longer than the time the goal has left',
    );
  });

  it('GO19a-2: a wait and the time that is left are given so that they can be told apart', () => {
    const hours = (n: number) => n * 3600;
    expect(waitPastLeftText(hours(5), hours(4), zh)).toContain(
      '最多可能等 5 小时，目标的用时只剩 4 小时。',
    );
    // Five days either way, to the day.
    expect(waitPastLeftText(hours(5 * 24 + 22), hours(5 * 24 + 12), zh)).toContain(
      '最多可能等 5 天 22 小时，目标的用时只剩 5 天 12 小时。',
    );
    expect(waitPastLeftText(hours(5 * 24 + 22), hours(5 * 24), en)).toContain(
      'up to 5 d 22 h one after another, and the goal has 5 d left.',
    );
    // The same to the hour.
    const close = waitPastLeftText(hours(140) + 1800, hours(140), zh);
    expect(close).toContain('最多可能等 5 天 20 小时，超过目标还剩的用时。');
    expect(close).not.toContain('只剩');
    for (const t of [zh, en])
      expect(waitPastLeftText(hours(5), 0, t)).not.toMatch(/0 秒|0s|only|只剩/);
    expect(waitPastLeftText(hours(5), 0, zh)).toContain('目标的用时已经用完');
    expect(waitPastLeftText(hours(5), 0, en)).toContain('the goal has no time left');
  });

  it('GO19a: a checkpoint nobody may decide says who it asks, and that the requester does not count', () => {
    const asksGate = {
      code: 'step_approval_no_approver' as const,
      message: 'm',
      stepKey: 'go',
      gatekeeperIds: ['g-1'],
    };
    const names = new Map([['g-1', '内网主机']]);
    // The requester reads this, and may be the one person who approves on that gate.
    expect(planHintText(asksGate, zh, names)).toBe(
      '检查点「go」要由能审批门「内网主机」动作的人决定，计划没写明「请求人也可以」时请求人自己不算，现在没有这样的人：目标会停在这里等人处理。工作区所有者可以给另一位成员这个权限，或者驳回，让智能体改由请求人决定。',
    );
    expect(planHintText(asksGate, en, names, 'revision')).toMatch(
      /^Checkpoint “go” is for whoever may approve actions on gate “内网主机” — not the requester, unless the plan says they may too — and there is nobody now: the goal would pause there/,
    );
    const { gatekeeperIds: _, ...asksRequester } = asksGate;
    expect(planHintText(asksRequester, zh)).toBe(
      '检查点「go」要由请求人决定，请求人现在是停用状态：目标会停在这里等人处理。',
    );
  });

  it('S11 GO13: a contract hint is advice, never a step that would not start; places, not values', () => {
    const unused = {
      code: 'step_output_contract_unused' as const,
      message: 'm',
      stepKey: 'scan',
    };
    expect(planHintText(unused, zh)).toMatch(
      /^步骤「scan」的 Worker 声明了输出约定，这一步没有设置：它的输出不会被检查，后面的步骤也不能绑定它的输出。这只是提示，步骤照常开始。要用这个约定，可以驳回/,
    );
    expect(planHintText(unused, zh, new Map(), 'revision')).toMatch(
      /在「修订计划…」里给这一步沿用 Worker 的输出约定。$/,
    );
    expect(planHintText(unused, en)).toMatch(
      /^Step “scan”: its Worker declares an output contract/,
    );
    const mismatch = {
      code: 'step_input_mismatch' as const,
      message: 'm',
      stepKey: 'probe',
      inputProblems: [
        { path: 'input.host', message: 'required' },
        { path: 'input.port', message: 'expected number' },
        { path: 'input.port', message: 'again' },
        { path: 'input', message: 'extra' },
      ],
      inputProblemCount: 25,
    };
    // The exact count, the places once each (the input itself as a whole), never a value.
    expect(planHintText(mismatch, zh)).toMatch(
      /^步骤「probe」的输入和它的 Worker 声明的输入约定对不上（25 处：「host」、「port」、整个输入 等）：Worker 可能做不了这一步要它做的事。这只是提示，步骤照常开始；/,
    );
    expect(planHintText(mismatch, en, new Map(), 'revision')).toMatch(
      /^Step “probe”: its input does not match its Worker’s input contract \(25 places: “host”, “port”, the whole input, and more\)/,
    );
    // Without the count (an older read), the listed places stand for it.
    const { inputProblemCount: _, ...older } = mismatch;
    expect(planHintText(older, zh)).toContain('（4 处：');
    for (const hint of [unused, mismatch]) {
      expect(isStepContractHint(hint)).toBe(true);
      expect(isStepAuthorityHint(hint)).toBe(false);
    }
    expect(isStepContractHint({ code: 'step_gate_not_held', message: 'm' })).toBe(false);
    expect(stepHintChipLabel(unused, zh)).toBe('未用输出约定');
    expect(stepHintChipLabel(mismatch, en)).toBe('Input off contract');
  });

  it('S11 GO13 (UX on #880): an input mismatch says what is wrong at each place it can, never the value', () => {
    const mismatch = {
      code: 'step_input_mismatch' as const,
      message: 'm',
      stepKey: 'probe',
      inputProblems: [
        { path: 'input.host', message: 'required, missing' },
        { path: 'input.count', message: 'expected integer, got string' },
        {
          path: 'input.mode',
          message: 'not declared by the schema (additionalProperties is false)',
        },
        { path: 'input.port', message: 'expected integer or null, got number' },
        { path: 'input.name', message: 'shorter than 3 characters' },
      ],
      inputProblemCount: 5,
    };
    expect(planHintText(mismatch, zh)).toContain(
      '（5 处：「host」缺少（必填）、「count」应为整数、「mode」约定里没有这个字段 等）',
    );
    expect(planHintText(mismatch, en)).toContain(
      '(5 places: “host” is missing (required), “count” should be an integer, “mode” is not a field of the contract, and more)',
    );
    // Past the first three, and for words the hint does not repeat, the place alone.
    const later = {
      ...mismatch,
      inputProblems: mismatch.inputProblems.slice(3),
      inputProblemCount: 2,
    };
    expect(planHintText(later, zh)).toContain('（2 处：「port」应为整数或空值、「name」）');
    expect(planHintText(later, en)).toContain(
      '(2 places: “port” should be an integer or null, “name”)',
    );
    // An unknown type name in the validator's words: the place alone, not a half reason.
    const odd = {
      ...mismatch,
      inputProblems: [{ path: 'input.x', message: 'expected decimal, got string' }],
      inputProblemCount: 1,
    };
    expect(planHintText(odd, zh)).toContain('（1 处：「x」）');
  });

  it("reads the confirmation card's hints by step, a gate by its name where known", () => {
    const gateNames = new Map([['11111111-2222-4333-8444-555555555555', 'prod-cert-gate']]);
    const gate = {
      code: 'step_gate_not_held' as const,
      message: 'step "apply": …',
      stepKey: 'apply',
      gatekeeperIds: [
        '11111111-2222-4333-8444-555555555555',
        '99999999-8888-4777-8666-555555555555',
      ],
    };
    const zhText = planHintText(gate, zh, gateNames);
    // Each gate in 「」 joined by 、, an unnamed one by its short id; then what to do next.
    expect(zhText).toMatch(/^步骤「apply」的 Worker 要操作门「prod-cert-gate」、「99999999」，/);
    expect(zhText).not.toContain('99999999-8888-4777-8666-555555555555');
    expect(zhText).toContain('请求人现在没有这些门的权限');
    expect(zhText).toContain('可以由工作区所有者在「成员」给请求人开通，或者驳回');
    // Under a revision the requester made there is nothing to turn down: revise again instead.
    const revised = planHintText(gate, zh, gateNames, 'revision');
    expect(revised).toContain('或者再修订计划，换掉或移除这一步。');
    expect(revised).not.toContain('驳回');
    expect(planHintText(gate, en, gateNames, 'revision')).toMatch(
      /or revise the plan again to change or remove the step\.$/,
    );
    // One gate reads as one in Chinese too.
    expect(
      planHintText(
        { ...gate, gatekeeperIds: ['11111111-2222-4333-8444-555555555555'] },
        zh,
        gateNames,
      ),
    ).toContain('请求人现在没有这个门的权限');
    expect(planHintText(gate, en, gateNames)).toMatch(
      /^Step “apply”: its Worker acts on gates “prod-cert-gate”, “99999999”, .* A workspace owner can grant it in Members/,
    );
    expect(
      planHintText({ code: 'step_definition_excluded', message: 'm', stepKey: 'build' }, zh),
    ).toMatch(/步骤「build」.*请求人可以在「我的智能体」里调整设置。$/);
    expect(planHintText({ code: 'requester_cannot_start_workers', message: 'm' }, en)).toMatch(
      /^The requester cannot start Workers now.* in Members\.$/,
    );
    // The permissions a step's Worker lacks, by their console names; an unknown one as it is.
    const capability = {
      code: 'step_capability_not_held' as const,
      message: 'm',
      stepKey: 'apply',
      capabilityNames: ['request_action', 'cert-gate.renew:execute'],
    };
    expect(planHintText(capability, zh)).toMatch(
      /^步骤「apply」的 Worker 需要执行权限「发起动作请求」、「cert-gate\.renew:execute」，请求人现在没有：/,
    );
    expect(planHintText(capability, en)).toMatch(
      /^Step “apply”: its Worker needs the execute permissions “Request action”, “cert-gate\.renew:execute”, /,
    );
    // An older kernel sends none: the hint still reads, without a list.
    expect(planHintText({ ...capability, capabilityNames: undefined }, zh)).toMatch(
      /^步骤「apply」的 Worker 需要请求人现在没有的执行权限：/,
    );
    // A step's authority hints go to the steps card, each with a chip on its row; the hint about
    // how the goal is verified stays with acceptance.
    expect(isStepAuthorityHint(gate)).toBe(true);
    expect(isStepAuthorityHint({ code: 'requester_confirm_only', message: 'm' })).toBe(false);
    expect(isStepAuthorityHint({ code: 'review_only', message: 'm' })).toBe(false);
    expect(isStepAuthorityHint({ code: 'review_and_confirm', message: 'm' })).toBe(false);
    expect(stepHintChipLabel(gate, zh)).toBe('请求人无权限');
    expect(stepHintChipLabel(capability, zh)).toBe('请求人无权限');
    expect(
      stepHintChipLabel({ code: 'step_definition_excluded', message: 'm', stepKey: 'b' }, zh),
    ).toBe('智能体设置已排除');
    expect(stepHintChipLabel({ code: 'requester_cannot_start_workers', message: 'm' }, zh)).toBe(
      null,
    );
    // Two steps' hints of one code are two items of the list.
    expect(planHintKey({ code: 'step_capability_not_held', message: 'm', stepKey: 'a' })).not.toBe(
      planHintKey({ code: 'step_capability_not_held', message: 'm', stepKey: 'b' }),
    );
  });

  it('legacy 513: a step on a gate where the requester has not connected their own account — who connects it, where, and what comes next', () => {
    const gateNames = new Map([['11111111-2222-4333-8444-555555555555', 'mail-gate']]);
    const hint = {
      code: 'step_account_not_connected' as const,
      message: 'step "send": …',
      stepKey: 'send',
      gatekeeperIds: ['11111111-2222-4333-8444-555555555555'],
    };
    const proposal = planHintText(hint, zh, gateNames);
    expect(proposal).toMatch(
      /^步骤「send」要用请求人自己的账户操作门「mail-gate」，请求人还没有在这个门上连接账户：/,
    );
    // Approving does not help: only the requester's own credential does.
    expect(proposal).toContain('批准也改变不了');
    expect(proposal).toContain(
      '请求人可以先在「系统与授权」里给这个门「录入我的凭证」再确认，或者驳回',
    );
    const revised = planHintText(hint, zh, gateNames, 'revision');
    expect(revised).toContain('或者再修订计划，换掉或移除这一步。');
    expect(revised).not.toContain('驳回');
    expect(planHintText(hint, en, gateNames)).toMatch(
      /^Step “send” acts on gate “mail-gate” with the requester’s own account, .*Enter my credential/,
    );
    expect(isStepAuthorityHint(hint)).toBe(true);
    expect(stepHintChipLabel(hint, zh)).toBe('请求人未连接账户');
  });

  it('S11 GO8a: what the admission of a step’s WorkerSpec says, with what to do next where it is read', () => {
    const draft = {
      code: 'step_skill_draft' as const,
      message: 'step "draft": …',
      stepKey: 'draft',
      skillRefs: ['cert-rotation', '33333333-4444-4555-8666-777777777777'],
    };
    const proposal = planHintText(draft, zh);
    // Each Skill as the plan names it, an id cut short; the step would not start; who moves it.
    expect(proposal).toMatch(
      /^步骤「draft」的 Worker 要用 Skill「cert-rotation」、「33333333」，它们还只是草稿，没有发布：这一步不会开始，/,
    );
    expect(proposal).not.toContain('33333333-4444-4555-8666-777777777777');
    expect(proposal).toContain('有发布权的人可以先在「能力目录」发布它们再确认，或者驳回');
    const revised = planHintText(
      { ...draft, skillRefs: ['cert-rotation'] },
      zh,
      new Map(),
      'revision',
    );
    expect(revised).toContain('它还只是草稿');
    // S11 GO15b: the console's 「修订计划…」 changes a WorkerSpec (it kept it as it was before,
    // UX P3-3 on #853), so a revision is pointed there — never at a chat.
    expect(revised).toContain(
      '发布它，或者在「修订计划…」里改这一步对 Worker 的调整把它换掉，或者移除这一步。',
    );
    expect(revised).not.toContain('对话');
    expect(revised).not.toContain('驳回');
    expect(planHintText(draft, en)).toMatch(
      /^Step “draft”: its Worker uses Skills “cert-rotation”, “33333333”, which are only drafts, not published — .* in Catalog before you confirm, or turn the plan down/,
    );

    const deprecated = {
      code: 'step_skill_deprecated' as const,
      message: 'm',
      stepKey: 'old',
      skillRefs: ['legacy-scan'],
    };
    expect(planHintText(deprecated, zh)).toMatch(
      /^步骤「old」的 Worker 要用的 Skill「legacy-scan」已经弃用，没有能用的版本：这一步不会开始，.*可以驳回，让智能体换一个已发布的 Skill。$/,
    );
    expect(planHintText(deprecated, zh, new Map(), 'revision')).toMatch(
      /可以在「修订计划…」里改这一步对 Worker 的调整，换一个已发布的 Skill，或者移除这一步。$/,
    );

    const model = {
      code: 'step_model_not_allowed' as const,
      message: 'm',
      stepKey: 'think',
      model: 'big-model',
    };
    expect(planHintText(model, zh)).toMatch(
      /^步骤「think」给 Worker 设定的模型「big-model」不在这个工作区允许的模型里：.*平台管理员可以在「平台 → 工作区」里允许它，或者驳回/,
    );
    expect(planHintText(model, en, new Map(), 'revision')).toMatch(
      /Platform → Workspaces, or change the step’s adjustments to its Worker under “Revise plan…” to replace it, or remove the step there\.$/,
    );
    // A model the catalog no longer offers (a paused run's read): offered again, or the plan changes.
    const notOffered = { ...model, code: 'step_model_not_offered' as const };
    expect(planHintText(notOffered, zh, new Map(), 'revision')).toMatch(
      /^步骤「think」给 Worker 设定的模型「big-model」已经不在模型目录里：这一步不会开始，.*平台管理员可以在「平台 → 模型与供应商」里重新提供它，或者在「修订计划…」里改这一步对 Worker 的调整把它换掉/,
    );
    expect(planHintText(notOffered, en, new Map(), 'revision')).toMatch(
      /which the model catalog no longer offers — .* under Platform → Models & providers, or change the step’s adjustments to its Worker/,
    );
    // On a proposal (the catalog dropped it since it was proposed): confirming would be refused
    // (UX P3-5 on #853).
    expect(planHintText(notOffered, zh)).toBe(
      '步骤「think」给 Worker 设定的模型「big-model」已经不在模型目录里：现在确认会被拒绝。平台管理员可以在「平台 → 模型与供应商」里重新提供它再确认，或者驳回，让智能体换个做法。',
    );
    expect(planHintText(notOffered, en)).toMatch(
      /no longer offers — confirming would be refused now\. .* before you confirm, or turn the plan down/,
    );
    // Confirming it refused: the models named once, offered again it can be confirmed; nothing
    // to say for a refusal the hints do not explain.
    expect(confirmRefusedText([notOffered, { ...notOffered, stepKey: 'other' }], en)).toBe(
      'The plan sets model “big-model”, which the model catalog does not offer now, so confirming was refused. Once a platform administrator offers it again under Platform → Models & providers, confirm again; or turn the plan down so the agent tries another way.',
    );
    expect(confirmRefusedText([model, draft], zh)).toBeNull();
    // A step waiting to be tried again would not be tried again, as the pause note says (UX P3-6).
    expect(planHintText(model, zh, new Map(), 'revision', true)).toMatch(
      /不在这个工作区允许的模型里：这一步不会再试，目标会停在这里等人处理。/,
    );
    expect(planHintText(model, en, new Map(), 'revision', true)).toMatch(
      /does not allow — the step would not be tried again, and the goal would pause there/,
    );
    expect(
      planHintText(
        { code: 'step_gate_not_held', message: 'm', stepKey: 'a', gatekeeperIds: ['g'] },
        zh,
        new Map([['g', '防火墙']]),
        'revision',
        true,
      ),
    ).toMatch(/请求人现在没有这个门的权限：这一步不会再试，/);

    // Each is a step's hint, with its own chip; none shows a code.
    for (const hint of [draft, deprecated, model, notOffered]) {
      expect(isStepAuthorityHint(hint)).toBe(true);
      expect(planHintText(hint, zh)).not.toMatch(/step_|skill_draft|model_not_/);
    }
    expect(stepHintChipLabel(notOffered, zh)).toBe('模型不在目录里');
    expect(stepHintChipLabel(draft, zh)).toBe('Skill 还是草稿');
    expect(stepHintChipLabel(deprecated, zh)).toBe('Skill 已弃用');
    expect(stepHintChipLabel(model, en)).toBe('Model not allowed');
    expect(skillRefShown('cert-rotation')).toBe('cert-rotation');
  });

  it('S11 GO8a: what a step’s WorkerSpec sets, in the order a reader takes it in', () => {
    const spec = { tokenBudget: 5000, instructions: 'Rotate only the expiring ones.', skills: [] };
    expect(workerSpecFields(spec)).toEqual(['instructions', 'skills', 'tokenBudget']);
    expect(workerSpecSummary(spec, zh)).toBe(
      '这一步对 Worker 的调整：职责说明、Skill、每次尝试的 Token 上限',
    );
    expect(workerSpecSummary(spec, en)).toBe(
      'Set differently for this step: Responsibility, Skills, Token cap per attempt',
    );
    // How it combines with the Worker: said only of the fields set (UX P3-1).
    expect(workerSpecCombination(spec, zh)).toBe(
      'Skill 替换 Worker 原有的设定；职责说明加在 Worker 原有的系统提示之后；Token 上限取代 Worker 自己的预算，不超出工作区设的上限和目标剩下的预算。',
    );
    expect(workerSpecCombination({ model: 'p/m1' }, zh)).toBe('模型替换 Worker 原有的设定。');
    expect(workerSpecCombination({ model: 'p/m1' }, en)).toBe(
      'The model replaces the Worker’s own.',
    );
    expect(
      workerSpecCombination(
        { gates: [], capabilities: ['observe_operation'], observeScope: [] },
        en,
      ),
    ).toBe(
      'The gates and the capabilities replace the Worker’s own; the observation scope is the gatekeepers this step’s task may read through; what the step may do never goes past what a Worker may hold and what the requester holds now.',
    );
  });

  it('S11 GO14: a run paused at a step that reads files says which step, and why', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const paused = (
      fetch: 'succeeded' | 'skipped' | 'failed',
      apply: Partial<WorkerPlanStep> = {},
    ) => {
      const detail = goalDetail();
      return {
        ...detail,
        status: 'paused' as const,
        pauseReason: 'needs_decision' as const,
        steps: [
          stepRun({ id: 'sr-fetch', stepKey: 'fetch', status: fetch, attemptCount: 2 }),
          stepRun({ id: 'sr-apply', stepKey: 'apply', status: 'ready', attemptCount: 0 }),
        ],
        planRevision: {
          ...detail.planRevision,
          plan: {
            ...detail.planRevision.plan,
            steps: detail.planRevision.plan.steps.map((step) =>
              step.key === 'apply' && isWorkerPlanStep(step)
                ? { ...step, filesFrom: ['fetch'], ...apply }
                : step,
            ),
          },
        },
      };
    };
    expect(goalStateNote(paused('skipped'), undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「apply」要读步骤「fetch」留下的文件，但那一步被跳过了，没有留下文件。修订计划：加一步重新生成这些文件，让「apply」改读那一步的（或者不再读），或者结束目标。',
    );
    expect(goalStateNote(paused('skipped'), undefined, budget, en)?.text).toBe(
      'A person must decide: step “apply” reads the files left by step “fetch”, but it was skipped and left none. Revise the plan: add a step that makes the files again and have “apply” read that one’s instead (or none), or end the goal.',
    );
    expect(goalStateNote(paused('succeeded'), undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「apply」要读步骤「fetch」留下的文件，平台现在交不出去（文件不在了，或不能确认属于这个目标）。修订计划：加一步重新生成这些文件，让「apply」改读那一步的（或者不再读），或者结束目标。',
    );
    expect(goalStateNote(paused('succeeded'), undefined, budget, en)?.text).toMatch(
      /^A person must decide: step “apply” reads the files left by step “fetch”, and the platform cannot hand them on now/,
    );
    // A step that also takes values from earlier steps: with no hint about those it stopped on the
    // files; with one (legacy 1216), on the value.
    const bound = paused('succeeded', {
      bindings: [{ to: 'hosts', from: 'fetch', path: 'hosts' }],
    });
    expect(goalStateNote(bound, undefined, budget, zh)?.text).toMatch(
      /^需要人决定：步骤「apply」要读步骤「fetch」留下的文件，平台现在交不出去/,
    );
    const hinted = {
      ...bound,
      planRevision: {
        ...bound.planRevision,
        hints: [
          {
            code: 'step_binding_unavailable' as const,
            message: 'm',
            stepKey: 'apply',
            unavailableBindings: [
              { reason: 'nothing_selected' as const, to: 'hosts', from: 'fetch', path: 'hosts' },
            ],
          },
        ],
      },
    };
    expect(goalStateNote(hinted, undefined, budget, zh)?.text).toMatch(
      /^需要人决定：步骤「apply」没有开始。它要取步骤「fetch」交回的结果，但要的内容取不到。/,
    );
    // A failed step is why the run paused, not the files: the general note stays.
    expect(goalStateNote(paused('failed'), undefined, budget, zh)?.text).toMatch(
      /^需要人决定：验收没通过、动作被拒绝或过期/,
    );
    // A step that reads no files, and none failed: nothing below is marked (legacy 579).
    expect(
      goalStateNote(paused('succeeded', { filesFrom: undefined }), undefined, budget, zh)?.text,
    ).toBe('需要人决定：现在没有失败的步骤要处理。可以继续、修订计划或结束目标。');
  });

  it('legacy 1216: a paused run says which step cannot take which value, why, and what to do — a credential apart from a value that is not there', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    type Binding = NonNullable<PlanHint['unavailableBindings']>[number];
    const binding = (reason: Binding['reason'], path = 'items', from = 'collect'): Binding => ({
      reason,
      to: 'items',
      from,
      path,
    });
    const hint = (...unavailableBindings: Binding[]): PlanHint => ({
      code: 'step_binding_unavailable',
      message: 'm',
      stepKey: 'report',
      unavailableBindings,
    });
    const paused = (given: PlanHint, overrides: Partial<StepRunWire> = {}) => {
      const detail = goalDetail();
      return {
        ...detail,
        status: 'paused' as const,
        pauseReason: 'needs_decision' as const,
        steps: [
          stepRun({ id: 'sr-collect', stepKey: 'collect', status: 'succeeded', attemptCount: 1 }),
          stepRun({
            id: 'sr-report',
            stepKey: 'report',
            status: 'ready',
            attemptCount: 0,
            ...overrides,
          }),
        ],
        planRevision: { ...detail.planRevision, hints: [given] },
      };
    };
    const redacted = hint(binding('credential_redacted'));
    expect(goalStateNote(paused(redacted), undefined, budget, zh)).toEqual({
      tone: 'warn',
      text: '需要人决定：步骤「report」没有开始。它要取步骤「collect」交回的结果，里面有疑似密钥的内容，平台不把这样的内容交给下一步。只按「继续」还会停在这里；可以怎么做，见下面「步骤」里的说明。',
    });
    expect(goalStateNote(paused(redacted), undefined, budget, en)?.text).toBe(
      'A person must decide: step “report” did not start. It takes what step “collect” handed back, which holds a suspected credential, and the platform hands none on. Resuming alone pauses it here again; see the note under Steps for what you can do.',
    );
    expect(planHintText(redacted, zh, new Map(), 'revision')).toBe(
      '步骤「report」的输入取不到步骤「collect」输出的「items」（里面有疑似密钥的内容，交回时已经遮住）：平台不把疑似密钥的内容交给下一步，这一步不会开始，目标会停在这里等人处理。只按「继续」还会停在同一处，直接改这一步的输入也没有用。可以结束这个目标，在对话里让智能体重新提一个，说明步骤「collect」交回的结果里不要带密钥；也可以在「修订计划…」里移除这一步，换一个不取这项内容的新步骤。',
    );
    expect(planHintText(redacted, en, new Map(), 'revision')).toBe(
      'Step “report” cannot take into its input “items” of step “collect”’s output (it holds a suspected credential, masked when that step reported it); the platform hands no suspected credential on — the step would not start, and the goal would pause there for a person. Resuming alone pauses it there again, and so does changing the step’s own input. End this goal and ask the agent in a chat for a new one, with no credential in what step “collect” hands back; or remove the step under “Revise plan…” and add one that does not take this value.',
    );
    expect(stepHintChipLabel(redacted, zh)).toBe('输入里有疑似密钥');
    expect(isStepAuthorityHint(redacted)).toBe(true);
    expect(bindingPauseStep(paused(redacted))).toBe('report');
    expect(stepHeldLabel(paused(redacted), 'report', zh)).toBe('没有开始（被拦下）');

    // Nothing there to take: no word of a credential.
    const missing = hint(binding('nothing_selected'));
    expect(goalStateNote(paused(missing), undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「report」没有开始。它要取步骤「collect」交回的结果，但要的内容取不到。只按「继续」还会停在这里；可以怎么做，见下面「步骤」里的说明。',
    );
    expect(planHintText(missing, zh, new Map(), 'revision')).toBe(
      '步骤「report」的输入取不到步骤「collect」输出的「items」（输出里没有这一项）：这一步不会开始，目标会停在这里等人处理。只按「继续」还会停在同一处，直接改这一步的输入也没有用。可以结束这个目标，在对话里让智能体重新提一个；也可以在「修订计划…」里移除这一步，换一个不取这项内容的新步骤。',
    );
    expect(stepHintChipLabel(missing, zh)).toBe('取不到输入');

    // Several: three named, the rest counted; the sources to redo are those with a credential.
    const many = planHintText(
      hint(
        binding('credential_field', 'db.password', 'scan'),
        binding('credential_suspected', 'word'),
        binding('source_skipped', 'zone', 'probe'),
        binding('no_output', 'rest', 'probe'),
      ),
      zh,
      new Map(),
      'revision',
    );
    expect(many).toContain('「db.password」（取到的内容来自名字像密钥的字段）');
    expect(many).toContain('「word」（取到的内容疑似密钥）');
    expect(many).toContain('「zone」（那一步被跳过了，没有输出），另有 1 项：');
    expect(many).toContain('说明步骤「scan」、「collect」交回的结果里不要带密钥');
    expect(many).toContain('换一个不取这些内容的新步骤');

    // UX on #1962: right after a revision the step it put in is still `pending`, and the page does
    // not read the goal again when it turns `ready` — with its earlier steps done it is the one.
    const revised = (source: StepRunWire['status']) => {
      const detail = paused(redacted, { status: 'pending' });
      const plan = {
        steps: [
          { key: 'collect', worker: { definitionId: 'w', version: 1 }, input: {} },
          { key: 'report', worker: { definitionId: 'w', version: 1 }, dependsOn: ['collect'] },
        ],
      };
      return {
        ...detail,
        steps: detail.steps.map((step) =>
          step.stepKey === 'collect' ? { ...step, status: source } : step,
        ),
        planRevision: { ...detail.planRevision, revision: 2, plan },
      };
    };
    expect(goalStateNote(revised('succeeded'), undefined, budget, zh)?.text).toContain(
      '步骤「report」没有开始。它要取步骤「collect」交回的结果',
    );
    expect(bindingPauseStep(revised('succeeded'))).toBe('report');
    expect(bindingPauseStep(revised('skipped'))).toBe('report');
    expect(stepHeldLabel(revised('succeeded'), 'report', zh)).toBe('没有开始（被拦下）');

    // The step the revision replaced had failed: nothing is left to decide about that one.
    const replaced = revised('succeeded');
    const replacing = {
      ...replaced,
      steps: [
        ...replaced.steps,
        stepRun({ id: 'sr-old', stepKey: 'report', status: 'failed', supersededInRevision: 2 }),
      ],
    };
    expect(bindingPauseStep(replacing)).toBe('report');
    expect(goalStateNote(replacing, undefined, budget, zh)?.text).toContain(
      '步骤「report」没有开始',
    );

    // A step not up yet, or a run paused for a failed step, is not what this pause is about.
    expect(bindingPauseStep(revised('running'))).toBeNull();
    expect(stepHeldLabel(revised('running'), 'report', zh)).toBeNull();
    const failed = paused(redacted);
    expect(
      bindingPauseStep({
        ...failed,
        steps: [...failed.steps, stepRun({ id: 'sr-x', stepKey: 'x', status: 'failed' })],
      }),
    ).toBeNull();
    expect(bindingPauseStep({ ...paused(redacted), status: 'running' })).toBeNull();
  });

  it('legacy 515 (UX acceptance of #1486): a step the evaluation seal kept from starting says so, not the general note', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const refused = (reason: string, overrides: Partial<StepRunWire> = {}) =>
      stepRun({
        id: 'sr-fetch',
        stepKey: 'fetch',
        status: 'failed',
        failureCategory: 'transient',
        attemptCount: 1,
        attempts: [
          {
            attempt: 1,
            taskId: 'task-fetch-1',
            status: 'failed',
            createdAt: '2026-10-20T00:01:00.000Z',
            failureReason: reason,
            rework: false,
            outputProblems: null,
            outputProblemCount: 0,
          },
        ],
        ...overrides,
      });
    const paused = (steps: StepRunWire[], extra: Partial<GoalDetailWire> = {}) => ({
      ...goalDetail(),
      status: 'paused' as const,
      pauseReason: 'needs_decision' as const,
      steps,
      ...extra,
    });

    const withheld = paused([refused('evaluation_withheld')]);
    expect(goalStateNote(withheld, undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「fetch」第 1 次尝试没有启动，因为 Worker 要读的内容（这一步的输入、Worker 的系统提示词、平台的附加指令或挂载的 Skill）里有评测用例集留作测试的部分。重试会被同样拦下，因为重试沿用这次的 Worker 版本和 Skill。请修订计划，去掉这一步输入里的那段，或让这一步改用不含它的 Worker 版本（由工作区所有者或构建者发布）；在平台的附加指令里的话，平台管理员可以在「平台设置」里修改，之后再重试这一步；也可以取消目标。',
    );
    expect(goalStateNote(withheld, undefined, budget, en)?.text).toBe(
      'A person must decide: step fetch’s attempt 1 did not start, because what its Worker would read (the step’s input, the Worker’s system prompt, the platform’s appended instructions or a mounted Skill) holds text an evaluation suite keeps for testing. A retry is refused the same way, since it keeps this attempt’s Worker version and Skills. Revise the plan so the step’s input leaves it out, or so the step uses a Worker version without it (a workspace owner or builder publishes one); if it is in the platform’s appended instructions, a platform administrator can change them in Platform settings, then retry the step; or cancel the goal.',
    );
    // UX P2 on #1486: get_goal says whether that pause holds now. Released: the step can be
    // retried; not read (another caller of the note): what a person does either way.
    const pausedAgents = paused([refused('evaluation_paused')]);
    expect(goalStateNote(pausedAgents, undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「fetch」第 1 次尝试没有启动，因为当时评测防泄漏暂停了代请求人行动的智能体。这个暂停已经解除，可以重试这一步，也可以修订计划或取消目标。',
    );
    expect(goalStateNote(pausedAgents, undefined, budget, en)?.text).toBe(
      'A person must decide: step fetch’s attempt 1 did not start, because the evaluation seal had paused the agents acting for the requester. That pause has been released: the step can be retried now, or revise the plan or cancel the goal.',
    );
    const { requesterAgentsPaused: _read, ...notRead } = pausedAgents;
    expect(goalStateNote(notRead, undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「fetch」第 1 次尝试没有启动，因为评测防泄漏暂停了代请求人行动的智能体。工作区所有者在「评测」查看并解除暂停后，可以重试这一步；在此之前重试也会被拒。也可以取消目标。',
    );
    expect(goalStateNote(notRead, undefined, budget, en)?.text).toMatch(
      /^A person must decide: step fetch’s attempt 1 did not start, because the evaluation seal has paused the agents acting for the requester\. Once a workspace owner reviews and releases the pause under Evaluation/,
    );
    // The planner's round under this pause (which the seal may refuse too) does not hide it.
    const planning = paused([refused('evaluation_withheld')], {
      planningRounds: [
        {
          id: 'r-1',
          status: 'running',
          kind: 'proposal',
          basedOnRevision: 1,
          point: 'step_failure',
          stepRunId: 'sr-fetch',
          stepKey: 'fetch',
          stepAttempt: 1,
          failureCategory: 'transient',
          acceptanceRound: null,
          taskId: 'task-planner-1',
          revision: null,
          revisionClass: null,
          classReasons: [],
          outcomeReason: null,
          detail: null,
          createdAt: '2026-10-20T00:05:00.000Z',
          settledAt: null,
        },
      ],
    });
    expect(goalStateNote(planning, undefined, budget, zh)?.text).toMatch(
      /^需要人决定：步骤「fetch」第 1 次尝试没有启动/,
    );
    // Only the latest attempt counts, and only on the plan in force; another failure keeps the
    // general note.
    const [first] = refused('evaluation_withheld').attempts;
    const [workerFailed] = refused('worker_failed').attempts;
    if (!first || !workerFailed) throw new Error('fixture has an attempt');
    const retriedSince = refused('evaluation_withheld', {
      attemptCount: 2,
      attempts: [first, { ...workerFailed, attempt: 2, taskId: 'task-fetch-2' }],
    });
    expect(goalStateNote(paused([retriedSince]), undefined, budget, zh)?.text).toMatch(
      /^需要人决定：验收没通过、动作被拒绝或过期/,
    );
    const superseded = paused([
      refused('evaluation_withheld', { supersededInRevision: 2 }),
      refused('worker_failed', { id: 'sr-b', stepKey: 'b' }),
    ]);
    expect(goalStateNote(superseded, undefined, budget, zh)?.text).toMatch(
      /^需要人决定：验收没通过、动作被拒绝或过期/,
    );
  });

  it('legacy 1065: a verifying goal that waits for its requester alone says so, as a wait on them', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const verifying = (awaitingConfirmation: boolean): GoalDetailWire => ({
      ...goalDetail(),
      status: 'verifying',
      awaitingConfirmation,
    });
    // UX P3 on #1749: the requester reads it as theirs to do, with the two buttons they have.
    const asRequester = { readerIsRequester: true };
    expect(goalStateNote(verifying(true), undefined, budget, zh, asRequester)).toEqual({
      tone: 'warn',
      text: '平台能做的验收检查都已通过（或没有），只等你确认是否达成：用「确认达成」，或用「结束目标…」按未达成结束。',
    });
    expect(goalStateNote(verifying(true), undefined, budget, en, asRequester)?.text).toBe(
      'Every check the platform makes passed (or there is none); only your word is left: Confirm achieved, or End goal… as not achieved.',
    );
    // Anyone else is told whose word it waits for, and no button they do not have.
    expect(goalStateNote(verifying(true), undefined, budget, zh)).toEqual({
      tone: 'warn',
      text: '平台能做的验收检查都已通过（或没有），只等请求人确认是否达成。',
    });
    expect(
      goalStateNote(verifying(true), undefined, budget, en, { readerIsRequester: false })?.text,
    ).toBe(
      'Every check the platform makes passed (or there is none); only the requester’s word is left.',
    );
    // Still checking: the platform's own note, as before.
    expect(goalStateNote(verifying(false), undefined, budget, zh)).toEqual({
      tone: 'info',
      text: '所有步骤都已完成，平台正在做目标的验收检查。',
    });
  });

  it('UX P3 on #1749: every note atop the page that names the requester says 你 to them; anyone else reads it as before', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const you = { readerIsRequester: true };
    const both = (goal: Parameters<typeof goalStateNote>[0]) => ({
      zh: goalStateNote(goal, undefined, budget, zh, you)?.text ?? '',
      en: goalStateNote(goal, undefined, budget, en, you)?.text ?? '',
      // The same goal read by someone else.
      other: goalStateNote(goal, undefined, budget, zh)?.text ?? '',
    });
    const paused = (
      pauseReason: NonNullable<GoalDetailWire['pauseReason']>,
      extra: Partial<GoalDetailWire> = {},
    ): GoalDetailWire => ({ ...goalDetail(), status: 'paused', pauseReason, ...extra });
    const ready = [
      stepRun({ id: 'sr-a', stepKey: 'a', status: 'ready', attemptCount: 0, attempts: [] }),
    ];
    const withHints = (hints: GoalDetailWire['planRevision']['hints']) => ({
      steps: ready,
      planRevision: { ...goalDetail().planRevision, hints },
    });
    const sealRefused = (reason: string) => [
      stepRun({
        status: 'failed',
        failureCategory: 'transient',
        attempts: [
          {
            attempt: 1,
            taskId: 'task-fetch-1',
            status: 'failed',
            createdAt: '2026-10-20T00:01:00.000Z',
            failureReason: reason,
            rework: false,
            outputProblems: null,
            outputProblemCount: 0,
          },
        ],
      }),
    ];
    const cases: [string, GoalDetailWire, string][] = [
      [
        'proposed',
        { ...goalDetail(), status: 'proposed', requesterAgentsPaused: true },
        '等你确认计划、验收检查和预算；确认之后才开始。另外，评测防泄漏暂停了代你行动的智能体：确认之后步骤也不会启动，要等工作区所有者在「评测」解除暂停。',
      ],
      [
        'running, the seal ahead',
        { ...goalDetail(), status: 'running', requesterAgentsPaused: true },
        '评测防泄漏暂停了代你行动的智能体：暂停解除之前，这个目标的步骤都不会启动，目标会停下等人决定。工作区所有者在「评测」查看并解除暂停。',
      ],
      [
        'paused by the requester',
        paused('requested', { pausedBy: 'p-alice', pausedByAuthority: 'requester' }),
        '你暂停了这个目标，继续之前不会开始新的步骤。',
      ],
      [
        'held by an owner',
        paused('requested', { pausedBy: 'p-owner', pausedByAuthority: 'owner' }),
        '这个目标已被工作区所有者锁定（谁锁定的见概览里的「暂停人」）：你要等所有者解除锁定才能继续，在此之前仍可以改计划、结束或取消它。',
      ],
      [
        'cannot start Workers',
        paused(
          'authority_lost',
          withHints([{ code: 'requester_cannot_start_workers', message: 'm' }]),
        ),
        '你现在不能启动 Worker（角色不允许，或已被停用），目标暂停了。可以由工作区所有者在「成员」查看你的角色和状态；恢复之后才能继续。',
      ],
      [
        'lost a step’s authority',
        paused(
          'authority_lost',
          withHints([
            {
              code: 'step_gate_not_held',
              message: 'm',
              stepKey: 'a',
              gatekeeperIds: ['11111111-2222-4333-8444-555555555555'],
            },
          ]),
        ),
        '你现在没有步骤「a」需要的授权，这一步没有开始，目标暂停了。有了授权或改计划之后才能继续，见下面「步骤」里的说明。',
      ],
      [
        'lost authority, no hint',
        paused('authority_lost'),
        '你现在没有下一步需要的授权，目标暂停了。有了授权或改计划之后才能继续。',
      ],
      [
        'agent settings exclude the step',
        paused(
          'needs_decision',
          withHints([{ code: 'step_definition_excluded', message: 'm', stepKey: 'a' }]),
        ),
        '需要人决定：你的智能体设置排除了步骤「a」的 Worker，这一步没有开始。见下面「步骤」里的说明。',
      ],
      [
        'the seal paused the agents',
        paused('needs_decision', { steps: ready, requesterAgentsPaused: true }),
        '需要人决定：评测防泄漏暂停了代你行动的智能体，暂停解除之前这个目标的步骤都不会启动，按「继续」也会再停下。工作区所有者在「评测」查看并解除暂停后才能继续；也可以修订计划或结束目标。',
      ],
      [
        // Read without the pause's state (another caller of the note).
        'the seal refused a start, pause not read',
        (({ requesterAgentsPaused: _notRead, ...rest }) => rest as GoalDetailWire)(
          paused('needs_decision', { steps: sealRefused('evaluation_paused') }),
        ),
        '需要人决定：步骤「fetch」第 1 次尝试没有启动，因为评测防泄漏暂停了代你行动的智能体。工作区所有者在「评测」查看并解除暂停后，可以重试这一步；在此之前重试也会被拒。也可以取消目标。',
      ],
      [
        'the seal refused a start, released since',
        paused('needs_decision', {
          steps: sealRefused('evaluation_paused'),
          requesterAgentsPaused: false,
        }),
        '需要人决定：步骤「fetch」第 1 次尝试没有启动，因为当时评测防泄漏暂停了代你行动的智能体。这个暂停已经解除，可以重试这一步，也可以修订计划或取消目标。',
      ],
    ];
    for (const [name, goal, zhText] of cases) {
      const note = both(goal);
      expect(note.zh, name).toBe(zhText);
      expect(note.en, name).not.toMatch(/requester/i);
      expect(note.en, name).toMatch(/\byou(r)?\b/i);
      // Someone else reads the third person, as before.
      expect(note.other, name).toContain('请求人');
      expect(note.other, name).toBe(note.zh.replaceAll('你', '请求人'));
    }
    // The English, where its grammar changes with the person.
    expect(both(paused('requested', { pausedByAuthority: 'requester' })).en).toBe(
      'You paused this goal; no step starts until you resume it.',
    );
    expect(
      both(
        paused(
          'authority_lost',
          withHints([{ code: 'requester_cannot_start_workers', message: 'm' }]),
        ),
      ).en,
    ).toBe(
      'You cannot start Workers now (your role, or your account is disabled), so the goal is paused. A workspace owner can check your role and status in Members; it goes on once that is back.',
    );
    expect(both(paused('authority_lost')).en).toBe(
      'You do not hold what the next step needs; the goal is paused until that authority is there or the plan changes.',
    );
  });

  it('UX P2 on #1486: while the evaluation seal pauses the requester’s agents, the goal says nothing starts until it is released', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const held = (extra: Partial<GoalDetailWire> = {}): GoalDetailWire => ({
      ...goalDetail(),
      status: 'paused',
      pauseReason: 'needs_decision',
      requesterAgentsPaused: true,
      // The attempt was refused before its Task was made: the step is still ready.
      steps: [stepRun({ status: 'ready', attemptCount: 0, attempts: [] })],
      ...extra,
    });
    expect(goalStateNote(held(), undefined, budget, zh)?.text).toBe(
      '需要人决定：评测防泄漏暂停了代请求人行动的智能体，暂停解除之前这个目标的步骤都不会启动，按「继续」也会再停下。工作区所有者在「评测」查看并解除暂停后才能继续；也可以修订计划或结束目标。',
    );
    expect(goalStateNote(held(), undefined, budget, en)?.text).toBe(
      'A person must decide: The evaluation seal has paused the agents acting for the requester: until the pause is released no step of this goal starts, and resuming it only stops it again. It can go on once a workspace owner reviews and releases the pause under Evaluation; you can also revise the plan or end the goal.',
    );
    // Its step reads as held back, as the pause says — not 「可以开始」.
    expect(stepHeldLabel(held(), 'fetch', zh)).toBe('没有开始（被拦下）');
    expect(stepHeldLabel(held({ requesterAgentsPaused: false }), 'fetch', zh)).toBeNull();
    // Released: back to what the run says without it.
    expect(goalStateNote(held({ requesterAgentsPaused: false }), undefined, budget, zh)?.text).toBe(
      '需要人决定：现在没有失败的步骤要处理。可以继续、修订计划或结束目标。',
    );

    // A step refused for content reserved for evaluation needs a revision as well.
    const withheld = held({
      steps: [
        stepRun({
          status: 'failed',
          failureCategory: 'transient',
          attemptCount: 1,
          attempts: [
            {
              attempt: 1,
              taskId: 'task-fetch-1',
              status: 'failed',
              createdAt: '2026-10-20T00:01:00.000Z',
              failureReason: 'evaluation_withheld',
              rework: false,
              outputProblems: null,
              outputProblemCount: 0,
            },
          ],
        }),
      ],
    });
    expect(goalStateNote(withheld, undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「fetch」第 1 次尝试没有启动。评测防泄漏暂停了代请求人行动的智能体，暂停解除之前这个目标的步骤都不会启动，按「继续」也会再停下。工作区所有者在「评测」查看并解除暂停后才能继续；也可以修订计划或结束目标。另外，这一步的 Worker 要读的内容里有评测用例集留作测试的部分，解除暂停后直接重试也会被同样拦下，怎么处理见下面这一步的说明。',
    );
    expect(goalStateNote(withheld, undefined, budget, en)?.text).toMatch(
      /^A person must decide: step fetch’s attempt 1 did not start\. The evaluation seal has paused .* Besides, what this step’s Worker would read holds text an evaluation suite keeps for testing/,
    );

    // A planner proposal waiting under the pause does not hide it: nothing starts either way.
    const proposal = held({
      currentRevision: 1,
      revisions: [
        {
          ...goalDetail().revisions[0],
          revision: 2,
          status: 'proposed',
          proposer: 'planner',
          basedOnRevision: 1,
        } as GoalDetailWire['revisions'][number],
      ],
    });
    expect(goalStateNote(proposal, undefined, budget, zh)?.text).toMatch(
      /^需要人决定：评测防泄漏暂停了/,
    );
    expect(
      goalStateNote({ ...proposal, requesterAgentsPaused: false }, undefined, budget, zh)?.text,
    ).toBe(
      '需要人决定：目标规划器为这次失败提了第 2 版修订，在下面「目标规划器」里决定接受还是拒绝。',
    );

    // C-006 TR3b: a reported end is neither achieved nor not achieved — never warned as one.
    const reported = {
      ...goalDetail(),
      status: 'completed' as const,
      outcome: 'reported' as const,
      outcomeBasis: null,
      readOnly: true,
      fromTrigger: {
        triggerId: 'tr-1',
        triggerName: '每日巡检',
        triggerRunId: 'trr-1',
        chatId: 'chat-tr-1',
      },
    };
    // Its last sentence points to the scheduled task's own conversation (UX on #1721).
    expect(goalStateNote(reported, undefined, budget, zh)).toEqual({
      tone: 'info',
      text: '已汇报：定时任务的只读运行，步骤都已完成；没有验收，不判达成与否。',
      chat: { chatId: 'chat-tr-1', text: '结果见定时任务的对话。' },
    });
    expect(goalStateNote(reported, undefined, budget, en)?.chat).toEqual({
      chatId: 'chat-tr-1',
      text: 'Its results are in the scheduled task’s chat.',
    });

    // Before it stops: a running goal, and one waiting for its confirmation.
    const running = { ...goalDetail(), status: 'running' as const, requesterAgentsPaused: true };
    expect(goalStateNote(running, undefined, budget, zh)).toEqual({
      tone: 'warn',
      text: '评测防泄漏暂停了代请求人行动的智能体：暂停解除之前，这个目标的步骤都不会启动，目标会停下等人决定。工作区所有者在「评测」查看并解除暂停。',
    });
    expect(
      goalStateNote({ ...running, requesterAgentsPaused: false }, undefined, budget, zh),
    ).toBeNull();
    const proposed = { ...goalDetail(), status: 'proposed' as const, requesterAgentsPaused: true };
    expect(goalStateNote(proposed, undefined, budget, zh)?.text).toBe(
      '等请求人确认计划、验收检查和预算；确认之后才开始。另外，评测防泄漏暂停了代请求人行动的智能体：确认之后步骤也不会启动，要等工作区所有者在「评测」解除暂停。',
    );
    expect(goalStateNote(proposed, undefined, budget, en)?.text).toBe(
      'Waiting for the requester to confirm the plan, its checks and budget; nothing starts before that. Besides, the evaluation seal has paused the agents acting for the requester: even once confirmed, no step starts until a workspace owner releases the pause under Evaluation.',
    );
  });

  it('legacy 515: a step card reads the seal’s refusal, never the category’s automatic retry', () => {
    const [running] = stepRun().attempts;
    if (!running) throw new Error('fixture has an attempt');
    const failedWith = (reason: string, status: StepRunWire['status'] = 'failed') =>
      stepRun({
        status,
        failureCategory: 'transient',
        attempts: [{ ...running, status: 'failed', failureReason: reason }],
      });
    expect(sealRefusedReasonOf(failedWith('evaluation_withheld'))).toBe('evaluation_withheld');
    expect(sealRefusedReasonOf(failedWith('evaluation_paused'))).toBe('evaluation_paused');
    expect(sealRefusedReasonOf(failedWith('worker_failed'))).toBeNull();
    // Retried since (the run is no longer failed): the category's own words again.
    expect(sealRefusedReasonOf(failedWith('evaluation_withheld', 'running'))).toBeNull();

    const withheld = stepFailureText('transient', zh, 'evaluation_withheld');
    expect(withheld.short).toBe('含评测保留的内容');
    expect(withheld.detail).toContain('平台不自动重试');
    expect(withheld.detail).not.toContain('平台会在尝试次数内自动重试');
    const paused = stepFailureText('transient', en, 'evaluation_paused');
    expect(paused.short).toBe('Agents paused');
    expect(paused.detail).toContain('Evaluation');
    expect(stepFailureText('transient', zh).detail).toContain('平台会在尝试次数内自动重试');
  });

  it('GO19b: steps that call the same action and come to the same are one line; the requester reads it as their own', () => {
    const about = (stepKey: string, fields: Partial<PlanHint> = {}): PlanHint => ({
      code: 'step_action_needs_approval',
      message: stepKey,
      stepKey,
      operationName: 'restart',
      gatekeeperIds: ['gk-1'],
      deciders: { owners: 1, operators: 0, requesterMayDecide: true },
      ...fields,
    });
    const unasked = (stepKey: string, fields: Partial<PlanHint> = {}) =>
      about(stepKey, { code: 'step_action_unasked', deciders: undefined, ...fields });
    const hints = [
      about('a'),
      unasked('u'),
      about('b'),
      unasked('v', { sourceKeys: ['scan'] }),
      unasked('w', { operationName: 'reload' }),
      unasked('x'),
    ];
    // Other people may approve it: another line, or one of them would be told of the wrong ones.
    expect(
      sameActionsOnce([
        about('a'),
        about('b', { deciders: { owners: 1, operators: 0, requesterMayDecide: false } }),
      ]),
    ).toHaveLength(2);
    expect(sameActionsOnce(hints).map(({ steps }) => steps)).toEqual([
      ['a', 'b'],
      ['u', 'x'],
      ['v'],
      ['w'],
    ]);
    const gates = new Map([['gk-1', 'cert-gate']]);
    const lines = planHintLines(hints, zh, gates, 'proposed', true).map(({ text }) => text);
    expect(lines[0]).toBe(
      '步骤「a」、「b」各要在门「cert-gate」上执行一次 restart：按现在的规则，轮到每一步时都会停下来等审批，能批的人：所有者 1 人、你自己。',
    );
    expect(lines[1]).toBe(
      '步骤「u」、「x」各要在门「cert-gate」上执行一次 restart：按现在的规则，轮到每一步时都会直接执行，不再问人。',
    );
    expect(lines).toHaveLength(4);
    const [first] = planHintLines([about('a')], zh, gates, 'proposed');
    expect(first?.text).toMatch(/^步骤「a」要在门「cert-gate」上执行 restart：.*请求人自己。$/);
    // Two hints with the same key stay two lines.
    expect(
      sameActionsOnce(
        [hints[0], hints[0]].map((hint) => ({ ...hint, code: 'step_gate_not_held' }) as PlanHint),
      ),
    ).toHaveLength(2);
  });

  it('GO19b: a step whose action did not run says who said no, or that nobody answered', () => {
    const failed = (
      actions: readonly Partial<StepRunWire['actions'][number]>[],
      failureCategory: StepRunWire['failureCategory'] = 'action_refused',
    ) =>
      actionNotRunOf({
        failureCategory,
        actions: actions.map((action, i) => ({
          actionRequestId: `ar-${i}`,
          status: 'failed',
          failureKind: null,
          failureCode: null,
          reconciliation: null,
          ...action,
        })),
      });
    const causes = [
      [failed([{ status: 'rejected' }]), '动作没有获批'],
      [failed([{ status: 'expired' }]), '没人及时审批'],
      [failed([{ status: 'denied' }]), '审批规则不允许'],
      [failed([{ failureKind: 'refused' }]), '门拒绝执行'],
      // None shown: the category's own words.
      [failed([]), '动作被拒'],
    ] as const;
    expect(
      causes.map(([cause]) => stepFailureText('action_refused', zh, null, cause).short),
    ).toEqual(causes.map(([, short]) => short));
    // The one it failed over is the latest that did not run: an earlier attempt's is past.
    expect(failed([{ status: 'rejected' }, { status: 'expired' }])).toBe('expired');
    expect(failed([{ status: 'denied' }, { status: 'executed' }])).toBe('denied');
    expect(failed([{ status: 'rejected' }], 'outcome_unknown')).toBeNull();
  });

  it('S11 GO8a: a paused run names the step that did not start, and why', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const paused = (
      reason: 'needs_decision' | 'authority_lost',
      hints: GoalDetailWire['planRevision']['hints'],
      steps = [
        stepRun({ id: 'sr-a', stepKey: 'a', status: 'ready', attemptCount: 0, attempts: [] }),
      ],
    ) => {
      const detail = goalDetail();
      return {
        ...detail,
        status: 'paused' as const,
        pauseReason: reason,
        steps,
        planRevision: { ...detail.planRevision, hints },
      };
    };
    const draft = {
      code: 'step_skill_draft' as const,
      message: 'm',
      stepKey: 'a',
      skillRefs: ['cert-rotation'],
    };
    expect(goalStateNote(paused('needs_decision', [draft]), undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「a」的 Worker 要用的 Skill「cert-rotation」还只是草稿，这一步没有开始。在「能力目录」发布之后按「继续」，或者在「修订计划…」里改这一步对 Worker 的调整把它换掉，见下面「步骤」里的说明。',
    );
    expect(goalStateNote(paused('needs_decision', [draft]), undefined, budget, en)?.text).toMatch(
      /^A person must decide: the Worker of step “a” uses Skill “cert-rotation”, still a draft, so the step did not start\./,
    );
    expect(
      goalStateNote(
        paused('needs_decision', [
          { code: 'step_model_not_allowed', message: 'm', stepKey: 'a', model: 'big-model' },
        ]),
        undefined,
        budget,
        en,
      )?.text,
    ).toMatch(/^A person must decide: step “a” sets its Worker’s model to “big-model”/);
    expect(
      goalStateNote(
        paused('needs_decision', [{ ...draft, code: 'step_skill_deprecated' }]),
        undefined,
        budget,
        zh,
      )?.text,
    ).toMatch(
      /Skill「cert-rotation」已经弃用，这一步没有开始。在「修订计划…」里改这一步对 Worker 的调整，换一个已发布的 Skill/,
    );
    // One step with several reasons: every one named, not only the one its attempt was refused for
    // (UX P3-2).
    expect(
      goalStateNote(
        paused('needs_decision', [
          { code: 'step_model_not_allowed', message: 'm', stepKey: 'a', model: 'big-model' },
          draft,
        ]),
        undefined,
        budget,
        zh,
      )?.text,
    ).toBe(
      '需要人决定：步骤「a」不能照计划往下做：模型不允许、Skill 还是草稿。见下面「步骤」里的说明。',
    );
    // A step waiting to be tried again (review #493 P2): its model is checked again, and the note
    // says it was not tried again.
    const retried = paused(
      'needs_decision',
      [{ code: 'step_model_not_offered', message: 'm', stepKey: 'a', model: 'gone-model' }],
      [stepRun({ id: 'sr-a', stepKey: 'a', status: 'ready', attemptCount: 1 })],
    );
    expect(goalStateNote(retried, undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「a」给 Worker 设定的模型「gone-model」已经不在模型目录里，这一步没有再试。见下面「步骤」里的说明。',
    );
    expect(goalStateNote(retried, undefined, budget, en)?.text).toMatch(
      /which the model catalog no longer offers, so the step was not tried again\./,
    );
    // The steps card says the same of the step (UX P3-6): ready after an attempt, in force.
    expect([...retriedStepKeys(retried)]).toEqual(['a']);
    expect([
      ...retriedStepKeys({
        steps: [
          stepRun({ id: 'sr-a', stepKey: 'a', status: 'ready', attemptCount: 0, attempts: [] }),
          stepRun({ id: 'sr-b', stepKey: 'b', status: 'running', attemptCount: 1 }),
          stepRun({
            id: 'sr-c',
            stepKey: 'c',
            status: 'ready',
            attemptCount: 1,
            supersededInRevision: 2,
          }),
        ],
      }),
    ]).toEqual([]);
    expect(
      goalStateNote(
        paused('needs_decision', [
          { code: 'step_definition_excluded', message: 'm', stepKey: 'a' },
        ]),
        undefined,
        budget,
        zh,
      )?.text,
    ).toMatch(/^需要人决定：请求人的智能体设置排除了步骤「a」的 Worker/);
    // Two steps that would not start: both named, the notes under Steps say why.
    const two = paused(
      'needs_decision',
      [draft, { ...draft, stepKey: 'b' }],
      [
        stepRun({ id: 'sr-a', stepKey: 'a', status: 'ready', attemptCount: 0, attempts: [] }),
        stepRun({ id: 'sr-b', stepKey: 'b', status: 'ready', attemptCount: 0, attempts: [] }),
      ],
    );
    expect(goalStateNote(two, undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「a」、「b」不能照计划往下做。见下面「步骤」里的说明。',
    );
    // A step still waiting for others is not why the run paused; none failed either, so nothing
    // below is marked (legacy 579).
    const pending = paused(
      'needs_decision',
      [draft],
      [stepRun({ id: 'sr-a', stepKey: 'a', status: 'pending', attemptCount: 0, attempts: [] })],
    );
    expect(goalStateNote(pending, undefined, budget, zh)?.text).toBe(
      '需要人决定：现在没有失败的步骤要处理。可以继续、修订计划或结束目标。',
    );
    // Nor is a draft while another step failed.
    const failed = paused(
      'needs_decision',
      [draft],
      [
        stepRun({ id: 'sr-a', stepKey: 'a', status: 'ready', attemptCount: 0, attempts: [] }),
        stepRun({ id: 'sr-b', stepKey: 'b', status: 'failed', failureCategory: 'action_refused' }),
      ],
    );
    expect(goalStateNote(failed, undefined, budget, zh)?.text).toMatch(
      /^需要人决定：验收没通过、动作被拒绝或过期/,
    );

    // authority_lost: the step whose gate the requester lost, or the requester as a whole.
    const gate = {
      code: 'step_gate_not_held' as const,
      message: 'm',
      stepKey: 'a',
      gatekeeperIds: ['11111111-2222-4333-8444-555555555555'],
    };
    expect(goalStateNote(paused('authority_lost', [gate]), undefined, budget, zh)?.text).toBe(
      '请求人现在没有步骤「a」需要的授权，这一步没有开始，目标暂停了。有了授权或改计划之后才能继续，见下面「步骤」里的说明。',
    );
    expect(
      goalStateNote(
        paused(
          'authority_lost',
          [gate],
          [stepRun({ id: 'sr-a', stepKey: 'a', status: 'ready', attemptCount: 2 })],
        ),
        undefined,
        budget,
        en,
      )?.text,
    ).toMatch(/needs, so it was not tried again and the goal is paused/);
    expect(
      goalStateNote(
        paused('authority_lost', [{ code: 'requester_cannot_start_workers', message: 'm' }]),
        undefined,
        budget,
        zh,
      )?.text,
    ).toMatch(/^请求人现在不能启动 Worker（角色不允许，或已被停用），目标暂停了。/);
    // Read without the plan (a list row), or with no hint: the general note.
    expect(goalStateNote(paused('authority_lost', []), undefined, budget, zh)?.text).toBe(
      '请求人现在没有下一步需要的授权，目标暂停了。有了授权或改计划之后才能继续。',
    );
  });

  it('legacy 544: a step pinned to a Worker or Skill version no longer published is named', () => {
    const worker = { code: 'step_worker_unavailable' as const, message: 'm', stepKey: 'scan' };
    expect(planHintText(worker, zh)).toBe(
      '步骤「scan」用的 Worker 版本已经不再发布（弃用了，或者不存在）：现在确认会被拒绝。可以驳回，让智能体换一个已发布的 Worker。',
    );
    expect(planHintText(worker, en, new Map(), 'revision')).toMatch(
      /^Step “scan” uses a Worker version that is no longer published \(deprecated, or not there\) — the step would not start, and the goal would pause there for a person\. You can pick a published Worker version for the step under “Revise plan…”, or remove the step there\.$/,
    );
    expect(stepHintChipLabel(worker, zh)).toBe('Worker 已不再发布');
    expect(stepHintChipLabel(worker, en)).toBe('Worker no longer published');
    // Confirming it was refused: the proposal cannot be confirmed any more, whatever else it says.
    expect(confirmRefusedText([worker], zh)).toBe(
      '步骤「scan」用的 Worker 版本已经不再发布，确认没有通过，这个提议不能再确认了。驳回它，或者在对话里让智能体重新提一个目标。',
    );
    expect(
      confirmRefusedText(
        [
          worker,
          { ...worker, stepKey: 'fix' },
          { code: 'step_model_not_offered', message: 'm', stepKey: 'x', model: 'gone' },
        ],
        en,
      ),
    ).toMatch(
      /^Steps “scan”, “fix” use Worker versions no longer published, so confirming was refused/,
    );

    // A step tried again mounts its last attempt's Skill versions, named by name and version — a
    // version whose row is gone by its id, cut short.
    const version = {
      code: 'step_skill_version_unavailable' as const,
      message: 'm',
      stepKey: 'scan',
      skillRefs: ['cert-rotation v2', '11111111-2222-4333-8444-555555555555 v1'],
    };
    expect(skillVersionShown('cert-rotation v2')).toBe('cert-rotation v2');
    expect(skillVersionShown('11111111-2222-4333-8444-555555555555 v1')).toBe('11111111 v1');
    expect(skillVersionShown('11111111-2222-4333-8444-555555555555')).toBe('11111111');
    expect(planHintText(version, zh, new Map(), 'revision', true)).toBe(
      '步骤「scan」上一次尝试用的 Skill「cert-rotation v2」、「11111111 v1」现在不能再用了（已弃用，或者试用的草稿改过、被丢弃或弃用）。重试要用同一个版本，所以这一步不会再试，目标会停在这里等人处理。在「修订计划…」里改动这一步（比如改它对 Worker 的调整），它会按现在的 Skill 重新开始；或者移除这一步。',
    );
    expect(planHintText(version, en, new Map(), 'revision', true)).toMatch(
      /^Step “scan”: the Skill versions “cert-rotation v2”, “11111111 v1” its last attempt used can no longer be used .* A retry uses the same versions, so the step would not be tried again/,
    );
    expect(stepHintChipLabel(version, zh)).toBe('上次的 Skill 版本不可用');
    expect(confirmRefusedText([version], zh)).toBeNull();

    // The pause names them, one reason each, or every reason of one step.
    const budget = goalBudgetRows(goalRun(), zh);
    const detail = goalDetail();
    const paused = (hints: GoalDetailWire['planRevision']['hints']) => ({
      ...detail,
      status: 'paused' as const,
      pauseReason: 'needs_decision' as const,
      steps: [stepRun({ id: 'sr-a', stepKey: 'scan', status: 'ready', attemptCount: 1 })],
      planRevision: { ...detail.planRevision, hints },
    });
    expect(goalStateNote(paused([version]), undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「scan」上一次尝试用的 Skill「cert-rotation v2」、「11111111 v1」现在不能再用了，重试要用同一个版本，所以这一步没有再试。在「修订计划…」里改动这一步（比如改它对 Worker 的调整），它会按现在的 Skill 重新开始；或者移除这一步，见下面「步骤」里的说明。',
    );
    expect(goalStateNote(paused([worker]), undefined, budget, en)?.text).toBe(
      'A person must decide: step “scan” uses a Worker version that is no longer published, so the step was not tried again. Pick a published Worker version for the step under “Revise plan…”, or remove the step there. See the note under Steps.',
    );
    expect(goalStateNote(paused([worker, version]), undefined, budget, zh)?.text).toBe(
      '需要人决定：步骤「scan」不能照计划往下做：Worker 已不再发布、上次用的 Skill 版本不可用。见下面「步骤」里的说明。',
    );
  });

  it("legacy 513: a step's refused action reads by its code, never as the code itself", () => {
    expect(actionFailureCodeText('credential_unavailable', zh)).toContain('录入我的凭证');
    expect(actionFailureCodeText('credential_unavailable', en)).not.toContain(
      'credential_unavailable',
    );
    expect(actionFailureCodeText('gate_unreachable', zh)).toBe('连不上门');
    // Legacy 700: the step has only the code, so the usual case's remedy is in its sentence.
    expect(actionFailureCodeText('target_refused', zh)).toContain('用门的 https:// 地址重新接入');
    expect(actionFailureCodeText('target_refused', en)).toContain('at its https:// address');
  });

  it('reads a predicate as a sentence: leaves, all / any / not', () => {
    expect(predicateSentence({ path: 'state', op: 'eq', value: 'running' }, zh)).toBe(
      'state 等于 "running"',
    );
    expect(predicateSentence({ path: 'items', op: 'exists' }, zh)).toBe('items 有值');
    expect(
      predicateSentence(
        {
          all: [
            { path: 'a', op: 'gte', value: 1 },
            { not: { path: 'b', op: 'contains', value: 'x' } },
          ],
        },
        zh,
      ),
    ).toBe('以下全部成立：a 不小于 1；并非（b 包含 "x"）');
    expect(predicateSentence({ any: [{ path: 'c', op: 'lt', value: 2 }] }, zh)).toBe(
      '以下任一成立：c 小于 2',
    );
  });

  it('reads a Fact check by its objects, without showing a full id', () => {
    const sentence = factCheckSentence(
      {
        linkType: 'runs_on',
        source: { objectType: 'Service', identity: { name: 'web' } },
        target: { objectId: '33333333-3333-4333-8333-333333333333' },
      },
      zh,
    );
    expect(sentence).toContain('Service（name="web"）');
    expect(sentence).toContain('33333333');
    expect(sentence).not.toContain('33333333-3333');
  });

  it('names an Object given by id by its name and type once it is read (legacy 470)', () => {
    const sentence = factCheckSentence(
      {
        linkType: 'runs_on',
        source: { objectType: 'Service', identity: { name: 'web' } },
        target: { objectId: '33333333-3333-4333-8333-333333333333' },
      },
      zh,
      new Map([['33333333-3333-4333-8333-333333333333', 'host-1 · Host']]),
    );
    expect(sentence).toBe('图谱里出现从 Service（name="web"） 到 host-1 · Host 的「runs_on」事实');
  });

  it('diffs two plans by step key, and says whether the acceptance changed', () => {
    const worker = { definitionId: 'wd', version: 1 };
    const before: GoalPlan = {
      steps: [
        { key: 'a', worker },
        { key: 'b', worker, input: { n: 1 } },
      ],
    };
    const after: GoalPlan = {
      steps: [
        { key: 'b', worker, input: { n: 2 } },
        { key: 'c', worker },
      ],
      acceptance: [{ kind: 'requester_confirm', key: 'ok', prompt: '好了吗' }],
    };
    expect(planDiff(before, after)).toEqual({
      added: ['c'],
      removed: ['a'],
      changed: ['b'],
      acceptanceChanged: true,
      deliverableChanged: false,
    });
    expect(planDiff(before, before)).toEqual({
      added: [],
      removed: [],
      changed: [],
      acceptanceChanged: false,
      deliverableChanged: false,
    });
  });

  it('counts the steps of the plan in force, superseded ones left out', () => {
    expect(
      goalStepProgress(
        goalRun({
          stepCounts: {
            pending: 1,
            ready: 0,
            running: 0,
            waiting: 0,
            succeeded: 2,
            failed: 0,
            superseded: 4,
            cancelled: 0,
            skipped: 1,
          },
        }),
      ),
    ).toEqual({ done: 3, total: 4 });
  });

  it('S11 GO10: the token row names the planner’s share only when it spent any', () => {
    const rows = (plannerTokens: number) =>
      goalBudgetRows(
        goalRun({
          usage: {
            tokens: 9000,
            tokensCounted: 9000,
            steps: 2,
            revisions: 0,
            plannerTokens,
            plannerRounds: 0,
          },
        }),
        zh,
      );
    expect(rows(0).find((row) => row.key === 'tokens')?.usedText).toBe('9,000');
    const row = rows(4000).find((item) => item.key === 'tokens');
    expect(row?.usedText).toBe('9,000（其中规划器 4,000）');
    // The share is part of the tokens, not added to them.
    expect(row?.used).toBe(9000);
    expect(
      goalBudgetRows(
        goalRun({
          usage: {
            tokens: 9000,
            tokensCounted: 9000,
            steps: 2,
            revisions: 0,
            plannerTokens: 4000,
            plannerRounds: 2,
          },
        }),
        en,
      ).find((item) => item.key === 'tokens')?.usedText,
    ).toBe('9,000 (planner 4,000)');
  });

  it('the token row is what the goal counted against its budget, the full amount and the weight in a note under it when they differ (legacy 967 stage 2)', () => {
    const row = (lang: typeof zh, plannerTokens: number) =>
      goalBudgetRows(
        goalRun({
          usage: {
            tokens: 90_000,
            tokensCounted: 12_000,
            steps: 2,
            revisions: 0,
            plannerTokens,
            plannerRounds: 0,
          },
        }),
        lang,
      ).find((item) => item.key === 'tokens');
    // #1785 UX P3: the amount beside the limit is the counted one alone, as on a Task.
    expect(row(zh, 0)).toMatchObject({
      used: 12_000,
      usedText: '12,000',
      note: '实际用量 90,000；缓存重读按 10% 计入预算',
    });
    // The planner's share is of the full amount, so it is named there.
    expect(row(zh, 4000)).toMatchObject({
      usedText: '12,000',
      note: '实际用量 90,000（其中规划器 4,000）；缓存重读按 10% 计入预算',
    });
    expect(row(en, 4000)).toMatchObject({
      usedText: '12,000',
      note: '90,000 used in full (planner 4,000); cache re-reads count 10% against the budget',
    });
    // Counted in full (no re-read, or a run before stage 2): no note, the planner beside the amount.
    const same = goalBudgetRows(
      goalRun({
        usage: {
          tokens: 50_000,
          tokensCounted: 50_000,
          steps: 2,
          revisions: 0,
          plannerTokens: 4000,
          plannerRounds: 1,
        },
      }),
      zh,
    ).find((item) => item.key === 'tokens');
    expect(same?.usedText).toBe('50,000（其中规划器 4,000）');
    expect(same?.note).toBeUndefined();
  });

  it('S11 GO10 (coordinator on #870): the planner rounds are a row of their own, against the revision limit', () => {
    const usage = {
      tokens: 0,
      tokensCounted: 0,
      steps: 0,
      revisions: 1,
      plannerTokens: 0,
      plannerRounds: 2,
    };
    expect(plannerRoundsRow(goalDetail({ planner: 'apply_minor', usage }), zh)).toMatchObject({
      key: 'plannerRounds',
      label: '规划器轮数',
      usedText: '2',
      maxText: '3',
    });
    // Not offered a planner and never ran one: no row.
    expect(plannerRoundsRow(goalDetail({ planner: null }), zh)).toBeNull();
    // Not a budget dimension: the rows a budget pause reads stay four.
    expect(goalBudgetRows(goalDetail({ planner: 'apply_minor', usage }), zh)).toHaveLength(4);
  });

  it('S11 GO10: a no-progress pause names the steps of the planner’s latest rounds', () => {
    const planningRound = (id: string, stepKey: string, taskId: string | null) => ({
      id,
      status: 'applied' as const,
      kind: 'autonomous' as const,
      basedOnRevision: 1,
      point: 'step_failure' as const,
      stepRunId: `sr-${stepKey}`,
      stepKey,
      stepAttempt: 1,
      failureCategory: 'transient' as const,
      acceptanceRound: null,
      taskId,
      revision: 2,
      revisionClass: 'minor' as const,
      classReasons: [],
      outcomeReason: null,
      detail: null,
      createdAt: '2026-10-20T00:05:00.000Z',
      settledAt: '2026-10-20T00:06:00.000Z',
    });
    const detail = goalDetail();
    const goal = {
      ...detail,
      status: 'paused' as const,
      pauseReason: 'no_progress' as const,
      planningRounds: [
        planningRound('r-0', 'old', 'task-0'),
        planningRound('r-1', 'fetch', 'task-1'),
        planningRound('r-x', 'never-ran', null),
        planningRound('r-2', 'renew', 'task-2'),
        planningRound('r-3', 'fetch', 'task-3'),
      ],
    };
    const budget = goalBudgetRows(goal, zh);
    expect(goalStateNote(goal, undefined, budget, zh)).toEqual({
      tone: 'warn',
      text: '目标规划器连续 3 轮换路（针对步骤「fetch」、「renew」），都没让任何一步成功，平台把目标暂停了，等你决定：可以重试步骤、修订计划或结束目标。',
    });
    expect(goalStateNote(goal, undefined, budget, en)?.text).toBe(
      'The goal planner tried 3 times in a row (for steps “fetch”, “renew”) and no step succeeded, so the platform paused the goal for you to decide: retry a step, revise the plan or end the goal.',
    );
    // Without its rounds read, the general sentence.
    const run = goalRun({ status: 'paused', pauseReason: 'no_progress' });
    expect(goalStateNote(run, undefined, goalBudgetRows(run, zh), zh)?.text).toBe(
      '连续几次推进都没有进展，平台把它暂停了，需要人决定下一步。',
    );
  });

  it('UX on #870: the planner rounds used up read mid-sentence atop the page in English', () => {
    const ranRound = (id: string, taskId: string | null) => ({
      id,
      status: taskId === null ? ('failed' as const) : ('no_revision' as const),
      kind: 'proposal' as const,
      basedOnRevision: 1,
      point: 'step_failure' as const,
      stepRunId: 'sr-fetch',
      stepKey: 'fetch',
      stepAttempt: 2,
      failureCategory: 'transient' as const,
      acceptanceRound: null,
      taskId,
      revision: null,
      revisionClass: null,
      classReasons: [],
      outcomeReason: taskId === null ? ('revision_budget_exhausted' as const) : null,
      detail: taskId === null ? '3 of 3 planner rounds already run' : null,
      createdAt: '2026-10-20T00:05:00.000Z',
      settledAt: '2026-10-20T00:06:00.000Z',
    });
    const goal = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      planner: 'propose',
      planningRounds: [
        ranRound('r-a', 'task-a'),
        ranRound('r-b', 'task-b'),
        ranRound('r-c', 'task-c'),
        ranRound('r-d', null),
      ],
      steps: [stepRun({ status: 'failed', attemptCount: 2, failureCategory: 'transient' })],
    });
    const budget = goalBudgetRows(goal, zh);
    expect(goalStateNote(goal, undefined, budget, zh)?.text).toBe(
      '需要人决定：规划器轮数已用完（3/3），平台不再为步骤「fetch」第 2 次尝试的失败运行规划器。可以重试步骤、自己修订计划或结束目标。',
    );
    expect(goalStateNote(goal, undefined, budget, en)?.text).toBe(
      'A person must decide: the planner rounds are used up (3/3), so no planner runs for the failure of step fetch’s attempt 2. Retry the step, revise the plan yourself or end the goal.',
    );
  });

  it('S11 GO10b: atop the page, the planner’s work on the goal’s verification round that did not pass, in English too', () => {
    const acceptanceRound = (
      id: string,
      status: 'running' | 'proposed' | 'no_revision' | 'failed',
      taskId: string | null,
    ) => ({
      id,
      status,
      kind: 'proposal' as const,
      basedOnRevision: 1,
      point: 'goal_acceptance' as const,
      stepRunId: null,
      stepKey: null,
      stepAttempt: null,
      failureCategory: null,
      acceptanceRound: 1,
      taskId,
      revision: status === 'proposed' ? 2 : null,
      revisionClass: null,
      classReasons: [],
      outcomeReason: taskId === null ? ('revision_budget_exhausted' as const) : null,
      detail: null,
      createdAt: '2026-10-20T00:05:00.000Z',
      settledAt: status === 'running' ? null : '2026-10-20T00:06:00.000Z',
    });
    const paused = (planningRounds: ReturnType<typeof acceptanceRound>[]) =>
      goalDetail({
        status: 'paused',
        pauseReason: 'needs_decision',
        planner: 'propose',
        planningRounds,
        steps: [stepRun({ status: 'succeeded', attemptCount: 1 })],
        acceptance: {
          rounds: [{ round: 1, planRevision: 1, openedAt: '2026-10-20T00:04:00.000Z', checks: [] }],
          steps: [],
          absenceBaselines: [],
          baselinesRequired: true,
          checkBaselines: [],
          overriddenChecks: [],
        } as unknown as GoalDetailWire['acceptance'],
      });
    const note = (goal: GoalDetailWire) =>
      goalStateNote(goal, undefined, goalBudgetRows(goal, en), en)?.text;
    expect(note(paused([acceptanceRound('r-a', 'running', 'task-a')]))).toBe(
      'A person must decide: the goal’s verification round 1 did not pass; the goal planner is looking at why, to propose a revision, which shows under Goal planner below.',
    );
    const proposed = paused([acceptanceRound('r-a', 'proposed', 'task-a')]);
    expect(
      note({
        ...proposed,
        revisions: [
          ...proposed.revisions,
          {
            ...proposed.revisions[0],
            id: 'rev-2',
            revision: 2,
            status: 'proposed',
            basedOnRevision: 1,
            proposer: 'planner',
          } as GoalDetailWire['revisions'][number],
        ],
      }),
    ).toBe(
      'A person must decide: the goal’s verification round 1 did not pass and the goal planner proposed v2 for it; accept or reject it under Goal planner below.',
    );
    const usedUp = paused([
      acceptanceRound('r-a', 'no_revision', 'task-a'),
      acceptanceRound('r-b', 'no_revision', 'task-b'),
      acceptanceRound('r-c', 'no_revision', 'task-c'),
      acceptanceRound('r-d', 'failed', null),
    ]);
    expect(note(usedUp)).toBe(
      'A person must decide: the planner rounds are used up (3/3), so no planner runs for the goal’s verification round 1, which did not pass. Resume to verify again, revise the plan yourself or end the goal.',
    );
    // UX P3-1 on #872: the planner looked and found no workable revision.
    const looked = paused([acceptanceRound('r-a', 'no_revision', 'task-a')]);
    expect(note(looked)).toBe(
      'A person must decide: the goal’s verification round 1 did not pass, and the goal planner found no workable revision. Resume to verify again, revise the plan yourself or end the goal; see Goal planner below.',
    );
    expect(goalStateNote(looked, undefined, goalBudgetRows(looked, zh), zh)?.text).toBe(
      '需要人决定：目标第 1 轮验收没通过，目标规划器看过后没有可行的修订。可以继续以再验收一次、自己修订计划或结束目标，见下面「目标规划器」。',
    );
  });

  it('a goal paused for a check says it can go on once every finding is recorded', () => {
    const goal = goalRun({ status: 'paused', pauseReason: 'awaiting_reconcile' });
    const budget = goalBudgetRows(goal, zh);
    expect(goalStateNote(goal, [], budget, zh)).toEqual({
      tone: 'info',
      text: '核对已记录，可以继续。',
    });
    expect(goalStateNote(goal, [unresolved()], budget, zh)?.tone).toBe('warn');
    // Not read yet: it does not claim the checks are recorded.
    expect(goalStateNote(goal, undefined, budget, zh)?.text).not.toBe('核对已记录，可以继续。');
  });

  it("an owner's pause reads as a hold the requester cannot lift", () => {
    const goal = goalRun({
      status: 'paused',
      pauseReason: 'requested',
      pausedBy: 'p-owner',
      pausedByAuthority: 'owner',
    });
    expect(goalStateNote(goal, undefined, goalBudgetRows(goal, zh), zh)?.text).toMatch(
      /已被工作区所有者锁定.*要等所有者解除锁定才能继续.*仍可以改计划、结束或取消/,
    );
  });

  it('a decision pause on a look before the work that did not see the thing says so (S11 「门确认不存在」 B-c)', () => {
    const goal = goalRun({ status: 'paused', pauseReason: 'needs_decision' });
    const budget = goalBudgetRows(goal, zh);
    const look = (status: 'seen_present' | 'never_seen_present' | 'unavailable') => ({
      stepKey: null,
      checkKey: 'gone',
      take: 1,
      look: 1,
      status,
      attempts: 1,
      lastError: null,
      observationId: null,
      createdAt: '2026-10-20T00:00:00.000Z',
      settledAt: '2026-10-20T00:01:00.000Z',
    });
    const acceptance = (status: 'seen_present' | 'never_seen_present' | 'unavailable') => ({
      rounds: [],
      steps: [],
      absenceBaselines: [look(status)],
      baselinesRequired: true,
      checkBaselines: [],
      overriddenChecks: [],
    });
    for (const status of ['never_seen_present', 'unavailable'] as const) {
      expect(
        goalStateNote({ ...goal, acceptance: acceptance(status) }, undefined, budget, zh)?.text,
      ).toMatch(/^需要人决定：平台事先看某条“不存在”检查要删的东西时，没看到它在/);
    }
    for (const read of [goal, { ...goal, acceptance: acceptance('seen_present') }]) {
      expect(goalStateNote(read, undefined, budget, zh)?.text).toMatch(/^需要人决定：验收没通过/);
    }
  });

  it('RS2: a decision pause on the goal’s own checks names them and what to do, and an absence check beside them too', () => {
    const goal = goalDetail({
      status: 'paused',
      pauseReason: 'needs_decision',
      steps: [stepRun({ status: 'pending', attemptCount: 0, attempts: [] })],
      acceptance: { ...goalDetail().acceptance, checkBaselines: [checkBaseline()] },
    });
    const note = goalStateNote(goal, undefined, goalBudgetRows(goal, zh), zh, {
      readerIsRequester: true,
    });
    expect(note?.tone).toBe('warn');
    expect(note?.text).toMatch(/^需要人决定：平台在开工前先看了验收检查，「certs」已经成立/);
    const gone = {
      ...goal,
      acceptance: {
        ...goal.acceptance,
        absenceBaselines: [
          {
            stepKey: null,
            checkKey: 'gone',
            take: 1,
            look: 1,
            status: 'never_seen_present' as const,
            attempts: 1,
            lastError: null,
            observationId: null,
            createdAt: '2026-10-20T00:00:00.000Z',
            settledAt: '2026-10-20T00:01:00.000Z',
          },
        ],
      },
    };
    expect(
      goalStateNote(gone, undefined, goalBudgetRows(gone, zh), zh, { readerIsRequester: true })
        ?.text,
    ).toMatch(/「certs」已经成立.*另外，某条“不存在”检查要删的东西也没看到它在/);
  });

  it('when the run’s first attempt started — of any step, superseded ones too — or null before any (#786 review #501)', () => {
    const [first] = stepRun().attempts;
    const attempt = (createdAt: string) => ({ ...(first as StepAttemptWire), createdAt });
    expect(goalFirstAttemptAt({ steps: [] })).toBeNull();
    expect(goalFirstAttemptAt({ steps: [stepRun({ attempts: [] })] })).toBeNull();
    expect(
      goalFirstAttemptAt({
        steps: [
          stepRun({ attempts: [attempt('2026-10-20T00:05:00.000Z')] }),
          stepRun({
            supersededInRevision: 2,
            attempts: [attempt('2026-10-20T00:09:00.000Z'), attempt('2026-10-20T00:02:00.000Z')],
          }),
        ],
      }),
    ).toBe('2026-10-20T00:02:00.000Z');
  });

  it('a decision pause on the goal’s own checks points at Acceptance, not at steps none of which is marked (#780 UX P3-5)', () => {
    const goal = goalRun({ status: 'paused', pauseReason: 'needs_decision' });
    const budget = goalBudgetRows(goal, zh);
    const round = (status: 'failed' | 'unavailable' | 'passed') => ({
      round: 1,
      planRevision: 1,
      openedAt: '2026-10-20T01:00:00.000Z',
      checks: [{ checkKey: 'keep', kind: 'observe_absent' as const, status }],
    });
    const acceptance = (status: 'failed' | 'unavailable' | 'passed') =>
      ({
        rounds: [round(status)],
        steps: [],
        absenceBaselines: [],
        baselinesRequired: true,
        checkBaselines: [],
        overriddenChecks: [],
      }) as unknown as GoalDetailWire['acceptance'];
    for (const status of ['failed', 'unavailable'] as const) {
      expect(
        goalStateNote({ ...goal, acceptance: acceptance(status), steps: [] }, undefined, budget, zh)
          ?.text,
      ).toBe('需要人决定：目标的验收检查没通过，或者做不了。见下面「验收」里标出的检查。');
    }
    // A failed step is what the person decides on: the steps are marked.
    const failedStep = { status: 'failed' } as unknown as GoalDetailWire['steps'][number];
    expect(
      goalStateNote(
        { ...goal, acceptance: acceptance('failed'), steps: [failedStep] },
        undefined,
        budget,
        zh,
      )?.text,
    ).toMatch(/^需要人决定：验收没通过/);
    // Neither a check nor a step to point at (legacy 579).
    expect(
      goalStateNote({ ...goal, acceptance: acceptance('passed'), steps: [] }, undefined, budget, zh)
        ?.text,
    ).toBe('需要人决定：现在没有失败的步骤要处理。可以继续、修订计划或结束目标。');
  });

  it('GO19b: what an action step would meet, as a sentence each for a proposal and for a plan in force', () => {
    const gates = new Map([['g', 'cert-gate']]);
    const operationName = 'restart';
    const hint = (code: PlanHint['code'], over: Partial<PlanHint> = {}): PlanHint => ({
      code,
      message: 'm',
      stepKey: 'act',
      operationName,
      gatekeeperIds: ['g'],
      ...over,
    });
    const say = (one: PlanHint, context: 'proposal' | 'revision' = 'proposal', t = zh) =>
      planHintText(one, t, gates, context);
    const does = `步骤「act」要在门「cert-gate」上执行 ${operationName}`;

    const asks = hint('step_action_needs_approval', {
      deciders: { owners: 1, operators: 2, requesterMayDecide: true },
    });
    expect(say(asks)).toBe(
      `${does}：按现在的规则，执行到这一步会停下来等审批，能批的人：所有者 1 人、持有授权的运维 2 人、请求人自己。`,
    );
    expect(say(asks, 'proposal', en)).toBe(
      'Step “act” runs restart on gate “cert-gate”: by the rules in force now, it stops there and waits for approval. Who may give it: 1 owner and 2 operators with a grant, or the requester themselves.',
    );
    expect(
      say(
        hint('step_action_needs_approval', {
          deciders: { owners: 0, operators: 0, requesterMayDecide: true },
        }),
      ),
    ).toMatch(/能批的人：请求人自己。$/);

    const nobody = hint('step_action_no_other_approver', {
      deciders: { owners: 0, operators: 0, requesterMayDecide: false },
    });
    expect(say(nobody)).toMatch(/现在没有人能批，请求人自己也不能：.*开通这个门的授权，再确认。$/);
    expect(say(nobody, 'revision')).toMatch(/开通这个门的授权。$/);

    expect(say(hint('step_action_unasked'))).toBe(
      `${does}：按现在的规则，执行到这一步会直接执行，不再问人。`,
    );
    expect(say(hint('step_action_unasked', { sourceKeys: ['scan'] }))).toBe(
      `${does}：按现在的规则，执行到这一步会直接执行，不再问人。它用的参数有的取自步骤「scan」的结果，现在还不知道是什么。`,
    );

    expect(say(hint('step_action_unasked', { unreadSourceKeys: ['scan', 'list'] }))).toBe(
      `${does}：按现在的规则，执行到这一步会直接执行，不再问人。取自步骤「scan」、「list」的参数，因为整个计划要取的值太多，这里没有读，不知道取不取得到。`,
    );

    const unseen = hint('approval_unseen_binding', {
      approvalKeys: ['go', 'again'],
      movableKeys: ['again'],
      sourceKeys: ['scan'],
    });
    expect(say(unseen)).toBe(
      '回答检查点「go」、「again」的人看不到步骤「act」要用的全部参数：有的取自步骤「scan」的结果，检查点没有等它，而这个动作执行时不再问人。可以驳回，让智能体把检查点「again」排在步骤「scan」之后。',
    );
    expect(say(unseen, 'revision')).toMatch(
      /可以在「修订计划…」里把检查点「again」排在步骤「scan」之后。$/,
    );
    // `scan` itself waits for the checkpoint: moved behind it, the plan would be a cycle.
    const between = hint('approval_unseen_binding', { approvalKeys: ['go'], sourceKeys: ['scan'] });
    expect(say(between)).toMatch(
      /可以驳回，让智能体在步骤「scan」和步骤「act」之间再加一个检查点。$/,
    );
    expect(say(between, 'revision', en)).toMatch(
      /Under “Revise plan…”, put another checkpoint between “scan” and “act”\.$/,
    );

    const idle = hint('approval_not_waited_for', { stepKey: 'go', unheldKeys: ['a', 'b'] });
    expect(say(idle)).toBe(
      '步骤「a」、「b」不等检查点「go」：不管检查点怎么回答，它们都会照常开始。要让检查点把关，可以驳回，让智能体把该等的步骤排在它之后。',
    );
    expect(say(idle, 'revision')).toMatch(/在「修订计划…」里把该等的步骤排在它之后。$/);

    // What stops the step: a proposal cannot be confirmed with it, a plan in force pauses there.
    for (const code of ['step_operation_changed', 'step_operation_unavailable'] as const) {
      expect(say(hint(code)), code).toMatch(/：现在确认会被拒绝。/);
      expect(say(hint(code)), code).toContain('驳回，让智能体');
      expect(say(hint(code), 'revision'), code).toMatch(
        /：这一步不会开始，目标会停在这里等人处理。.*「修订计划…」/,
      );
      expect(say(hint(code), 'revision', en), code).toContain('would pause there for a person');
    }

    // The platform acts by the requester's grants: an owner, who holds every gate, needs one too.
    const held = say(hint('step_gate_not_held'));
    expect(held).toMatch(
      /^步骤「act」要在门「cert-gate」上执行 restart，请求人现在没有这个门的权限/,
    );
    expect(held).toContain('工作区所有者也要有这个授权');
    expect(held).not.toContain('Worker');
  });

  it('GO19b: a step row marks an action nobody is asked about; one that waits for approval is told quietly', () => {
    const tones = (
      [
        'step_action_unasked',
        'step_action_no_other_approver',
        'approval_unseen_binding',
        'step_operation_changed',
        'step_gate_not_held',
        'step_action_needs_approval',
        'step_input_mismatch',
      ] as const
    ).map((code) => {
      const hint: PlanHint = { code, message: 'm', stepKey: 'act' };
      return [code, stepHintTone(hint), stepHintChipLabel(hint, zh)];
    });
    expect(tones).toEqual([
      ['step_action_unasked', 'warn', '直接执行，不再问人'],
      ['step_action_no_other_approver', 'warn', '没有人能批'],
      ['approval_unseen_binding', 'warn', '检查点看不到参数'],
      ['step_operation_changed', 'warn', '动作的定义换过'],
      ['step_gate_not_held', 'warn', '请求人无权限'],
      ['step_action_needs_approval', 'info', '会等审批'],
      ['step_input_mismatch', 'info', '输入与约定不符'],
    ]);
  });

  it('GO19b: sums a plan’s actions up, and says why a confirmation was refused over one', () => {
    const act = (key: string) => ({
      key,
      kind: 'operation' as const,
      operation: { gatekeeperId: GATE_ID, name: 'restart' },
    });
    const about = (code: PlanHint['code'], stepKey: string): PlanHint => ({
      code,
      message: 'm',
      stepKey,
    });
    const plan: GoalPlan = { steps: [act('a'), act('b'), act('c'), act('d')] };
    const hints = [
      about('step_action_unasked', 'a'),
      about('step_action_needs_approval', 'b'),
      about('step_action_no_other_approver', 'c'),
      about('step_operation_changed', 'd'),
      // About a step counted already.
      about('approval_unseen_binding', 'a'),
    ];
    expect(planActionsSentence(plan, hints, zh)?.text).toBe(
      '计划里有 4 个动作：1 个直接执行，不再问人；2 个执行前还要审批；1 个按现在的情况不会开始',
    );
    expect(planActionsSentence({ steps: [act('a')] }, hints.slice(0, 1), en)?.text).toBe(
      'The plan has 1 action: 1 runs without asking anyone',
    );
    expect(planActionsSentence(goalDetail().planRevision.plan, hints, zh)).toBeNull();

    expect(confirmRefusedText(hints, zh)).toBe(
      '步骤「d」要执行的动作换过定义，确认没有通过，这个提议不能再确认了。驳回它，或者在对话里让智能体重新提一个目标。',
    );
    expect(confirmRefusedText([about('step_operation_unavailable', 'd')], zh)).toMatch(
      /^步骤「d」要执行的动作现在用不了，确认没有通过。.*等它能用了再确认/,
    );
    expect(confirmRefusedText(hints.slice(0, 3), zh)).toBeNull();
  });

  it('GO19b: a run paused at an action step says what is wrong with its Operation, and that step alone reads as held back', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const base = goalDetail();
    const about = { message: 'm', stepKey: 'act', operationName: 'restart', gatekeeperIds: ['g'] };
    const paused = (hints: PlanHint[], status: StepRunWire['status'] = 'ready') => ({
      ...base,
      status: 'paused' as const,
      pauseReason: 'needs_decision' as const,
      planRevision: { ...base.planRevision, hints },
      steps: [
        stepRun({ stepKey: 'act', kind: 'operation', status, attemptCount: 0, attempts: [] }),
      ],
    });
    const note = (goal: GoalDetailWire, t = zh) => goalStateNote(goal, undefined, budget, t)?.text;
    const changed = paused([{ code: 'step_operation_changed', ...about }]);
    expect(note(changed)).toBe(
      '需要人决定：步骤「act」要执行的 restart，定义在计划定下之后换过，这一步没有开始。按「继续」还会停在这里；可以怎么做，见下面「步骤」里的说明。',
    );
    expect(stepHeldLabel(changed, 'act', zh)).toBe('没有开始（被拦下）');
    const gone = paused([{ code: 'step_operation_unavailable', ...about }]);
    expect(note(gone, en)).toBe(
      'A person must decide: restart, which step “act” runs, cannot be used now, so the step did not start. Resume once it can be used, or change the plan; see the note under Steps.',
    );
    // Whom its action asks is not why a goal paused, nor what holds the step back.
    const asks = paused([{ code: 'step_action_unasked', ...about }]);
    expect(note(asks)).toBe('需要人决定：现在没有失败的步骤要处理。可以继续、修订计划或结束目标。');
    expect(stepHeldLabel(asks, 'act', zh)).toBeNull();
  });

  it('OC-0: a run paused at a step with a check this version does not make says which, and what is left to do', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const base = goalDetail();
    const compare = {
      kind: 'observe_compare',
      key: 'as_reported',
      reading: { path: 'expiring' },
      observe: { gatekeeperId: GATE_ID, operation: 'cert.list', path: 'length(items)' },
      relation: 'equals',
    } as const;
    const [step] = base.planRevision.plan.steps;
    const paused = (run: Partial<StepRunWire>, acceptance: readonly object[] = [compare]) => ({
      ...base,
      status: 'paused' as const,
      pauseReason: 'needs_decision' as const,
      planRevision: {
        ...base.planRevision,
        plan: { steps: [{ ...step, key: 'fetch', acceptance }] } as GoalPlan,
      },
      steps: [stepRun({ attempts: [], stepKey: 'fetch', ...run })],
    });
    const note = (goal: GoalDetailWire, t = zh) => goalStateNote(goal, undefined, budget, t)?.text;
    for (const status of ['ready', 'waiting'] as const) {
      expect(note(paused({ status })), status).toBe(
        '需要人决定：步骤「fetch」的验收里有读数对照检查，这个版本的平台不做这种检查。平台升级到能做它的版本后按「继续」，或者取消目标。',
      );
    }
    expect(note(paused({ status: 'waiting' }), en)).toBe(
      'A person must decide: step “fetch” is checked by comparing readings, which this version of the platform does not do. Resume once the platform runs a version that does, or cancel the goal.',
    );
    // Not one whose Worker still runs, that is done, not reached or replaced — nor a check made here.
    for (const other of [
      { status: 'running' },
      { status: 'succeeded' },
      { status: 'pending' },
      { status: 'waiting', supersededInRevision: 2 },
    ] as const) {
      expect(note(paused(other)), JSON.stringify(other)).not.toContain('读数对照');
    }
    const made = { kind: 'observe_absent', key: 'gone', check: compare.observe };
    expect(note(paused({ status: 'waiting' }, [made]))).not.toContain('读数对照');

    // Failed itself: said before its requester tries it again, which would only stop there.
    expect(note(paused({ status: 'failed' }))).toBe(
      '需要人决定：步骤「fetch」失败了，它的验收里有读数对照检查，这个版本的平台不做这种检查，现在重试只会再停在这里。平台升级到能做它的版本后按「继续」重试，或者结束目标。',
    );
    expect(note(paused({ status: 'failed' }, [made]))).not.toContain('读数对照');
    // Beside one that can be tried again here, the steps marked below are what there is to decide.
    const one = paused({ status: 'failed' });
    const beside = { ...one, steps: [...one.steps, stepRun({ stepKey: 'go', status: 'failed' })] };
    expect(note(beside)).not.toContain('读数对照');
  });

  it('OC-0: a proposal this version cannot start says so first, not that it waits to be confirmed', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const base = goalDetail({ status: 'proposed', currentRevision: null });
    const note = (steps: readonly object[], readerIsRequester: boolean) =>
      goalStateNote(
        { ...base, planRevision: { ...base.planRevision, plan: { steps } as GoalPlan } },
        undefined,
        budget,
        zh,
        { readerIsRequester },
      )?.text;
    const worker = { key: 'fetch', worker: { definitionId: 'w', version: 1 } };
    const act = {
      key: 'act',
      kind: 'operation',
      operation: { gatekeeperId: GATE_ID, name: 'cert.replace' },
    };
    const compare = {
      kind: 'observe_compare',
      key: 'as_reported',
      reading: { path: 'expiring' },
      observe: { gatekeeperId: GATE_ID, operation: 'cert.list', path: 'length(items)' },
      relation: 'equals',
    };
    expect(note([worker], true)).toBe('等你确认计划、验收检查和预算；确认之后才开始。');
    expect(note([worker, act], true)).toBe('等你确认计划、验收检查和预算；确认之后才开始。');
    expect(note([{ ...worker, acceptance: [compare] }], false)).toBe(
      '计划里有这个版本的平台不做的读数对照检查：等平台升级后请求人才能确认，现在只能驳回。',
    );
  });

  it('GO19a-2: a run paused at a checkpoint says why — it did not pass, or nobody may decide it', () => {
    const budget = goalBudgetRows(goalRun(), zh);
    const base = goalDetail();
    const paused = (steps: Partial<StepRunWire>[], hints: PlanHint[] = []) => ({
      ...base,
      status: 'paused' as const,
      pauseReason: 'needs_decision' as const,
      planRevision: { ...base.planRevision, hints },
      steps: steps.map((step, index) => stepRun({ id: `sr-${index}`, attempts: [], ...step })),
    });
    const text = (goal: ReturnType<typeof paused>, readerIsRequester = true) =>
      goalStateNote(goal, undefined, budget, zh, { readerIsRequester })?.text;
    const refused = {
      stepKey: 'go',
      kind: 'approval',
      status: 'failed',
      failureCategory: 'not_approved',
    } as const;
    expect(text(paused([{ status: 'succeeded' }, refused]))).toBe(
      '需要人决定：检查点「go」没有通过，计划停在这里。你可以在下面的「步骤」里再问一次、修订计划，或者结束目标。',
    );
    expect(text(paused([refused]), false)).toBe(
      '需要人决定：检查点「go」没有通过，计划停在这里。请求人可以再问一次、修订计划，或者结束目标。',
    );
    // Something else failed too, or the checkpoint was replaced: not only about the checkpoint.
    expect(text(paused([refused, { stepKey: 'write', status: 'failed' }]))).toMatch(
      /^需要人决定：验收没通过/,
    );
    expect(text(paused([{ ...refused, supersededInRevision: 2 }]))).not.toContain('检查点');

    const next = { stepKey: 'go', kind: 'approval', status: 'ready', attemptCount: 0 } as const;
    const nobody = { code: 'step_approval_no_approver', stepKey: 'go' } as PlanHint;
    expect(text(paused([next], [nobody]))).toBe(
      '需要人决定：轮到检查点「go」，但现在没有人能决定它，原因见下面「步骤」里的说明。有人能决定之后按「继续」，也可以修订计划或结束目标。',
    );
    // One that is next with someone to decide it is not why the run paused.
    expect(text(paused([next]))).not.toContain('检查点');
  });

  it('legacy 579: after a revision replaced the failed step, the decision pause points at no marked step', () => {
    const goal = goalRun({
      status: 'paused',
      pauseReason: 'needs_decision',
      currentRevision: 2,
    });
    const budget = goalBudgetRows(goal, zh);
    const replaced = {
      stepKey: 'apply',
      status: 'failed',
      supersededInRevision: 2,
      attempts: [],
    } as unknown as GoalDetailWire['steps'][number];
    const fresh = {
      stepKey: 'apply2',
      kind: 'worker',
      status: 'ready',
      supersededInRevision: null,
      attempts: [],
    } as unknown as GoalDetailWire['steps'][number];
    const revised = { ...goal, steps: [replaced, fresh] };
    expect(goalStateNote(revised, undefined, budget, zh)?.text).toBe(
      '需要人决定：现在没有失败的步骤要处理，计划在用第 2 版。按「继续」照这一版往下做，也可以再修订计划或结束目标。',
    );
    expect(goalStateNote(revised, undefined, budget, en)?.text).toBe(
      'A person must decide: no step has failed now, and the plan in force is v2. Resume to go on with it, or revise the plan again or end the goal.',
    );
    // A failed step of the plan in force is still marked below: the general note stays.
    const stillFailed = {
      ...goal,
      steps: [replaced, { ...fresh, status: 'failed' } as GoalDetailWire['steps'][number]],
    };
    expect(goalStateNote(stillFailed, undefined, budget, zh)?.text).toMatch(
      /^需要人决定：验收没通过、动作被拒绝或过期/,
    );
  });

  it('a budget pause names the dimension used up', () => {
    const goal = goalRun({
      status: 'paused',
      pauseReason: 'budget_exhausted',
      usage: {
        tokens: 100000,
        tokensCounted: 100000,
        steps: 2,
        revisions: 0,
        plannerTokens: 0,
        plannerRounds: 0,
      },
    });
    // Half an hour after confirmation: the two hours of wall clock are not used up.
    const budget = goalBudgetRows(goal, zh, Date.parse('2026-10-20T00:31:00.000Z'));
    expect(budget.find((row) => row.key === 'wallClock')?.usedText).toBe('30 分钟');
    expect(exhaustedBudget(budget).map((row) => row.key)).toEqual(['tokens']);
    expect(goalStateNote(goal, undefined, budget, zh)?.text).toMatch(/^预算用完（Token）/);
  });

  it('legacy 589: a goal paused because the platform refused its step’s model calls says it is not a failure and how to go on', () => {
    const goal = goalRun({ status: 'paused', pauseReason: 'model_refused' });
    // Half an hour after confirmation: no budget of the goal's own is used up.
    const budget = goalBudgetRows(goal, zh, Date.parse('2026-10-20T00:31:00.000Z'));
    expect(exhaustedBudget(budget)).toEqual([]);
    const note = goalStateNote(goal, undefined, budget, zh);
    expect(note?.tone).toBe('warn');
    expect(note?.text).toMatch(/平台拒绝了这一步 Worker 的每一次模型调用，目标暂停了，这不是失败/);
    expect(note?.text).toMatch(
      /预算每天 UTC 0 点（本地 \d\d:\d\d）重置；费用预算可以由工作区所有者在「模型与配额」里调高/,
    );
    expect(note?.text).toMatch(/之后继续这个目标即可。$/);
    expect(goalPauseReasonLabel('model_refused', zh)).toBe('模型调用被平台拒绝');
  });

  it('a cancel that left work running says so; a clean cancel says nothing', () => {
    const cancelled = goalRun({ status: 'cancelled', endedAt: '2026-10-20T01:00:00.000Z' });
    expect(goalStateNote(cancelled, undefined, goalBudgetRows(cancelled, zh), zh)).toBeNull();
    const left = goalRun({ ...cancelled, cleanupPending: true });
    expect(goalStateNote(left, undefined, goalBudgetRows(left, zh), zh)?.text).toMatch(/有残留/);
  });

  it('a pending platform check of a paused goal waits for it to go on', () => {
    const action = unresolved({
      platformCheck: {
        status: 'pending',
        attempts: 1,
        lastError: null,
        observationId: null,
        nextAttemptAt: null,
      },
    });
    expect(unresolvedActionText(action, true, zh).check).toBe('核对已暂停，继续后再核对。');
    expect(unresolvedActionText(action, false, zh).check).toMatch(/^平台核对中/);
  });

  it('an action with no platform check says a person checks it, and how a removal could be checked by the platform', () => {
    const text = unresolvedActionText(unresolved(), false, zh);
    expect(text.needs).toMatch(/生效了吗/);
    expect(text.check).toMatch(
      /^这一步没有为它声明平台核对，只能由人核对。删除这类动作也能交给平台核对：在这一步加一条核对声明/,
    );
    // #799 review #501 P3-2: both halves — the step's own reconcile declaration and the check.
    expect(text.check).toMatch(/计划里还要有同一个调用的“不存在”验收检查/);
    expect(unresolvedActionText(unresolved({ needs: 'decision' }), false, zh).needs).toMatch(
      /重新执行，或者改计划/,
    );
  });

  it('a platform check that never saw the thing before the action says so (S11 「门确认不存在」 reconcile)', () => {
    const check = (lastError: string) =>
      unresolved({
        platformCheck: {
          status: 'unavailable',
          attempts: 0,
          lastError,
          observationId: null,
          nextAttemptAt: null,
        },
      });
    expect(unresolvedActionText(check('never_seen_present'), false, zh).check).toBe(
      '平台核对不了：动作之前平台没有看到过它在，就算门回答它不在，也证明不了是这个动作删掉的，所以平台没有去问门。要有人核对后记下结果。',
    );
    expect(unresolvedActionText(check('gate_unreachable'), false, zh).check).toMatch(
      /^平台核对不了（观察被拒绝或一直没有答复）/,
    );
    // #799 UX P2-2: the line under it names the code only where the sentence has not said it —
    // never_seen_present there is the runner not asking the gate, not an acceptance check's look.
    expect(unresolvedCheckErrorText(check('never_seen_present'), zh)).toBeNull();
    expect(unresolvedCheckErrorText(check('gate_unreachable'), zh)).toBe(
      checkErrorLabel('gate_unreachable', zh),
    );
    expect(unresolvedCheckErrorText(unresolved(), zh)).toBeNull();
  });

  it('reads a reconcile absence call as what it asks, a predicate as an observation (#799 UX P3-2)', () => {
    const gatekeeperId = '66000000-0000-4000-8000-0000000000d1';
    const absence = { gatekeeperId, operation: 'vm.get', params: { name: 'old' } };
    expect(reconcileCheckSentence(absence, 'vm-gate', zh)).toBe(
      '在门「vm-gate」上以参数 {"name":"old"} 调用 vm.get，看要查的东西还在不在',
    );
    expect(reconcileCheckSentence({ gatekeeperId, operation: 'vm.get' }, 'vm-gate', zh)).toBe(
      '在门「vm-gate」上调用 vm.get，看要查的东西还在不在',
    );
    expect(reconcileCheckSentence(absence, 'vm-gate', zh)).not.toMatch(/才算通过/);
    const predicate = { ...absence, expect: { path: 'state', op: 'eq' as const, value: 'gone' } };
    expect(reconcileCheckSentence(predicate, 'vm-gate', zh)).toBe(
      observationSentence(predicate, 'vm-gate', zh),
    );
  });

  it('names the absence check whose look a reconcile absence call goes by — the step’s, else the goal’s', () => {
    const gatekeeperId = '66000000-0000-4000-8000-0000000000d1';
    const call = { gatekeeperId, operation: 'vm.get', params: { name: 'old', zone: 'a' } };
    // The same call, its params in another order.
    const reordered = { params: { zone: 'a', name: 'old' }, operation: 'vm.get', gatekeeperId };
    const goalCheck = { kind: 'observe_absent' as const, key: 'gone', check: reordered };
    const stepCheck = { kind: 'observe_absent' as const, key: 'removed', check: call };
    expect(reconcileAbsenceCheckOf([goalCheck], [stepCheck], call)).toEqual({
      key: 'removed',
      ofGoal: false,
    });
    expect(reconcileAbsenceCheckOf([goalCheck], [], call)).toEqual({ key: 'gone', ofGoal: true });
    expect(
      reconcileAbsenceCheckOf([goalCheck], [], { ...call, params: { name: 'other' } }),
    ).toBeNull();
    expect(
      reconcileAbsenceCheckOf([goalCheck], [stepCheck], {
        ...call,
        expect: { path: 'state', op: 'eq', value: 'gone' },
      }),
    ).toBeNull();
  });

  it('names an observation’s params, a secret-named field masked', () => {
    const check = {
      gatekeeperId: '66000000-0000-4000-8000-0000000000d1',
      operation: 'cert.list',
      expect: { path: 'expiring', op: 'eq' as const, value: 0 },
    };
    expect(observationSentence(check, 'cert-gate', zh)).toBe(
      '在门「cert-gate」上观察 cert.list，期望 expiring 等于 0',
    );
    const withParams = observationSentence(
      { ...check, params: { host: 'web-1', token: 'not-a-real-value' } },
      'cert-gate',
      zh,
    );
    expect(withParams).toMatch(/以参数 .*"host":"web-1"/);
    expect(withParams).not.toMatch(/not-a-real-value/);
  });

  it('legacy 1182: the steps the review cannot see are one line, with what can be done about it where the goal stands', () => {
    const hint = (stepKey: string) => ({
      code: 'review_input_unseen' as const,
      stepKey,
      message: 'm',
    });
    const confirm = { code: 'review_and_confirm' as const, message: 'm' };
    const lines = (keys: string[], status: GoalRunStatus, t = zh) =>
      planHintLines([confirm, ...keys.map(hint)], t, new Map(), goalHintStage(status)).map(
        (line) => line.text,
      );
    const fact = '评审看不到步骤「collect」的产出，判断不了它评的步骤有没有漏掉或写错其中的内容。';
    expect(lines(['collect'], 'proposed')).toEqual([
      planHintText(confirm, zh),
      `${fact}要评这一点，可以驳回，让智能体把「collect」也选进评审。`,
    ]);
    expect(lines(['collect'], 'paused')[1]).toBe(
      `${fact}要评这一点，在「修订计划…」的「评审哪些步骤的产出」里勾上「collect」。`,
    );
    expect(lines(['collect'], 'running')[1]).toBe(
      `${fact}要评这一点，先暂停目标，再在「修订计划…」的「评审哪些步骤的产出」里勾上「collect」。`,
    );
    for (const ended of ['completed', 'cancelling', 'cancelled', 'failed'] as const) {
      expect(lines(['collect'], ended)[1]).toBe(fact);
    }
    expect(lines(['a', 'b', 'c'], 'proposed')).toEqual([
      planHintText(confirm, zh),
      '评审看不到步骤「a」、「b」、「c」的产出，判断不了它评的步骤有没有漏掉或写错其中的内容。要评这一点，可以驳回，让智能体把这几步也选进评审。',
    ]);
    expect(lines(['a', 'b'], 'cancelled', en)[1]).toBe(
      'The review cannot see what steps “a”, “b” produced, so it cannot tell whether the steps it scores left out or got wrong any of it.',
    );
    expect(isStepAuthorityHint(hint('collect'))).toBe(false);
    expect(isStepContractHint(hint('collect'))).toBe(false);
  });

  it('RS2: a plan that cannot act, with checks that expect a change, says when the goal would stop — and, on a proposal, what to ask for', () => {
    const hint = (...checkKeys: string[]) => ({
      code: 'acceptance_change_without_execution' as const,
      checkKeys,
      message: 'm',
    });
    expect(planHintText(hint('up'), zh)).toBe(
      '这个计划的步骤都不能动手，验收检查「up」却期望目标带来变化：平台会在开工前先看一次，已经成立的话，目标在第一步之前就停下。只是要确认现状的话，可以驳回，让智能体把它写成「要求保持」。',
    );
    // One that holds already is enough to stop the goal.
    expect(planHintText(hint('up', 'open'), zh)).toContain('先看一次，有一条已经成立的话，目标');
    expect(planHintText(hint('up', 'open'), en)).toMatch(
      /acceptance checks “up”, “open” expect the goal.* if any of them holds already\..*has them say “must stay so”\.$/,
    );
    // A plan in force may have steps behind it: nothing is said of the time before the work.
    expect(planHintText(hint('up'), zh, new Map(), 'revision')).toBe(
      '这个计划的步骤都不能动手，验收检查「up」却期望目标带来变化：平台会先看一次，已经成立的话，目标会停下来，等请求人决定。',
    );
    expect(planHintText(hint('up'), en, new Map(), 'revision')).toMatch(
      /the platform looks first: if it holds already, the goal stops for the requester to decide\.$/,
    );
    expect(isStepAuthorityHint(hint('up'))).toBe(false);
  });

  it('RS2: a plan that can act with no check the platform makes says nothing is looked at first; one that only looks does not', () => {
    for (const code of ['requester_confirm_only', 'review_only', 'review_and_confirm'] as const) {
      const only = planHintText({ code, message: 'm' }, zh);
      expect(planHintText({ code, message: 'm', planActs: false }, zh)).toBe(only);
      expect(planHintText({ code, message: 'm', planActs: true }, zh)).toBe(
        `${only}它会动手，平台不在开工前核对现状。`,
      );
      expect(planHintText({ code, message: 'm', planActs: true }, en)).toMatch(
        /\. Its steps can act, and the platform does not check how things are before the work\.$/,
      );
    }
  });

  it('S11 GO18 (UX acceptance of #1102): a plan reviewed and then confirmed says both decide; the review row does not repeat its label', () => {
    const both = planHintText({ code: 'review_and_confirm', message: 'm' }, zh);
    expect(both).toBe(
      '这个计划没有平台能做的验收检查：评审打分过线、再由请求人确认，目标才算达成。',
    );
    expect(both).not.toContain('只凭请求人确认');
    expect(planHintText({ code: 'review_and_confirm', message: 'm' }, en)).toMatch(
      /only when its reviews pass and the requester then confirms it\.$/,
    );
    const review: AcceptanceCheck = {
      kind: 'review',
      key: 'quality',
      subjects: ['draft', 'polish'],
      criteria: [
        { key: 'clear', description: 'Reads clearly', weight: 2 },
        { key: 'sourced', description: 'Cites its sources', weight: 1 },
        { key: 'short', description: 'Fits on a page', weight: 1 },
      ],
      passAt: 75,
    };
    const zhRow = planCheckSentence(review, new Map(), zh);
    expect(zhRow).toBe('给 draft、polish 的产出打分：3 条标准，得分达到 75% 才算通过');
    expect(`${checkKindLabel('review', zh)} ${zhRow}`).not.toMatch(/独立评审.*独立评审/);
    expect(planCheckSentence(review, new Map(), en)).toBe(
      'Scores what draft, polish produced: 3 criteria, passing at 75% of the points',
    );
  });

  it('an absence check reads as the gate answering “not there”, in both languages (S11 「门确认不存在」 B)', () => {
    const check = { gatekeeperId: '66000000-0000-4000-8000-0000000000d1', operation: 'svc.lookup' };
    expect(observationSentence(check, 'svc-gate', zh)).toBe(
      '在门「svc-gate」上调用 svc.lookup，门回答“要查的东西不存在”才算通过',
    );
    expect(observationSentence({ ...check, params: { name: 'old-web' } }, 'svc-gate', en)).toBe(
      'Call svc.lookup with {"name":"old-web"} on gate “svc-gate”; passes only when the gate answers that the thing looked up does not exist',
    );
    expect(
      planCheckSentence(
        { kind: 'observe_absent', key: 'gone', check },
        new Map([[check.gatekeeperId, 'svc-gate']]),
        zh,
      ),
    ).toMatch(/^在门「svc-gate」上调用 svc\.lookup，门回答/);
    expect(checkKindLabel('observe_absent', zh)).toBe('平台确认不存在');
    expect(checkKindLabel('observe_absent', en)).toBe('Platform confirms it is not there');
    expect(checkErrorLabel('presence_not_confirmed', zh)).toBe(
      '门回答了，但回答里看不出它在（空结果，或者不符合动作声明的结果映射）',
    );
    expect(checkErrorLabel('target_still_present', zh)).toBe(
      '它还在：门返回了它，而不是回答它不存在',
    );
    expect(checkErrorLabel('absence_not_declared', zh)).toMatch(/没有声明哪些回答表示不存在/);
    expect(checkErrorLabel('absence_not_reviewed', en)).toMatch(/^Nobody confirmed/);
  });

  it('OC-0: a reading-compare check reads as what is looked at and what it is held to, in both languages', () => {
    const observe = {
      gatekeeperId: '66000000-0000-4000-8000-0000000000d1',
      operation: 'svc.list',
      path: 'data[].name',
    };
    const compare = {
      kind: 'observe_compare',
      key: 'as_reported',
      reading: { path: 'services' },
      observe,
      relation: 'same_set',
    } as const;
    const gates = new Map([[observe.gatekeeperId, 'svc-gate']]);
    expect(planCheckSentence(compare, gates, zh)).toBe(
      '在门「svc-gate」上观察 svc.list，取 data[].name，要和这一步报告的 services 是同一组',
    );
    const secret = { ...observe, params: { host: 'web-1', token: 'plain' } };
    expect(planCheckSentence({ ...compare, observe: secret, relation: 'equals' }, gates, en)).toBe(
      'Observe svc.list with {"host":"web-1","token":"[redacted]"} on gate “svc-gate”: its data[].name must equal the services the step reports',
    );
    expect(checkKindLabel('observe_compare', zh)).toBe('读数对照');
    expect(checkKindLabel('observe_compare', en)).toBe('Reading comparison');
  });

  it('lists the plan’s absence checks, the goal’s before each step’s, and keys them by gate and Operation', () => {
    const gone = { gatekeeperId: '66000000-0000-4000-8000-0000000000d1', operation: 'svc.lookup' };
    const plan: GoalPlan = {
      steps: [
        {
          key: 'remove',
          worker: { definitionId: '66000000-0000-4000-8000-0000000000e1', version: 1 },
          input: {},
          dependsOn: [],
          acceptance: [
            { kind: 'observe_absent', key: 'step-gone', check: { ...gone, operation: 'svc.find' } },
            {
              kind: 'observe_predicate',
              key: 'seen',
              check: { ...gone, expect: { path: 'n', op: 'eq', value: 0 } },
            },
          ],
        },
      ],
      acceptance: [
        { kind: 'requester_confirm', key: 'ok', prompt: 'Looks right?' },
        { kind: 'observe_absent', key: 'gone', check: gone },
      ],
    };
    expect(planAbsenceChecks(plan)).toEqual([
      { key: 'gone', stepKey: null, check: gone },
      { key: 'step-gone', stepKey: 'remove', check: { ...gone, operation: 'svc.find' } },
    ]);
    expect(absenceOperationKey(gone)).toBe('66000000-0000-4000-8000-0000000000d1::svc.lookup');
    expect(planAbsenceChecks({ steps: [] })).toEqual([]);
  });

  it('a check’s last error reads in words where the code is known, as its code otherwise', () => {
    expect(checkErrorLabel('predicate_unsatisfied', zh)).toBe('结果不符合期望');
    expect(checkErrorLabel('fact_not_observed', zh)).toMatch(/^没看到能作证据的事实/);
    expect(checkErrorLabel('gate_timeout', zh)).toBe('上次没成功（代码 gate_timeout）');
    // #786 UX P3: inside a sentence that already says the try failed, only why.
    expect(checkErrorReason('gate_timeout', en)).toBe('code gate_timeout');
    expect(checkErrorReason('gate_unreachable', zh)).toBe('连不上门');
    // A gate's refusal, inside the sentence that says the look went nowhere (RS2).
    expect(checkErrorReason('invalid_params', zh)).toBe('门认为参数不对');
    expect(checkErrorReason('invalid_params', en)).toBe('the gate found the parameters invalid');
    expect(checkErrorLabel('gate_unreachable', zh)).toBe('连不上门');
  });
});

describe('outputProblemText (S11 GO5d-1)', () => {
  const SCHEMA: OutputSchema = {
    type: 'object',
    properties: {
      hosts: {
        type: 'array',
        items: { type: 'string', minLength: 2, maxLength: 3 },
        minItems: 1,
        maxItems: 1,
      },
      count: { type: 'integer', minimum: 0, maximum: 9 },
      mode: { enum: ['fast', 'safe'] },
      kind: { const: 'cert' },
      flag: { type: ['boolean', 'null'] },
    },
    required: ['hosts', 'count'],
    additionalProperties: false,
  };

  it('puts every message the kernel writes in Chinese, and leaves the English as sent', () => {
    const messages = [
      ...validateOutput(SCHEMA, {
        hosts: ['a', 'abcd', 7],
        mode: 'slow',
        kind: 'key',
        flag: 1,
        extra: true,
      }).problems,
      ...validateOutput(SCHEMA, { hosts: [], count: -1 }).problems,
      ...validateOutput(SCHEMA, { hosts: ['ab', 'cd'], count: 10 }).problems,
      ...validateOutput(
        { type: 'object', properties: { xs: { type: 'array', items: {} } } },
        {
          xs: Array.from({ length: 10_001 }, () => 0),
        },
      ).problems,
      ...outputContractProblems(SCHEMA, undefined).problems,
    ].map((problem) => problem.message);
    expect(new Set(messages).size).toBeGreaterThanOrEqual(13);
    for (const message of messages) {
      const text = outputProblemText(message, zh);
      expect(text, message).not.toBe(message);
      expect(text, message).toMatch(/^[\u4e00-\u9fff]/);
      expect(outputProblemText(message, en)).toBe(message);
    }
    expect(outputProblemText('expected boolean or null, got integer', zh)).toBe(
      '应为是/否或空值，实际是整数',
    );
    expect(outputProblemText('required, missing', zh)).toBe('必填，但没有');
    expect(outputProblemText('something new', zh)).toBe('something new');
  });
});

describe('goalMilestoneText (S11 GO5e-2)', () => {
  const en: Translate = (_zh, enText) => enText;
  const base: GoalMilestone = {
    change: null,
    status: 'running',
    pauseReason: null,
    heldByOwner: false,
    outcome: null,
    outcomeBasis: null,
    cleanupPending: false,
    revision: null,
  };

  it('every change has its own sentence in both languages', () => {
    for (const translate of [zh, en]) {
      const texts = GOAL_RUN_CHANGE_VALUES.map((change) =>
        goalMilestoneText({ ...base, change }, translate),
      );
      expect(new Set(texts).size).toBe(GOAL_RUN_CHANGE_VALUES.length);
      expect(texts).not.toContain(goalMilestoneText(base, translate));
    }
  });

  it('legacy 1065: the ask to confirm tells the requester where to give their word', () => {
    expect(
      goalMilestoneText({ ...base, change: 'ask_confirmation', status: 'verifying' }, zh),
    ).toBe('验收只等你确认：到目标页确认达成，或按未达成结束它');
    expect(
      goalMilestoneText({ ...base, change: 'ask_confirmation', status: 'verifying' }, en),
    ).toBe(
      'The checks wait for your word alone: confirm it achieved on the goal’s page, or end it as not achieved',
    );
  });

  it('a lifted hold says the goal is still paused, and why, when the pause it took over stays (#737 UX P3-1)', () => {
    expect(
      goalMilestoneText(
        { ...base, change: 'release_hold', status: 'paused', pauseReason: 'authority_lost' },
        zh,
      ),
    ).toBe('锁定已解除；目标仍暂停：请求人缺少授权');
    expect(goalMilestoneText({ ...base, change: 'release_hold', status: 'paused' }, zh)).toBe(
      '锁定已解除，你可以继续这个目标',
    );
  });

  it('a pause says why, a completion how it ended and on what, a revision its number', () => {
    expect(goalMilestoneText({ ...base, change: 'pause', pauseReason: 'needs_decision' }, zh)).toBe(
      '目标已暂停：需要人决定',
    );
    expect(
      goalMilestoneText(
        { ...base, change: 'complete', outcome: 'not_achieved', outcomeBasis: 'requester' },
        en,
      ),
    ).toBe('Goal ended as not achieved · On the requester’s word');
    expect(
      goalMilestoneText(
        { ...base, change: 'complete', outcome: 'not_achieved', outcomeBasis: 'requester' },
        zh,
      ),
    ).toBe('目标按未达成结束 · 依据请求人确认');
    expect(
      goalMilestoneText(
        { ...base, change: 'complete', outcome: 'achieved', outcomeBasis: 'verified_by_check' },
        zh,
      ),
    ).toBe('目标已达成 · 依据平台验收检查');
    expect(goalMilestoneText({ ...base, change: 'complete' }, zh)).toBe('目标已结束');
    // C-006 TR3b: a report names no verdict, in either language.
    expect(goalMilestoneText({ ...base, change: 'report', outcome: 'reported' }, zh)).toBe(
      '已汇报：所有步骤都已完成，没有验收，不判达成与否',
    );
    expect(goalMilestoneText({ ...base, change: 'report', outcome: 'reported' }, en)).toBe(
      'Reported: every step is done; nothing was checked, so it is neither achieved nor not achieved',
    );
    expect(goalMilestoneText({ ...base, change: 'revise', revision: 3 }, zh)).toContain('第 3 版');
    expect(goalMilestoneText({ ...base, change: 'finish_cancel', cleanupPending: true }, zh)).toBe(
      '目标已取消，还有遗留要清理',
    );
  });
});

describe('citedPrecedentOutcomeText (S11 GO17b)', () => {
  const en: Translate = (_zh, enText) => enText;
  it('says how each kind of precedent ended, by its polarity', () => {
    const cases = [
      [
        {
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
          polarity: 'positive',
          refutedAt: null,
        },
        '达成，平台检查通过',
        'achieved, the platform’s checks passed',
      ],
      // RS3: its requester said since that it was not achieved — not "over checks that failed".
      [
        {
          outcome: 'achieved',
          outcomeBasis: 'verified_by_check',
          polarity: 'negative',
          refutedAt: '2026-12-25T00:00:00.000Z',
        },
        '达成，事后被标为没达成',
        'achieved, later marked as not achieved',
      ],
      [
        { outcome: 'achieved', outcomeBasis: 'requester', polarity: 'negative', refutedAt: null },
        '达成，但覆盖了没通过的检查',
        'achieved over checks that did not pass',
      ],
      [
        {
          outcome: 'not_achieved',
          outcomeBasis: 'verified_by_check',
          polarity: 'negative',
          refutedAt: null,
        },
        '未达成',
        'not achieved',
      ],
      [
        { outcome: 'achieved', outcomeBasis: 'requester', polarity: 'unverified', refutedAt: null },
        '达成，只有请求人确认',
        'achieved on the requester’s word',
      ],
      [
        {
          outcome: 'achieved',
          outcomeBasis: 'reviewer_assessed',
          polarity: 'unverified',
          refutedAt: null,
        },
        '达成，依据独立评审',
        'achieved on a review',
      ],
    ] as const;
    for (const [precedent, zhText, enText] of cases) {
      expect(citedPrecedentOutcomeText(precedent, zh)).toBe(zhText);
      expect(citedPrecedentOutcomeText(precedent, en)).toBe(enText);
    }
  });
});
