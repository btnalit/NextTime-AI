import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import {
  CREATOR,
  OWNER,
  TRIGGER_ID,
  pendingChangeDetail,
  proposedTriggerDetail,
  trigger,
} from './trigger-fixtures.test-helpers.js';
import {
  cronInWords,
  formatInZone,
  instantToZonedWallTime,
  isScheduleProblem,
  mayDecideProposal,
  proposalChanges,
  proposalDecidedText,
  proposalRevision,
  revisionInForce,
  scheduleProblemText,
  scheduleText,
  triggerOperations,
  triggerPauseText,
  triggerProposalFromMessage,
  triggerRunNote,
  zonedWallTimeToInstant,
} from './triggers.js';
import type { ChatMessage } from './ws-client.js';

const zh: Translate = (text) => text;
const en: Translate = (_zh, text) => text;

describe('time zones', () => {
  it('reads a wall time in a zone as the instant it is, and back', () => {
    expect(zonedWallTimeToInstant('2026-12-05T09:00', 'Asia/Shanghai')).toBe(
      '2026-12-05T01:00:00.000Z',
    );
    expect(zonedWallTimeToInstant('2026-12-05T09:00', 'UTC')).toBe('2026-12-05T09:00:00.000Z');
    // Daylight saving: the same wall time is a different offset in July and in December.
    expect(zonedWallTimeToInstant('2026-07-01T09:00', 'America/Los_Angeles')).toBe(
      '2026-07-01T16:00:00.000Z',
    );
    expect(zonedWallTimeToInstant('2026-12-01T09:00', 'America/Los_Angeles')).toBe(
      '2026-12-01T17:00:00.000Z',
    );
    expect(instantToZonedWallTime('2026-12-05T01:00:00.000Z', 'Asia/Shanghai')).toBe(
      '2026-12-05T09:00',
    );
    expect(formatInZone('2026-12-05T01:00:00.000Z', 'Asia/Shanghai')).toBe(
      '2026-12-05 09:00 (Asia/Shanghai)',
    );
  });

  it('a skipped wall time lands an hour on; a repeated one takes the first', () => {
    // 2026-03-08 02:30 does not exist in Los Angeles (02:00 PST → 03:00 PDT).
    expect(zonedWallTimeToInstant('2026-03-08T02:30', 'America/Los_Angeles')).toBe(
      '2026-03-08T10:30:00.000Z',
    );
    // 2026-11-01 01:30 happens twice (PDT, then PST): the first.
    expect(zonedWallTimeToInstant('2026-11-01T01:30', 'America/Los_Angeles')).toBe(
      '2026-11-01T08:30:00.000Z',
    );
  });

  it('nothing for what cannot be read', () => {
    expect(zonedWallTimeToInstant('2026-12-05', 'UTC')).toBeNull();
    expect(zonedWallTimeToInstant('2026-12-05T09:00', 'Not/AZone')).toBeNull();
    expect(instantToZonedWallTime('', 'UTC')).toBe('');
    expect(formatInZone(null, 'UTC')).toBe('—');
  });
});

describe('schedule in words', () => {
  it('names the common cron shapes, and leaves the rest as written', () => {
    expect(cronInWords('0 * * * *', zh)).toBe('每小时第 0 分');
    expect(cronInWords('30 9 * * *', zh)).toBe('每天 09:30');
    expect(cronInWords('0 9 * * 1-5', zh)).toBe('每个工作日 09:00');
    expect(cronInWords('0 9 * * 1', zh)).toBe('每周一 09:00');
    expect(cronInWords('0 9 * * 0', en)).toBe('Every Sunday at 09:00');
    expect(cronInWords('0 9 1 * *', zh)).toBe('每月 1 日 09:00');
    expect(cronInWords('*/15 * * * *', zh)).toBeNull();
    expect(cronInWords('0 9 1 1 *', zh)).toBeNull();
    expect(cronInWords('0 9 * *', zh)).toBeNull();
  });

  it('a schedule says when, in which zone, and until when', () => {
    expect(
      scheduleText({ kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Asia/Shanghai' }, zh),
    ).toBe('每个工作日 09:00（Asia/Shanghai）');
    expect(
      scheduleText(
        {
          kind: 'cron',
          expression: '0 3 1 1 *',
          timezone: 'UTC',
          endsAt: '2027-02-01T00:00:00.000Z',
        },
        zh,
      ),
    ).toBe('按 cron「0 3 1 1 *」（UTC），到 2027-02-01 00:00 (UTC) 为止');
    expect(
      scheduleText({ kind: 'once', at: '2026-12-05T01:00:00.000Z', timezone: 'Asia/Shanghai' }, zh),
    ).toBe('一次：2026-12-05 09:00 (Asia/Shanghai)');
  });
});

describe('triggerOperations', () => {
  const creator = { principalId: CREATOR, isOwner: false };
  const owner = { principalId: OWNER, isOwner: true };

  it('its creator runs, pauses, changes and deletes an active one', () => {
    const ops = triggerOperations(trigger(), creator, zh);
    expect(ops.runNow).toEqual({ disabledReason: null });
    expect(ops.pause).toEqual({ holds: false });
    expect(ops.edit).toBe(true);
    expect(ops.delete).toBe(true);
    expect(ops.resume).toBeNull();
    expect(ops.hold).toBe(false);
    expect(ops.release).toBe(false);
  });

  it("an owner's pause of someone else's is a hold; they never run or change it", () => {
    const ops = triggerOperations(trigger(), owner, zh);
    expect(ops.pause).toEqual({ holds: true });
    expect(ops.runNow).toBeNull();
    expect(ops.edit).toBe(false);
    expect(ops.delete).toBe(true);
    // An owner's own Trigger: an ordinary pause.
    expect(triggerOperations(trigger({ createdBy: OWNER }), owner, zh).pause).toEqual({
      holds: false,
    });
  });

  it('an owner holds one its creator paused; the creator then cannot resume or run it', () => {
    const paused = trigger({
      status: 'paused',
      pauseReason: 'requested',
      pausedBy: CREATOR,
      pausedByAuthority: 'creator',
      nextRunAt: null,
    });
    expect(triggerOperations(paused, owner, zh).hold).toBe(true);
    expect(triggerOperations(paused, creator, zh).resume).toEqual({ disabledReason: null });

    const held = { ...paused, pausedBy: OWNER, pausedByAuthority: 'owner' as const };
    const byCreator = triggerOperations(held, creator, zh);
    expect(byCreator.resume?.disabledReason).toContain('锁定');
    expect(byCreator.runNow?.disabledReason).toContain('锁定');
    expect(byCreator.edit).toBe(true);
    const byOwner = triggerOperations(held, owner, zh);
    expect(byOwner.release).toBe(true);
    expect(byOwner.hold).toBe(false);
  });

  it('nothing on one that ended or was deleted, or while the reader is not known', () => {
    for (const status of ['ended', 'deleted', 'discarded', 'proposed'] as const) {
      const ops = triggerOperations(trigger({ status }), owner, zh);
      expect(Object.values(ops).filter((op) => op !== null && op !== false)).toEqual([]);
    }
    const unknown = triggerOperations(trigger(), { principalId: null, isOwner: false }, zh);
    expect(unknown.pause).toBeNull();
  });
});

describe('scheduleProblemText', () => {
  it('words each schedule problem the kernel words the same way each time', () => {
    const cases: readonly [string, string][] = [
      [
        'schedule.timezone: not an IANA time zone name (like Asia/Shanghai, America/Los_Angeles or UTC)',
        '时区要写 IANA 名称',
      ],
      ['schedule.at: this time has passed', '运行时间已经过去了'],
      ['schedule.endsAt: this time has passed', '结束时间已经过去了'],
      ['schedule: no time left to run', '已经没有可以运行的时间'],
      [
        'schedule.expression: this expression matches no date (like 30 February)',
        '匹配不到任何日期',
      ],
      ['schedule.expression: this expression matches no time before endsAt', '结束时间之前'],
      [
        'schedule.expression: two of its times are 5 minutes apart; the shortest interval allowed is 15 minutes',
        '有两次运行只隔 5 分钟；平台允许的最短间隔是 15 分钟',
      ],
      [
        'schedule.expression: a cron expression has five fields (minute hour day-of-month month day-of-week), this one has 4',
        '这个有 4 段',
      ],
      [
        'schedule.expression: day of week field "x" is not a value, range or step',
        '星期段的「x」不是数值、范围或步长',
      ],
      [
        'schedule.expression: minute field "*/0": the step must be a whole number from 1',
        '分钟段的「*/0」：步长要是 1 以上的整数',
      ],
      [
        'schedule.expression: hour field "25": 25 is not a hour (0–23)',
        '小时段的「25」：25 超出范围（0–23）',
      ],
      [
        'schedule.expression: day of month field "9-3": the range runs backwards',
        '日段的「9-3」：范围前大后小',
      ],
    ];
    for (const [problem, expected] of cases) {
      expect(scheduleProblemText(problem, zh)).toContain(expected);
      // In English the kernel's own words are kept.
      expect(scheduleProblemText(problem, en)).toBe(problem);
    }
    expect(scheduleProblemText('parameters.region: is required', zh)).toBe(
      'parameters.region: is required',
    );
  });

  it('tells a schedule problem from the others', () => {
    expect(isScheduleProblem('schedule.expression: x')).toBe(true);
    expect(isScheduleProblem('schedule: no time left to run')).toBe(true);
    expect(isScheduleProblem('action.parameters.region: x')).toBe(false);
    expect(isScheduleProblem('scheduler: x')).toBe(false);
  });
});

describe('triggerPauseText (#1718 UX P3-3)', () => {
  const names = (id: string) => (id === OWNER ? '王五' : id === CREATOR ? 'Alice' : null);
  const paused = (over: Partial<Parameters<typeof triggerPauseText>[0]>) =>
    ({
      status: 'paused',
      pauseReason: 'requested',
      pausedBy: CREATOR,
      pausedByAuthority: 'creator',
      ...over,
    }) as const;

  it('names who paused it: the reader as 你, someone else by name, an owner’s pause of someone else’s as a hold', () => {
    expect(triggerPauseText(paused({}), CREATOR, names, zh)).toBe('你暂停了它');
    expect(triggerPauseText(paused({}), OWNER, names, zh)).toBe('Alice 暂停了它');
    const held = paused({ pausedBy: OWNER, pausedByAuthority: 'owner' });
    expect(triggerPauseText(held, OWNER, names, zh)).toBe('你锁定了它');
    expect(triggerPauseText(held, CREATOR, names, zh)).toBe('工作区所有者 王五 锁定了它');
    const latin = (id: string) => (id === OWNER ? 'Wang Wu' : null);
    expect(triggerPauseText(held, CREATOR, latin, en)).toBe('Workspace owner Wang Wu holds it');
  });

  it('without the name it says what it can; a pause no person asked for keeps its reason; none is not paused', () => {
    const unknown = () => null;
    expect(triggerPauseText(paused({}), OWNER, unknown, zh)).toBe('有人手动暂停了它');
    expect(
      triggerPauseText(
        paused({ pausedBy: OWNER, pausedByAuthority: 'owner' }),
        CREATOR,
        unknown,
        zh,
      ),
    ).toBe('工作区所有者锁定了它');
    expect(
      triggerPauseText(
        paused({ pauseReason: 'consecutive_failures', pausedBy: null }),
        OWNER,
        names,
        zh,
      ),
    ).toBe('连续失败到了上限，平台暂停了它');
    expect(
      triggerPauseText(
        paused({ status: 'active', pauseReason: null, pausedBy: null }),
        OWNER,
        names,
        zh,
      ),
    ).toBeNull();
  });
});

describe('a sentence’s scheduled task whose pinned Worker is gone (TR3b)', () => {
  it('its pause and skipped runs name the Worker, not a Procedure version, and saving once is the way back', () => {
    const gone = {
      status: 'paused',
      pauseReason: 'procedure_unpublished',
      pausedBy: null,
      pausedByAuthority: null,
    } as const;
    expect(triggerPauseText({ ...gone, action: { kind: 'prompt' } }, OWNER, () => null, zh)).toBe(
      '它钉住的只读 Worker 已不可用，平台暂停了它。修改并保存一次就会换成现在可用的，之后再恢复',
    );
    expect(
      triggerPauseText({ ...gone, action: { kind: 'procedure' } }, OWNER, () => null, zh),
    ).not.toContain('Worker');
    const skipped = { skipReason: 'target_unpublished', failure: null } as const;
    expect(triggerRunNote(skipped, zh, 'prompt')).toBe('它钉住的只读 Worker 已不可用');
    expect(triggerRunNote(skipped, zh, 'procedure')).toBe('它用的流程版本已下架');
    expect(triggerRunNote(skipped, en, 'prompt')).toBe(
      'The read-only Worker it pinned is no longer available',
    );
  });
});

describe('an entry agent’s proposal (C-006 TR3c)', () => {
  const message = (content: Record<string, unknown> | undefined): ChatMessage => ({
    id: 'm1',
    role: 'system',
    text: 'The entry agent proposed a scheduled task.',
    createdAt: '2026-12-04T00:00:00.000Z',
    sequence: 1,
    kind: 'system.trigger_proposal',
    ...(content ? { content } : {}),
  });

  it('reads the Trigger and the revision a proposal message names, and nothing else', () => {
    expect(
      triggerProposalFromMessage(
        message({
          kind: 'system.trigger_proposal',
          triggerId: TRIGGER_ID,
          revision: 2,
          status: 'proposed',
        }),
      ),
    ).toEqual({ triggerId: TRIGGER_ID, revision: 2, status: 'proposed' });
    // A status this console does not know: the card reads the Trigger for it.
    expect(
      triggerProposalFromMessage(
        message({
          kind: 'system.trigger_proposal',
          triggerId: TRIGGER_ID,
          revision: 1,
          status: 'later',
        }),
      ),
    ).toEqual({ triggerId: TRIGGER_ID, revision: 1, status: null });
    expect(
      triggerProposalFromMessage(
        message({ kind: 'system.trigger_proposal', triggerId: TRIGGER_ID }),
      ),
    ).toBeUndefined();
    expect(
      triggerProposalFromMessage(
        message({ kind: 'system.goal_update', triggerId: TRIGGER_ID, revision: 1 }),
      ),
    ).toBeUndefined();
    expect(triggerProposalFromMessage(message(undefined))).toBeUndefined();
  });

  it('a change marks only the fields it changes, whatever order their keys came in', () => {
    const detail = pendingChangeDetail();
    const proposal = proposalRevision(detail, 2);
    expect(proposal).toBeDefined();
    if (!proposal) return;
    expect([...proposalChanges(proposal, revisionInForce(detail))].sort()).toEqual([
      'budget',
      'schedule',
    ]);
    // A new proposal: every field is what it proposes.
    const fresh = proposedTriggerDetail();
    const first = proposalRevision(fresh, 1);
    expect(revisionInForce(fresh)).toBeUndefined();
    expect(first && proposalChanges(first, undefined).size).toBe(6);
  });

  it('only the person it was made for decides it, and only while it waits', () => {
    const detail = proposedTriggerDetail();
    const proposal = proposalRevision(detail, 1);
    if (!proposal) throw new Error('fixture');
    expect(mayDecideProposal(detail, proposal, CREATOR)).toBe(true);
    // A workspace owner cannot decide it for them (I-T1).
    expect(mayDecideProposal(detail, proposal, OWNER)).toBe(false);
    expect(mayDecideProposal(detail, proposal, null)).toBe(false);
    // Decided, or no longer the one waiting.
    expect(mayDecideProposal(detail, { ...proposal, status: 'rejected' }, CREATOR)).toBe(false);
    expect(mayDecideProposal({ ...detail, pendingRevision: null }, proposal, CREATOR)).toBe(false);
  });

  it('says how a decided proposal ended', () => {
    const proposal = proposalRevision(proposedTriggerDetail(), 1);
    if (!proposal) throw new Error('fixture');
    expect(proposalDecidedText(proposal, zh)).toBeNull();
    const decidedAt = '2026-12-05T00:00:00.000Z';
    expect(proposalDecidedText({ ...proposal, status: 'confirmed', decidedAt }, en)).toMatch(
      /^Its person confirmed it/,
    );
    expect(proposalDecidedText({ ...proposal, status: 'rejected', decidedAt }, zh)).toMatch(
      /^创建人拒绝了/,
    );
    expect(proposalDecidedText({ ...proposal, status: 'expired', decidedAt: null }, zh)).toBe(
      '这份提议作废了：过了期限没有确认，或创建人先改了、删了这个定时任务',
    );
  });
});
