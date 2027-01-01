import {
  type ChatAgentKind,
  GOAL_OUTCOME_BASIS_VALUES,
  GOAL_OUTCOME_VALUES,
  GOAL_RUN_CHANGE_VALUES,
  GOAL_RUN_PAUSE_REASON_VALUES,
  GOAL_RUN_STATUS_VALUES,
  type GoalOutcome,
  type GoalOutcomeBasis,
  type GoalRunChange,
  type GoalRunPauseReason,
  type GoalRunStatus,
  LLM_REFUSAL_SCOPE_VALUES,
  type LlmRefusalScope,
  MODEL_CALL_FAILURE_VALUES,
  type ModelCallFailure,
  TURN_NOT_STARTED_REASON_VALUES,
  type TurnNotStartedReason,
} from '@nexttime/shared';
import { formatDateTime } from './format.js';
import type { Translate } from './i18n.js';
import { taskFailureReasonText } from './labels.js';
import { budgetRaiseText, localTimeOfUtcMidnight } from './model-refused.js';
import type { ChatMessage } from './ws-client.js';

/**
 * lib/system-status: formats the "compact status line" system-message kinds (docs/development-
 * tasks.md S2.10 deliverable 2: "system.action_update 和 system.task_update 作为紧凑状态行"; S11
 * GO5e-2 adds a goal's milestones, `system.goal_update`) — `system.action_pending` renders as a
 * full card instead (lib/action-card.ts), and so does a goal's proposal (`chat/GoalProposalCard`),
 * which is the `goal_update` line whose `change` is `propose`.
 *
 * Kept deliberately thin: unlike a pending card, a status line has no synthesis step (no title, no
 * Markdown block, no buttons) — it is `content.text` (the kernel's own one-line summary, packages/
 * shared/src/chat-message-content.ts) plus whatever structured fields are worth a small badge next
 * to it.
 */

export interface ActionUpdateStatusLine {
  readonly variant: 'action_update';
  readonly text: string;
  readonly actionRequestId: string;
  readonly status: string;
  readonly isHolder: boolean;
  /** S11 GO1: on a failed / compensated update, which kind of failure (shared
   *  `ActionRequestFailureKind`); `null` otherwise or on an older message. */
  readonly failureKind?: string | null;
}

export interface TaskUpdateStatusLine {
  readonly variant: 'task_update';
  readonly text: string;
  readonly taskId: string;
  readonly status: string;
  readonly failureReason: string | null | undefined;
  readonly summary: string | null | undefined;
  /** S11 GO5e-2: the goal step the Task ran for; absent for any other Task or an older message. */
  readonly goalStep?: { readonly goalRunId: string; readonly stepKey: string };
}

/** S11 GO5e-2: one change of a goal, in the chat it was proposed from. The kernel's `text` (English)
 *  is kept but not shown — `lib/goals`'s `goalMilestoneText` words the line in the reader's
 *  language from the fields below. */
export interface GoalUpdateStatusLine {
  readonly variant: 'goal_update';
  readonly text: string;
  readonly goalRunId: string;
  /** What happened; `null` on a message whose event predates it (read by `status` alone). */
  readonly change: GoalRunChange | null;
  /** The goal's status right after the change. */
  readonly status: GoalRunStatus;
  readonly pauseReason: GoalRunPauseReason | null;
  readonly heldByOwner: boolean;
  /** How it ended: a verdict, or `reported` (C-006 TR3b) — none was made. */
  readonly outcome: GoalOutcome | null;
  readonly outcomeBasis: GoalOutcomeBasis | null;
  readonly cleanupPending: boolean;
  readonly revision: number | null;
}

/** Legacy 589: the platform refused every model call of a Turn (a workspace's daily budget was
 *  spent), so the Turn ended with no reply. Worded in the reader's language from `scope` and
 *  `resetsAt` (`modelRefusedText`); the kernel's English `text` is kept for a kind this console
 *  cannot read. */
export interface ModelRefusedStatusLine {
  readonly variant: 'model_refused';
  readonly text: string;
  readonly turnId: string;
  /** Which budget; `null` for a value this console does not know. */
  readonly scope: LlmRefusalScope | null;
  /** When it resets (ISO 8601); `null` when missing. */
  readonly resetsAt: string | null;
}

/** The agent never got a message, so its Turn ended with no reply: the evaluation seal kept it from
 *  starting (legacy 515), or it could not be started, stayed busy, or the message waited too long
 *  (legacy 1180). Worded in the reader's language from `reason` (`turnNotStartedReading`); the
 *  kernel's English `text` is kept for a reason this console cannot read. */
export interface TurnNotStartedStatusLine {
  readonly variant: 'turn_not_started';
  readonly text: string;
  readonly turnId: string;
  /** Why; `null` for a value this console does not know. */
  readonly reason: TurnNotStartedReason | null;
}

/** Legacy 168: the agent's last model call for a message was refused while the platform
 *  reconnects it (a new container, or its binding not yet written), so the Turn ended without a
 *  complete answer. Worded in the reader's language by `SystemStatusLineView`; the kernel's English
 *  `text` is what a console without this kind shows. */
export interface AgentReconnectingStatusLine {
  readonly variant: 'agent_reconnecting';
  readonly text: string;
  readonly turnId: string;
}

/** Legacy 1066: the agent's last model call for a message ended in another error — refused,
 *  rate-limited, or failed before the model answered — so the Turn ended without a complete
 *  answer. Worded in the reader's language from `reason` (`modelCallFailedReading`); the kernel's
 *  English `text` is kept for a kind this console cannot read. */
export interface ModelCallFailedStatusLine {
  readonly variant: 'model_call_failed';
  readonly text: string;
  readonly turnId: string;
  /** Which kind; `null` for a value this console does not know. */
  readonly reason: ModelCallFailure | null;
}

export type SystemStatusLineData =
  | ActionUpdateStatusLine
  | TaskUpdateStatusLine
  | GoalUpdateStatusLine
  | ModelRefusedStatusLine
  | TurnNotStartedStatusLine
  | AgentReconnectingStatusLine
  | ModelCallFailedStatusLine;

function oneOf<T extends string>(values: readonly T[], value: unknown): T | null {
  return typeof value === 'string' && (values as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

/** Parses `message.content` into a status line, or `undefined` if `message` is not one of the two
 *  status-line kinds (including `system.action_pending`, handled by `lib/action-card.ts` instead). */
export function systemStatusLineFromMessage(
  message: ChatMessage,
): SystemStatusLineData | undefined {
  const content = message.content;
  if (!content) return undefined;

  if (content.kind === 'system.action_update') {
    const actionRequestId = content.actionRequestId;
    const status = content.status;
    const isHolder = content.isHolder;
    if (
      typeof actionRequestId !== 'string' ||
      typeof status !== 'string' ||
      typeof isHolder !== 'boolean'
    ) {
      return undefined;
    }
    return {
      variant: 'action_update',
      text: typeof content.text === 'string' ? content.text : message.text,
      actionRequestId,
      status,
      isHolder,
      failureKind: typeof content.failureKind === 'string' ? content.failureKind : null,
    };
  }

  if (content.kind === 'system.task_update') {
    const taskId = content.taskId;
    const status = content.status;
    if (typeof taskId !== 'string' || typeof status !== 'string') return undefined;
    return {
      variant: 'task_update',
      text: typeof content.text === 'string' ? content.text : message.text,
      taskId,
      status,
      failureReason: typeof content.failureReason === 'string' ? content.failureReason : null,
      summary: typeof content.summary === 'string' ? content.summary : null,
      ...(typeof content.goalRunId === 'string' && typeof content.stepKey === 'string'
        ? { goalStep: { goalRunId: content.goalRunId, stepKey: content.stepKey } }
        : {}),
    };
  }

  if (content.kind === 'system.goal_update') {
    const goalRunId = content.goalRunId;
    const status = oneOf(GOAL_RUN_STATUS_VALUES, content.status);
    if (typeof goalRunId !== 'string' || status === null) return undefined;
    return {
      variant: 'goal_update',
      text: typeof content.text === 'string' ? content.text : message.text,
      goalRunId,
      change: oneOf(GOAL_RUN_CHANGE_VALUES, content.change),
      status,
      pauseReason: oneOf(GOAL_RUN_PAUSE_REASON_VALUES, content.pauseReason),
      heldByOwner: content.heldByOwner === true,
      outcome: oneOf(GOAL_OUTCOME_VALUES, content.outcome),
      outcomeBasis: oneOf(GOAL_OUTCOME_BASIS_VALUES, content.outcomeBasis),
      cleanupPending: content.cleanupPending === true,
      revision: typeof content.revision === 'number' ? content.revision : null,
    };
  }

  if (content.kind === 'system.model_refused') {
    const turnId = content.turnId;
    if (typeof turnId !== 'string') return undefined;
    return {
      variant: 'model_refused',
      text: typeof content.text === 'string' ? content.text : message.text,
      turnId,
      scope: oneOf(LLM_REFUSAL_SCOPE_VALUES, content.scope),
      resetsAt: typeof content.resetsAt === 'string' ? content.resetsAt : null,
    };
  }

  if (content.kind === 'system.turn_not_started') {
    const turnId = content.turnId;
    if (typeof turnId !== 'string') return undefined;
    return {
      variant: 'turn_not_started',
      text: typeof content.text === 'string' ? content.text : message.text,
      turnId,
      reason: oneOf(TURN_NOT_STARTED_REASON_VALUES, content.reason),
    };
  }

  if (content.kind === 'system.agent_reconnecting') {
    const turnId = content.turnId;
    if (typeof turnId !== 'string') return undefined;
    return {
      variant: 'agent_reconnecting',
      text: typeof content.text === 'string' ? content.text : message.text,
      turnId,
    };
  }

  if (content.kind === 'system.model_call_failed') {
    const turnId = content.turnId;
    if (typeof turnId !== 'string') return undefined;
    return {
      variant: 'model_call_failed',
      text: typeof content.text === 'string' ? content.text : message.text,
      turnId,
      reason: oneOf(MODEL_CALL_FAILURE_VALUES, content.reason),
    };
  }

  return undefined;
}

/** Legacy 1066: how a Turn whose last model call ended in an error reads — a short label that is
 *  never cut, its tone, and what happened and what to do. A refusal does not pass if the same
 *  message is sent again: the request itself is not one the model takes (a conversation too long
 *  for it, which a new chat fixes), or it is an administrator's to fix (which models the agent may
 *  use, the workspace's budgets), so it reads red; a
 *  rate limit or a call that failed before the model answered is first of all to send again, so it
 *  reads amber, as a reconnecting agent does. A kind this console does not know shows the kernel's
 *  text. */
export function modelCallFailedReading(
  line: ModelCallFailedStatusLine,
  t: Translate,
): { readonly label: string; readonly tone: 'danger' | 'warn'; readonly text: string } {
  if (line.reason === 'refused') {
    return {
      label: t('模型调用被拒绝', 'Model call refused'),
      tone: 'danger',
      text: t(
        '这条消息没有处理完：智能体的模型调用被拒绝了，原样再发一次多半还会被拒绝。可能是模型不接受这次请求，比如对话太长了，可以开一个新对话再问；也可能是智能体不能用这个模型，或者模型预算用完了，这两种需要管理员检查。',
        'This message was not finished: the agent’s model call was refused, and sending the same message again will likely be refused too. The model may not accept this request (the conversation may be too long; a new chat can help), or the agent may not be allowed this model or its model budget may be used up, which an administrator can check.',
      ),
    };
  }
  if (line.reason === 'rate_limited') {
    return {
      label: t('模型服务在限流', 'Model service is rate-limiting'),
      tone: 'warn',
      text: t(
        '这条消息没有处理完：模型服务限制了调用的频率。请过一会儿再发一次。',
        'This message was not finished: the model service is limiting how often it can be called. Send it again in a little while.',
      ),
    };
  }
  const label = t('模型调用失败', 'Model call failed');
  if (line.reason === 'upstream_error') {
    return {
      label,
      tone: 'warn',
      text: t(
        '这条消息没有处理完：模型还没回答，调用就失败了。请再发一次；一直失败的话，需要管理员检查平台的模型服务。',
        'This message was not finished: the model call failed before the model answered. Send it again; if it keeps failing, an administrator can check the platform’s model service.',
      ),
    };
  }
  return { label, tone: 'warn', text: line.text };
}

/** Legacy 515: why a message got no reply because the evaluation seal kept the agent from
 *  starting, and what the reader can do — their own prompt addendum and the Skills they exclude are
 *  theirs to change in 「我的智能体」, the platform's appended instructions (in every agent's system
 *  prompt, `composeSystemPrompt`) a platform administrator's in 「平台设置」, anything else a
 *  workspace owner's or builder's; a pause is released by a workspace owner. An admin agent
 *  (`agentKind`, the chat's) reads only its built-in prompt and the platform's instructions — no
 *  addendum, no Skills (review #493 of #1498). A reason this console does not know shows the
 *  kernel's text. */
export function turnNotStartedText(
  line: TurnNotStartedStatusLine,
  t: Translate,
  agentKind: ChatAgentKind = 'entry',
): string {
  if (line.reason === 'evaluation_paused') {
    return t(
      '评测防泄漏暂停了代你行动的智能体，这条消息没有交给智能体，所以没有回复。工作区所有者在「治理 → 评测」查看后可以解除。',
      'The evaluation seal has paused the agents acting for you, so this message was not handed to an agent and there is no reply. A workspace owner can review and release the pause under Govern → Evaluation.',
    );
  }
  if (line.reason === 'evaluation_withheld' && agentKind === 'admin_agent') {
    return t(
      '管理员智能体要读的内容（它内置的系统提示词或平台的附加指令）里有评测用例集留作测试的部分，所以它没有启动，这条消息没有回复。在平台的附加指令里的话，你可以在「平台设置」里修改；其他的需要这个工作区的所有者或构建者修改。',
      'What the admin agent would read (its built-in system prompt or the platform’s appended instructions) holds text an evaluation suite keeps for testing, so it was not started and this message has no reply. If it is in the platform’s appended instructions, you can change them in Platform settings; otherwise an owner or builder of this workspace can change it.',
    );
  }
  if (line.reason === 'evaluation_withheld') {
    return t(
      '智能体要读的内容（它的系统提示词、平台的附加指令或挂载的 Skill）里有评测用例集留作测试的部分，所以它没有启动，这条消息没有回复。如果在你自己加的补充说明里，或是你可以排除的 Skill，到「我的智能体」里修改；在平台的附加指令里的话，平台管理员可以在「平台设置」里修改；其他的需要工作区所有者或构建者修改。',
      'What the agent would read (its system prompt, the platform’s appended instructions or a Skill it mounts) holds text an evaluation suite keeps for testing, so it was not started and this message has no reply. If it is in your own prompt addendum or a Skill you can exclude, change it in My Agent; if it is in the platform’s appended instructions, a platform administrator can change them in Platform settings; otherwise a workspace owner or builder can change it.',
    );
  }
  if (line.reason === 'not_allowed') {
    return t(
      '你现在不能使用这里的管理员智能体，这条消息没有交给它，所以没有回复。可能是它被关掉了，你不再是管理员，或者消息发出后它的会话被停止了。平台管理员可以查看，处理好后再发一次。',
      'You cannot use the admin agent here now, so this message was not handed to it and there is no reply. It may be switched off, you may no longer be an administrator, or its session was stopped after you sent this. A platform administrator can check; then send it again.',
    );
  }
  if (line.reason === 'access_revoked') {
    return t(
      '这条消息发出后，你的访问权限重置过（重置或修改了密码，或者账号、成员资格、工作区停用过），所以平台没有把它交给智能体，也就没有回复。还需要的话请再发一次。',
      'Your access was reset after you sent this message (a password reset or change, or an account, membership or workspace that was disabled for a while), so it was not handed to the agent and there is no reply. Send it again if you still need it.',
    );
  }
  if (line.reason === 'agent_unavailable') {
    return t(
      '平台没有连上运行智能体的服务，这条消息没有交给智能体，所以没有回复。过一会儿再发一次；一直这样的话，需要管理员检查这个服务。',
      'The platform is not connected to the service that runs agents, so this message was not handed to one and there is no reply. Send it again in a moment; if it keeps failing, an administrator can check that service.',
    );
  }
  if (line.reason === 'agent_busy') {
    return t(
      '智能体一直停在更早的一条消息上，没能接下这条，所以没有回复。再发一次；还是不行的话，需要管理员重启你的智能体。',
      'The agent stayed on an earlier message and never took this one, so there is no reply. Send it again; if it keeps failing, an administrator can restart your agent.',
    );
  }
  if (line.reason === 'waited_too_long') {
    return t(
      '这条消息排了一个多小时还没轮到：前面的对话一直没答完，或者智能体服务一直没恢复。隔了这么久，回答可能已经不是你要的，所以平台不再处理它。还需要的话请再发一次。',
      'This message waited over an hour: the chats before it were not finished, or the agent service did not come back. An answer that late may no longer be what you want, so the platform let it go. Send it again if you still need it.',
    );
  }
  if (line.reason === 'agent_start_failed') {
    return t(
      '智能体没能启动，或者没有及时接下这条消息，所以没有回复。再发一次；一直失败的话，需要管理员查看平台日志。',
      'The agent could not be started, or did not take this message in time, so there is no reply. Send it again; if it keeps failing, an administrator can check the platform’s logs.',
    );
  }
  return line.text;
}

/** How a Turn whose agent never got the message reads: a short label that is never cut, its tone,
 *  and `turnNotStartedText`. Red where someone has to change something first (the evaluation seal,
 *  an admin agent the sender may not use), amber where sending it again is the first thing to do
 *  (legacy 1180), as `modelCallFailedReading` has it. */
export function turnNotStartedReading(
  line: TurnNotStartedStatusLine,
  t: Translate,
  agentKind: ChatAgentKind = 'entry',
): { readonly label: string; readonly tone: 'danger' | 'warn'; readonly text: string } {
  const text = turnNotStartedText(line, t, agentKind);
  switch (line.reason) {
    case 'evaluation_paused':
    case 'evaluation_withheld':
      return { label: taskFailureReasonText(line.reason, t).short, tone: 'danger', text };
    case 'not_allowed':
      return {
        label: t('现在不能用这个智能体', 'Not allowed to use this agent'),
        tone: 'danger',
        text,
      };
    case 'access_revoked':
      return { label: t('访问权限重置过', 'Access was reset'), tone: 'warn', text };
    case 'agent_unavailable':
      return { label: t('智能体服务没有连上', 'Agent service not connected'), tone: 'warn', text };
    case 'agent_busy':
      return { label: t('智能体一直在忙', 'Agent stayed busy'), tone: 'warn', text };
    case 'waited_too_long':
      return { label: t('排队超过一小时', 'Waited over an hour'), tone: 'warn', text };
    case 'agent_start_failed':
      return { label: t('智能体没有启动', 'Agent not started'), tone: 'warn', text };
    case null:
      return { label: t('智能体没有启动', 'Agent not started'), tone: 'danger', text };
  }
}

/** Legacy 589: why a Turn has no reply, in the reader's language — which budget ran out, when it
 *  resets (the kernel's `resetsAt`, local time with its zone; else the daily budgets' 00:00 UTC on
 *  the reader's clock), and who can raise it where (`lib/model-refused.ts`). A budget this console
 *  does not know names no period: it may not be a daily one. */
export function modelRefusedText(
  line: ModelRefusedStatusLine,
  t: Translate,
  now: number = Date.now(),
): string {
  const [budgetZh, budgetEn] =
    line.scope === 'workspace_daily_cost'
      ? ['当天的模型费用预算', 'daily model cost budget']
      : line.scope === 'workspace_daily_tokens'
        ? ['当天的模型 token 预算', 'daily model token budget']
        : ['的模型预算', 'model budget'];
  const head = t(
    `工作区${budgetZh}用完了，平台拒绝了这条消息的模型调用，所以没有回复。`,
    `The workspace’s ${budgetEn} is spent, so the platform refused the model calls for this message and there is no reply. `,
  );
  if (line.resetsAt) {
    const resets = formatDateTime(line.resetsAt, now);
    return `${head}${t(`预算在 ${resets} 重置；`, `It resets at ${resets}. `)}${budgetRaiseText(line.scope, t)}`;
  }
  if (line.scope) {
    const local = localTimeOfUtcMidnight(now);
    return `${head}${t(`预算每天 UTC 0 点（本地 ${local}）重置；`, `It resets every day at 00:00 UTC (${local} local). `)}${budgetRaiseText(line.scope, t)}`;
  }
  return `${head}${t('等预算重置，或者管理员调高它之后再发。', 'Send it again once the budget resets or an administrator raises it.')}`;
}

/** A goal's status, and how it ended once it has, as its latest milestone in a chat says. */
export interface LatestGoalStatus {
  readonly status: GoalRunStatus;
  readonly outcome: GoalOutcome | null;
}

/** S11 GO5e-2: each goal's status as the latest of its milestones in `messages` says — what a
 *  proposal card in the same chat shows once the goal has moved on. */
export function latestGoalStatuses(
  messages: readonly ChatMessage[],
): ReadonlyMap<string, LatestGoalStatus> {
  const map = new Map<string, LatestGoalStatus>();
  for (const message of messages) {
    const line = systemStatusLineFromMessage(message);
    if (line?.variant === 'goal_update') {
      map.set(line.goalRunId, { status: line.status, outcome: line.outcome });
    }
  }
  return map;
}

/** S11 GO5e-2 (#737 UX P2-2): every goal this chat's messages are about — its proposals, its
 *  milestones and the Tasks its steps ran — each once, in the order the chat first names it. */
export function goalRunIdsIn(messages: readonly ChatMessage[]): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    const line = systemStatusLineFromMessage(message);
    if (line?.variant === 'goal_update') ids.add(line.goalRunId);
    else if (line?.variant === 'task_update' && line.goalStep) ids.add(line.goalStep.goalRunId);
  }
  return [...ids];
}
