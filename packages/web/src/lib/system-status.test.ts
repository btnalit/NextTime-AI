import { TURN_NOT_STARTED_REASON_VALUES, type TurnNotStartedReason } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { formatDateTime } from './format.js';
import type { Translate } from './i18n.js';
import { localTimeOfUtcMidnight } from './model-refused.js';
import {
  type ModelRefusedStatusLine,
  goalRunIdsIn,
  latestGoalStatuses,
  modelCallFailedReading,
  modelRefusedText,
  systemStatusLineFromMessage,
  turnNotStartedReading,
  turnNotStartedText,
} from './system-status.js';
import type { ChatMessage } from './ws-client.js';

function chatMessage(content: Record<string, unknown> | undefined, text = 'fallback'): ChatMessage {
  return {
    id: 'm1',
    role: 'system',
    text,
    createdAt: '2026-01-01T00:00:00.000Z',
    sequence: 1,
    kind: typeof content?.kind === 'string' ? content.kind : undefined,
    content,
  };
}

describe('systemStatusLineFromMessage', () => {
  it('parses system.action_update', () => {
    const line = systemStatusLineFromMessage(
      chatMessage({
        kind: 'system.action_update',
        text: 'ActionRequest approved',
        actionRequestId: 'ar-1',
        status: 'approved',
        actionKindTag: 'docker.container_restart',
        isHolder: true,
      }),
    );
    expect(line).toEqual({
      variant: 'action_update',
      text: 'ActionRequest approved',
      actionRequestId: 'ar-1',
      status: 'approved',
      isHolder: true,
      failureKind: null,
    });
  });

  it('parses a failed system.action_update with its failure kind (S11 GO1)', () => {
    const line = systemStatusLineFromMessage(
      chatMessage({
        kind: 'system.action_update',
        text: 'ActionRequest failed',
        actionRequestId: 'ar-1',
        status: 'failed',
        actionKindTag: 'docker.container_restart',
        isHolder: true,
        failureKind: 'outcome_unknown',
      }),
    );
    expect(line).toMatchObject({ status: 'failed', failureKind: 'outcome_unknown' });
  });

  it('parses system.task_update including failureReason/summary', () => {
    const line = systemStatusLineFromMessage(
      chatMessage({
        kind: 'system.task_update',
        text: 'Task failed',
        taskId: 'task-1',
        status: 'failed',
        failureReason: 'worker_failed',
        summary: null,
      }),
    );
    expect(line).toEqual({
      variant: 'task_update',
      text: 'Task failed',
      taskId: 'task-1',
      status: 'failed',
      failureReason: 'worker_failed',
      summary: null,
    });
  });

  it('falls back to message.text when content.text is missing', () => {
    const line = systemStatusLineFromMessage(
      chatMessage(
        { kind: 'system.task_update', taskId: 'task-1', status: 'completed' },
        'plain fallback text',
      ),
    );
    expect(line?.text).toBe('plain fallback text');
  });

  it('returns undefined for system.action_pending (handled by lib/action-card.ts instead)', () => {
    expect(
      systemStatusLineFromMessage(
        chatMessage({
          kind: 'system.action_pending',
          actionRequestId: 'ar-1',
          actionKindTag: 'docker.container_restart',
          isHolder: true,
        }),
      ),
    ).toBeUndefined();
  });

  it('returns undefined for a plain user/assistant message with no content', () => {
    expect(systemStatusLineFromMessage(chatMessage(undefined))).toBeUndefined();
  });

  it('returns undefined when a required field is missing', () => {
    expect(
      systemStatusLineFromMessage(chatMessage({ kind: 'system.task_update', taskId: 'task-1' })),
    ).toBeUndefined();
  });

  it('S11 GO5e-2: parses system.goal_update; a value it does not know reads as absent', () => {
    const line = systemStatusLineFromMessage(
      chatMessage({
        kind: 'system.goal_update',
        text: 'Goal g-1 paused: its budget ran out',
        goalRunId: 'g-1',
        change: 'pause',
        status: 'paused',
        pauseReason: 'budget_exhausted',
        heldByOwner: true,
      }),
    );
    expect(line).toEqual({
      variant: 'goal_update',
      text: 'Goal g-1 paused: its budget ran out',
      goalRunId: 'g-1',
      change: 'pause',
      status: 'paused',
      pauseReason: 'budget_exhausted',
      heldByOwner: true,
      outcome: null,
      outcomeBasis: null,
      cleanupPending: false,
      revision: null,
    });
    const newer = systemStatusLineFromMessage(
      chatMessage({
        kind: 'system.goal_update',
        goalRunId: 'g-1',
        change: 'rebalance',
        status: 'running',
        pauseReason: 'cosmic_rays',
      }),
    );
    expect(newer).toMatchObject({ change: null, status: 'running', pauseReason: null });
    // A status it does not know is not a goal line at all.
    expect(
      systemStatusLineFromMessage(
        chatMessage({ kind: 'system.goal_update', goalRunId: 'g-1', status: 'teleported' }),
      ),
    ).toBeUndefined();
  });

  it("S11 GO5e-2: a goal step's Task carries its goal and step; another Task carries neither", () => {
    expect(
      systemStatusLineFromMessage(
        chatMessage({
          kind: 'system.task_update',
          text: 'Goal step "report": task t-1 completed',
          taskId: 't-1',
          status: 'completed',
          goalRunId: 'g-1',
          stepKey: 'report',
        }),
      ),
    ).toMatchObject({ goalStep: { goalRunId: 'g-1', stepKey: 'report' } });
    expect(
      systemStatusLineFromMessage(
        chatMessage({ kind: 'system.task_update', taskId: 't-2', status: 'completed' }),
      ),
    ).not.toHaveProperty('goalStep');
  });
});

describe('system.model_refused (legacy 589)', () => {
  const RESETS_AT = '2026-11-02T00:00:00.000Z';

  it('parses the Turn, the budget and when it resets; a value it does not know reads as absent', () => {
    expect(
      systemStatusLineFromMessage(
        chatMessage({
          kind: 'system.model_refused',
          text: 'The platform refused the model calls for this message',
          turnId: 'turn-1',
          scope: 'workspace_daily_cost',
          resetsAt: RESETS_AT,
        }),
      ),
    ).toEqual({
      variant: 'model_refused',
      text: 'The platform refused the model calls for this message',
      turnId: 'turn-1',
      scope: 'workspace_daily_cost',
      resetsAt: RESETS_AT,
    });
    expect(
      systemStatusLineFromMessage(
        chatMessage({ kind: 'system.model_refused', turnId: 'turn-1', scope: 'monthly' }, 'kept'),
      ),
    ).toEqual({
      variant: 'model_refused',
      text: 'kept',
      turnId: 'turn-1',
      scope: null,
      resetsAt: null,
    });
  });

  it('returns undefined without the Turn it is about', () => {
    expect(
      systemStatusLineFromMessage(
        chatMessage({ kind: 'system.model_refused', scope: 'workspace_daily_tokens' }),
      ),
    ).toBeUndefined();
  });

  const zh: Translate = (text) => text;
  const en: Translate = (_zh, text) => text;
  const line = (overrides: Partial<ModelRefusedStatusLine>): ModelRefusedStatusLine => ({
    variant: 'model_refused',
    text: 'kernel text',
    turnId: 'turn-1',
    scope: 'workspace_daily_tokens',
    resetsAt: RESETS_AT,
    ...overrides,
  });

  it('says which budget ran out, when it resets and who can raise it where, in the reader’s language', () => {
    const resets = formatDateTime(RESETS_AT);
    expect(modelRefusedText(line({}), zh)).toBe(
      `工作区当天的模型 token 预算用完了，平台拒绝了这条消息的模型调用，所以没有回复。预算在 ${resets} 重置；平台管理员也可以调高它。`,
    );
    expect(modelRefusedText(line({ scope: 'workspace_daily_cost' }), zh)).toBe(
      `工作区当天的模型费用预算用完了，平台拒绝了这条消息的模型调用，所以没有回复。预算在 ${resets} 重置；工作区所有者也可以在「模型与配额」里调高「每工作区日成本」。`,
    );
    expect(modelRefusedText(line({ scope: 'workspace_daily_cost' }), en)).toBe(
      `The workspace’s daily model cost budget is spent, so the platform refused the model calls for this message and there is no reply. It resets at ${resets}. A workspace owner can also raise the daily cost budget under Models.`,
    );
    // Never the kernel's English text.
    expect(modelRefusedText(line({}), zh)).not.toContain('kernel text');
  });

  it('without a reset time a daily budget names 00:00 UTC on the reader’s clock', () => {
    const local = localTimeOfUtcMidnight();
    expect(modelRefusedText(line({ resetsAt: null }), zh)).toBe(
      `工作区当天的模型 token 预算用完了，平台拒绝了这条消息的模型调用，所以没有回复。预算每天 UTC 0 点（本地 ${local}）重置；平台管理员也可以调高它。`,
    );
    expect(modelRefusedText(line({ resetsAt: null }), en)).toContain(
      `It resets every day at 00:00 UTC (${local} local). A platform administrator can also raise it.`,
    );
  });

  it('a budget this console does not know names no period and no setting', () => {
    expect(modelRefusedText(line({ scope: null, resetsAt: null }), zh)).toBe(
      '工作区的模型预算用完了，平台拒绝了这条消息的模型调用，所以没有回复。等预算重置，或者管理员调高它之后再发。',
    );
    expect(modelRefusedText(line({ scope: null, resetsAt: null }), en)).toBe(
      'The workspace’s model budget is spent, so the platform refused the model calls for this message and there is no reply. Send it again once the budget resets or an administrator raises it.',
    );
    const resets = formatDateTime(RESETS_AT);
    expect(modelRefusedText(line({ scope: null }), zh)).toBe(
      `工作区的模型预算用完了，平台拒绝了这条消息的模型调用，所以没有回复。预算在 ${resets} 重置；管理员也可以调高它。`,
    );
  });
});

describe('system.agent_reconnecting (legacy 168)', () => {
  it('parses the Turn; without the Turn it is nothing', () => {
    expect(
      systemStatusLineFromMessage(
        chatMessage({
          kind: 'system.agent_reconnecting',
          text: 'The agent could not finish this message',
          turnId: 'turn-1',
        }),
      ),
    ).toEqual({
      variant: 'agent_reconnecting',
      text: 'The agent could not finish this message',
      turnId: 'turn-1',
    });
    expect(
      systemStatusLineFromMessage(
        chatMessage({ kind: 'system.agent_reconnecting', turnId: 'turn-1' }, 'kept'),
      ),
    ).toEqual({ variant: 'agent_reconnecting', text: 'kept', turnId: 'turn-1' });
    expect(
      systemStatusLineFromMessage(chatMessage({ kind: 'system.agent_reconnecting', text: 'x' })),
    ).toBeUndefined();
  });
});

describe('system.model_call_failed (legacy 1066)', () => {
  const zh: Translate = (text) => text;
  const en: Translate = (_zh, text) => text;
  const KERNEL_TEXT = 'The agent could not finish this message: its model call was refused.';

  it('parses the Turn and the kind; a kind this console does not know is kept as null; without the Turn it is nothing', () => {
    for (const reason of ['refused', 'rate_limited', 'upstream_error'] as const) {
      expect(
        systemStatusLineFromMessage(
          chatMessage({
            kind: 'system.model_call_failed',
            text: KERNEL_TEXT,
            turnId: 'turn-1',
            reason,
          }),
        ),
      ).toEqual({ variant: 'model_call_failed', text: KERNEL_TEXT, turnId: 'turn-1', reason });
    }
    expect(
      systemStatusLineFromMessage(
        chatMessage(
          { kind: 'system.model_call_failed', turnId: 'turn-1', reason: 'out_of_coffee' },
          'kept',
        ),
      ),
    ).toEqual({ variant: 'model_call_failed', text: 'kept', turnId: 'turn-1', reason: null });
    expect(
      systemStatusLineFromMessage(
        chatMessage({ kind: 'system.model_call_failed', text: 'x', reason: 'refused' }),
      ),
    ).toBeUndefined();
  });

  it('says what happened and what to do, in the reader’s language: a refusal is someone’s to fix, a limit or a failed call is to send again', () => {
    const line = (reason: 'refused' | 'rate_limited' | 'upstream_error' | null) => ({
      variant: 'model_call_failed' as const,
      text: KERNEL_TEXT,
      turnId: 'turn-1',
      reason,
    });
    expect(modelCallFailedReading(line('refused'), zh)).toEqual({
      label: '模型调用被拒绝',
      tone: 'danger',
      text: '这条消息没有处理完：智能体的模型调用被拒绝了，原样再发一次多半还会被拒绝。可能是模型不接受这次请求，比如对话太长了，可以开一个新对话再问；也可能是智能体不能用这个模型，或者模型预算用完了，这两种需要管理员检查。',
    });
    expect(modelCallFailedReading(line('refused'), en)).toEqual({
      label: 'Model call refused',
      tone: 'danger',
      text: 'This message was not finished: the agent’s model call was refused, and sending the same message again will likely be refused too. The model may not accept this request (the conversation may be too long; a new chat can help), or the agent may not be allowed this model or its model budget may be used up, which an administrator can check.',
    });
    expect(modelCallFailedReading(line('rate_limited'), zh)).toEqual({
      label: '模型服务在限流',
      tone: 'warn',
      text: '这条消息没有处理完：模型服务限制了调用的频率。请过一会儿再发一次。',
    });
    expect(modelCallFailedReading(line('rate_limited'), en)).toEqual({
      label: 'Model service is rate-limiting',
      tone: 'warn',
      text: 'This message was not finished: the model service is limiting how often it can be called. Send it again in a little while.',
    });
    expect(modelCallFailedReading(line('upstream_error'), zh)).toEqual({
      label: '模型调用失败',
      tone: 'warn',
      text: '这条消息没有处理完：模型还没回答，调用就失败了。请再发一次；一直失败的话，需要管理员检查平台的模型服务。',
    });
    expect(modelCallFailedReading(line('upstream_error'), en)).toEqual({
      label: 'Model call failed',
      tone: 'warn',
      text: 'This message was not finished: the model call failed before the model answered. Send it again; if it keeps failing, an administrator can check the platform’s model service.',
    });
    // A kind this console does not know: the kernel's own text, under the plainest label.
    expect(modelCallFailedReading(line(null), zh)).toEqual({
      label: '模型调用失败',
      tone: 'warn',
      text: KERNEL_TEXT,
    });
  });
});

describe('system.turn_not_started (legacy 515)', () => {
  it('parses the Turn and why; a reason it does not know reads as absent; without the Turn it is nothing', () => {
    expect(
      systemStatusLineFromMessage(
        chatMessage({
          kind: 'system.turn_not_started',
          text: 'The agent was not started for this message',
          turnId: 'turn-1',
          reason: 'evaluation_withheld',
        }),
      ),
    ).toEqual({
      variant: 'turn_not_started',
      text: 'The agent was not started for this message',
      turnId: 'turn-1',
      reason: 'evaluation_withheld',
    });
    expect(
      systemStatusLineFromMessage(
        chatMessage({ kind: 'system.turn_not_started', turnId: 'turn-1', reason: 'later' }, 'kept'),
      ),
    ).toEqual({ variant: 'turn_not_started', text: 'kept', turnId: 'turn-1', reason: null });
    expect(
      systemStatusLineFromMessage(
        chatMessage({ kind: 'system.turn_not_started', reason: 'evaluation_paused' }),
      ),
    ).toBeUndefined();
  });

  const zh: Translate = (text) => text;
  const en: Translate = (_zh, text) => text;
  const line = (reason: 'evaluation_withheld' | 'evaluation_paused' | null) =>
    ({ variant: 'turn_not_started', text: 'kernel text', turnId: 'turn-1', reason }) as const;

  it('says why there is no reply and who can change it, in the reader’s language — never what was withheld', () => {
    expect(turnNotStartedText(line('evaluation_withheld'), zh)).toBe(
      '智能体要读的内容（它的系统提示词、平台的附加指令或挂载的 Skill）里有评测用例集留作测试的部分，所以它没有启动，这条消息没有回复。如果在你自己加的补充说明里，或是你可以排除的 Skill，到「我的智能体」里修改；在平台的附加指令里的话，平台管理员可以在「平台设置」里修改；其他的需要工作区所有者或构建者修改。',
    );
    expect(turnNotStartedText(line('evaluation_withheld'), en)).toContain('change it in My Agent');
    expect(turnNotStartedText(line('evaluation_paused'), zh)).toBe(
      '评测防泄漏暂停了代你行动的智能体，这条消息没有交给智能体，所以没有回复。工作区所有者在「治理 → 评测」查看后可以解除。',
    );
    expect(turnNotStartedText(line('evaluation_paused'), en)).toContain('Govern → Evaluation');
    // A reason this console does not know: the kernel's own words.
    expect(turnNotStartedText(line(null), zh)).toBe('kernel text');
  });

  it('review #493 of #1498: an admin agent reads only its built-in prompt and the platform’s instructions — never sent to My Agent', () => {
    const withheld = line('evaluation_withheld');
    expect(turnNotStartedText(withheld, zh, 'admin_agent')).toBe(
      '管理员智能体要读的内容（它内置的系统提示词或平台的附加指令）里有评测用例集留作测试的部分，所以它没有启动，这条消息没有回复。在平台的附加指令里的话，你可以在「平台设置」里修改；其他的需要这个工作区的所有者或构建者修改。',
    );
    expect(turnNotStartedText(withheld, en, 'admin_agent')).toBe(
      'What the admin agent would read (its built-in system prompt or the platform’s appended instructions) holds text an evaluation suite keeps for testing, so it was not started and this message has no reply. If it is in the platform’s appended instructions, you can change them in Platform settings; otherwise an owner or builder of this workspace can change it.',
    );
    expect(turnNotStartedText(withheld, zh, 'admin_agent')).not.toContain('我的智能体');
    expect(turnNotStartedText(withheld, en, 'admin_agent')).not.toContain('My Agent');
    // The entry agent's line names all four places; a pause reads the same for both.
    expect(turnNotStartedText(withheld, en, 'entry')).toBe(
      'What the agent would read (its system prompt, the platform’s appended instructions or a Skill it mounts) holds text an evaluation suite keeps for testing, so it was not started and this message has no reply. If it is in your own prompt addendum or a Skill you can exclude, change it in My Agent; if it is in the platform’s appended instructions, a platform administrator can change them in Platform settings; otherwise a workspace owner or builder can change it.',
    );
    expect(turnNotStartedText(line('evaluation_paused'), zh, 'admin_agent')).toBe(
      turnNotStartedText(line('evaluation_paused'), zh),
    );
    expect(turnNotStartedText(line(null), zh, 'admin_agent')).toBe('kernel text');
  });
});

describe('system.turn_not_started: every reason the kernel gives reads in the reader’s language (legacy 1180)', () => {
  const zh: Translate = (text) => text;
  const en: Translate = (_zh, text) => text;
  const reading = (reason: TurnNotStartedReason, t: Translate) =>
    turnNotStartedReading(
      { variant: 'turn_not_started', text: 'kernel text', turnId: 'turn-1', reason },
      t,
    );

  it.each(TURN_NOT_STARTED_REASON_VALUES)('%s', (reason) => {
    const line = systemStatusLineFromMessage(
      chatMessage({ kind: 'system.turn_not_started', text: 'kernel text', turnId: 't', reason }),
    );
    expect(line).toMatchObject({ reason });
    const [inZh, inEn] = [reading(reason, zh), reading(reason, en)];
    expect(inZh.text).not.toContain('kernel text');
    expect(inZh.text).toMatch(/[\u4e00-\u9fff]/);
    expect(inEn.text).not.toMatch(/[\u4e00-\u9fff]/);
    expect(inEn.label).not.toMatch(/[\u4e00-\u9fff]/);
    expect(inEn.text).not.toContain('kernel text');
  });

  it('is red where someone has to change something first, amber where sending it again comes first', () => {
    const tones = Object.fromEntries(
      TURN_NOT_STARTED_REASON_VALUES.map((reason) => [reason, reading(reason, zh).tone]),
    );
    expect(tones).toEqual({
      evaluation_withheld: 'danger',
      evaluation_paused: 'danger',
      not_allowed: 'danger',
      access_revoked: 'warn',
      agent_unavailable: 'warn',
      agent_busy: 'warn',
      waited_too_long: 'warn',
      agent_start_failed: 'warn',
    });
  });
});

describe('latestGoalStatuses (S11 GO5e-2)', () => {
  it("keeps each goal's last milestone status, in message order", () => {
    const goal = (sequence: number, goalRunId: string, status: string): ChatMessage => ({
      ...chatMessage({ kind: 'system.goal_update', goalRunId, status }),
      sequence,
    });
    const map = latestGoalStatuses([
      goal(1, 'g-1', 'proposed'),
      goal(2, 'g-2', 'proposed'),
      goal(3, 'g-1', 'running'),
      chatMessage({ kind: 'system.task_update', taskId: 't-1', status: 'completed' }),
      goal(5, 'g-1', 'verifying'),
    ]);
    expect([...map]).toEqual([
      ['g-1', { status: 'verifying', outcome: null }],
      ['g-2', { status: 'proposed', outcome: null }],
    ]);
  });

  it('carries how a goal ended with its last status', () => {
    const map = latestGoalStatuses([
      chatMessage({
        kind: 'system.goal_update',
        goalRunId: 'g-1',
        status: 'completed',
        outcome: 'not_achieved',
      }),
    ]);
    expect(map.get('g-1')).toEqual({ status: 'completed', outcome: 'not_achieved' });
  });
});

describe('goalRunIdsIn (#737 UX P2-2)', () => {
  it('names each goal a proposal, milestone or goal step names, once, in first-named order', () => {
    expect(
      goalRunIdsIn([
        chatMessage({ kind: 'system.goal_update', goalRunId: 'g-2', status: 'proposed' }),
        chatMessage({
          kind: 'system.task_update',
          taskId: 't-1',
          status: 'completed',
          goalRunId: 'g-1',
          stepKey: 'scan',
        }),
        chatMessage({ kind: 'system.task_update', taskId: 't-2', status: 'completed' }),
        chatMessage({ kind: 'system.goal_update', goalRunId: 'g-2', status: 'running' }),
        chatMessage({ kind: 'system.action_update', actionRequestId: 'a-1', status: 'approved' }),
      ]),
    ).toEqual(['g-2', 'g-1']);
  });
});
