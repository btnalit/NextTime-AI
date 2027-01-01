// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteAccessProvider } from '../../hooks/useCanOpen.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { auditPayloadShown, formatDateTime } from '../../lib/format.js';
import { LangProvider } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { CredentialReview } from '../kit/credential-review.js';
import { AuditPayloadNotes } from './AuditPayloadNotes.js';

afterEach(cleanup);

describe('AuditPayloadNotes (legacy 159, 178)', () => {
  it('says a person confirmed the suspected credentials', () => {
    render(
      <AuditPayloadNotes
        payload={{ credentialReview: { suspectedSecretValues: 2, confirmed: true } }}
      />,
    );
    const note = screen.getByTestId('audit-credential-review');
    expect(note.textContent).toContain('含 2 处疑似凭据');
    expect(note.textContent).toContain('已确认');
    expect(note.dataset.confirmed).toBe('true');
  });

  it('says a call that asks nobody (an observation, invoke_worker) only recorded them — never 「已确认」', () => {
    render(
      <AuditPayloadNotes
        payload={{ credentialReview: { suspectedSecretValues: 1, suspectedSecretPaths: ['q'] } }}
      />,
    );
    const note = screen.getByTestId('audit-credential-review');
    expect(note.textContent).toContain('已记录');
    expect(note.textContent).not.toContain('已确认');
  });

  it('legacy 168 ③: says how many Handles an upgrade revoked', () => {
    render(
      <AuditPayloadNotes
        payload={{
          by: 'migration governance/0018_container_held_handles_revoked',
          revokedHandleCount: 4,
        }}
      />,
    );
    expect(screen.getByTestId('audit-revoked-handles').textContent).toContain(
      '吊销了 4 个会话凭证',
    );
  });

  it('legacy 719: names the merged accounts by login, the workspace, and the memberships let go', () => {
    const target = 'alice';
    render(
      <AuditPayloadNotes
        payload={{
          sourceLogin: 'alice.pending',
          targetLogin: 'alice',
          workspaceName: 'Acme',
          params: { sourceUserId: 'u-1', targetUserId: 'u-2' },
        }}
      />,
    );
    expect(screen.getByTestId('audit-merge').textContent).toBe(
      `账户 alice.pending → ${target} · 工作区 Acme`,
    );
    cleanup();
    render(
      <AuditPayloadNotes
        payload={{
          sourceLogin: 'alice.pending',
          targetLogin: 'alice',
          detachedPrincipals: [
            { workspaceId: 'w-1', principalId: 'p-1', userId: 'u-1' },
            { workspaceId: 'w-2', principalId: 'p-2', userId: 'u-2' },
          ],
        }}
      />,
    );
    const note = screen.getByTestId('audit-merge').textContent ?? '';
    expect(note).toContain(`账户 alice.pending → ${target}`);
    expect(note).not.toContain('工作区 ');
    expect(note).toContain('2 条已移出的成员资格');
    cleanup();
    // A row without both logins (an older merge) says nothing of it.
    render(<AuditPayloadNotes payload={{ sourceLogin: 'alice.pending' }} />);
    expect(screen.queryByTestId('audit-merge')).toBeNull();
  });

  it('legacy 725 (UX on #1189): a merge row names whose and where each membership let go was', () => {
    const target = 'alice';
    render(
      <AuditPayloadNotes
        action="merge_user"
        payload={{
          sourceLogin: 'alice.pending',
          targetLogin: 'alice',
          detachedPrincipals: [
            {
              workspaceId: 'w-1',
              principalId: 'p-1',
              userId: 'u-1',
              login: 'alice.pending',
              workspaceName: 'Acme',
            },
            {
              workspaceId: 'w-2',
              principalId: 'p-2',
              userId: 'u-2',
              login: 'alice',
              workspaceName: 'Beta',
            },
          ],
        }}
      />,
    );
    expect(screen.getByTestId('audit-merge').textContent).toBe(
      `账户 alice.pending → ${target}；2 条已移出的成员资格因为另一个账户在同一工作区也有成员资格，不再属于任何账户：alice.pending 在 Acme 的那条、alice 在 Beta 的那条。`,
    );
    // A merge row is not a re-add.
    expect(screen.queryByTestId('audit-readded')).toBeNull();
  });

  it('legacy 725: a row that added a removed member back says the removed membership and its drafts and goals stay behind', () => {
    const where = 'Acme';
    render(
      <AuditPayloadNotes
        action="add_membership"
        payload={{
          params: { userId: 'u-1', workspaceId: 'w-1', role: 'member' },
          detachedPrincipals: [
            {
              workspaceId: 'w-1',
              principalId: 'p-1',
              userId: 'u-1',
              login: 'bob',
              workspaceName: where,
            },
          ],
        }}
      />,
    );
    expect(screen.getByTestId('audit-readded').textContent).toBe(
      `bob 之前在 ${where} 被移出的那条成员资格不再属于任何账户（那条的行和审计历史都留着）；现在在那里的是另一条成员资格，移出前那条的草稿和目标不会跟过来。`,
    );
    cleanup();
    // The workspace's own audit: add_member names the person, the workspace is the one shown.
    render(
      <AuditPayloadNotes
        action="add_member"
        payload={{
          detachedPrincipals: [
            { workspaceId: 'w-1', principalId: 'p-1', userId: 'u-1', login: 'bob' },
          ],
        }}
      />,
    );
    expect(screen.getByTestId('audit-readded').textContent).toContain(
      `${'bob'} 之前在这个工作区被移出的那条成员资格`,
    );
    cleanup();
    // Binding an API key: the caller's own removed membership there.
    render(
      <AuditPayloadNotes
        action="principal.user_rebound"
        payload={{
          from: null,
          to: 'u-1',
          detachedPrincipals: [{ workspaceId: 'w-1', principalId: 'p-1', userId: 'u-1' }],
        }}
      />,
    );
    expect(screen.getByTestId('audit-readded').textContent).toContain(
      `这个账户之前在${'这个工作区'}被移出的那条成员资格`,
    );
    cleanup();
    // `platform.user_purged` lists detachedPrincipals too, for another reason: no re-add note.
    render(
      <AuditPayloadNotes
        action="platform.user_purged"
        payload={{
          login: 'bob',
          detachedPrincipals: [{ workspaceId: 'w-1', principalId: 'p-1' }],
        }}
      />,
    );
    expect(screen.queryByTestId('audit-payload-notes')).toBeNull();
    cleanup();
    // Without the action, nothing is assumed.
    render(
      <AuditPayloadNotes
        payload={{
          detachedPrincipals: [{ workspaceId: 'w-1', principalId: 'p-1', userId: 'u-1' }],
        }}
      />,
    );
    expect(screen.queryByTestId('audit-payload-notes')).toBeNull();
  });

  it('S10 E3-1c: says where the evaluation seal stopped content, what that left, and that the record holds none of it', () => {
    const cases: [Record<string, unknown>, string][] = [
      [
        { where: 'capability_result', rolledBack: true, outcome: 'withheld' },
        '调用写进平台的内容已撤回',
      ],
      [{ where: 'capability_result', rolledBack: false, outcome: 'withheld' }, '调用本身已经生效'],
      [{ where: 'capability_error', outcome: 'withheld' }, '错误信息里有评测用例集保留的内容'],
      [{ where: 'worker_start', outcome: 'withheld' }, '没有启动，任务失败了'],
      [{ where: 'entry_turn', outcome: 'withheld' }, '没有发给智能体，也没有保存'],
      [{ where: 'entry_start', outcome: 'withheld' }, '这一轮没有开始'],
    ];
    for (const [payload, says] of cases) {
      render(<AuditPayloadNotes payload={{ onBehalfOf: 'p', ...payload }} />);
      const note = screen.getByTestId('audit-evaluation-withheld').textContent;
      expect(note).toContain(says);
      expect(note).toContain('不写拦下的是哪段内容');
      cleanup();
    }
    // Another row's `outcome` is not this note.
    render(<AuditPayloadNotes payload={{ where: 'somewhere', outcome: 'withheld' }} />);
    expect(screen.queryByTestId('audit-payload-notes')).toBeNull();
  });

  it('S10 E3-1b: names what an evaluation case write keeps out of the record, and where to read it', () => {
    render(
      <AuditPayloadNotes
        payload={{
          params: { suiteId: 's', input: '[withheld]', assertions: '[withheld]' },
          withheldParams: ['input', 'assertions'],
        }}
      />,
    );
    const note = screen.getByTestId('audit-withheld-params').textContent;
    expect(note).toContain('评测用例的输入、断言不写进审计记录');
    expect(note).toContain('评测');
    // Not a credential note: nothing was masked.
    expect(screen.queryByTestId('audit-redacted-values')).toBeNull();
  });

  it('says how many values were hidden from the parameters', () => {
    render(<AuditPayloadNotes payload={{ redactedValues: 3 }} />);
    const note = screen.getByTestId('audit-redacted-values').textContent;
    expect(note).toContain('隐藏了参数中的 3 处疑似凭据');
    // Only the audit copy is redacted — the call ran with the values as sent.
    expect(note).toContain('调用本身按原样执行');
  });

  it('legacy 420: says what a [redacted] outside the counted params stands for', () => {
    render(
      <AuditPayloadNotes
        payload={{
          redactedValues: 1,
          params: { apiKey: '[redacted]' },
          after: 'call it with Authorization: [redacted]',
        }}
      />,
    );
    expect(screen.getByTestId('audit-payload-redacted').textContent).toContain(
      '[redacted] 处的内容看起来像密码',
    );
  });

  it('legacy 420: leaves a [redacted] the params count already explains to that line', () => {
    render(<AuditPayloadNotes payload={{ redactedValues: 1, params: { apiKey: '[redacted]' } }} />);
    expect(screen.getByTestId('audit-redacted-values')).toBeTruthy();
    expect(screen.queryByTestId('audit-payload-redacted')).toBeNull();
  });

  it('legacy 606: a gate instance row shows its credential mode, and nothing it shows needs a note', () => {
    const row = {
      connector: 'http',
      transportKind: 'http',
      credentialMode: 'shared',
      params: { gateId: 'kb-main', credentialMode: '[redacted]' },
      redactedValues: 1,
    };
    expect(auditPayloadShown(row)).toEqual(row);
    render(<AuditPayloadNotes payload={row} />);
    expect(screen.getByTestId('audit-redacted-values')).toBeTruthy();
    expect(screen.queryByTestId('audit-payload-redacted')).toBeNull();
    // Only the two modes: anything else under the name is masked as before, at any depth.
    expect(auditPayloadShown({ credentialMode: 'plain-word' })).toEqual({
      credentialMode: '[redacted]',
    });
    expect(auditPayloadShown({ definition: { credentialMode: 'plain-word' } })).toEqual({
      definition: { credentialMode: '[redacted]' },
    });
    // Nor a mode inside a field already secret.
    expect(auditPayloadShown({ credentials: { credentialMode: 'shared' } })).toEqual({
      credentials: { credentialMode: '[redacted]' },
    });
  });

  it('legacy 194: a governance setting named after a secret shows, at any depth, as the kernel shows it', () => {
    const row = {
      connector: 'http',
      credentialKind: 'connected_account',
      params: { kind: 'http', credentialKind: 'shared', passwordMinLength: 12 },
      definition: { credentialMode: 'connected_account' },
    };
    expect(auditPayloadShown(row)).toEqual(row);
    render(<AuditPayloadNotes payload={row} />);
    expect(screen.queryByTestId('audit-payload-redacted')).toBeNull();
    // A value the setting cannot take is masked as before.
    expect(auditPayloadShown({ params: { passwordMinLength: '12', credentialKind: 'x' } })).toEqual(
      {
        params: { passwordMinLength: '[redacted]', credentialKind: '[redacted]' },
      },
    );
  });

  it('legacy 420: explains a field the console masks by its name when nothing counted it', () => {
    render(<AuditPayloadNotes payload={{ params: { password: 'plain-word' } }} />);
    expect(screen.getByTestId('audit-payload-redacted')).toBeTruthy();
  });

  const TARGET = '00000000-0000-4000-8000-0000000000a1';
  const REOPENS_AT = '2026-11-09T08:30:00.000Z';
  const REJECTED_AT = [
    '2026-11-02T08:30:00.000Z',
    '2026-11-03T08:30:00.000Z',
    '2026-11-04T08:30:00.000Z',
  ];
  function breakerPayload(rejectedCount = 3): Record<string, unknown> {
    return {
      channel: 'handle',
      sessionKind: 'admin_agent',
      outcome: 'refused',
      refusal: {
        code: 'admin_proposal_target_rejected_repeatedly',
        status: 429,
        segment: 0,
        targetWorkspaceId: TARGET,
        rejectionLimit: 3,
        windowDays: 7,
        reopensAt: REOPENS_AT,
        rejections: Array.from({ length: rejectedCount }, (_, index) => ({
          proposalId: `p${index + 1}`,
          segmentId: `s${index + 1}`,
          rejectedAt: REJECTED_AT[index] ?? REJECTED_AT[2],
        })),
      },
    };
  }
  const nobody: CapabilityCaller = { call: vi.fn(async () => ({})) as CapabilityCaller['call'] };

  it('S11 AA5a-2: says which target closed to the admin agent, until when, and links the rejected proposals', () => {
    render(
      <AuditPayloadNotes
        payload={breakerPayload()}
        workspaceNames={new Map([[TARGET, 'Ops production']])}
      />,
    );
    const note = screen.getByTestId('audit-admin-proposal-breaker');
    const text = note.textContent ?? '';
    expect(text).toContain(
      '目标工作区「Ops production」在 7 天内拒绝了这位管理员的提案 3 次，到了上限。',
    );
    expect(text).not.toContain('满 3 次');
    expect(text).toContain(`在 ${formatDateTime(REOPENS_AT)} 之前不能再向它提案，到时自动恢复`);
    expect(text).toContain('这次提案什么也没写入');
    expect(text).toContain('「平台 → 管理员提案」里，智能体看不到。');
    expect(text).toContain('被拒的是这几份（按被拒时间）：');
    expect(screen.getByTestId('audit-admin-proposal-breaker-proposals').getAttribute('href')).toBe(
      hrefs.platformAdminProposals(),
    );
    const rejections = screen.getAllByTestId('audit-admin-proposal-breaker-rejection');
    expect(rejections.map((link) => link.getAttribute('href'))).toEqual(
      ['p1', 'p2', 'p3'].map((id) => hrefs.platformAdminProposals('proposals', id)),
    );
    expect(rejections.map((link) => link.textContent)).toEqual(
      REJECTED_AT.map((at) => formatDateTime(at)),
    );
  });

  it('S11 AA5a-2: names an unknown target by a short id, says the limit when more counted, and links nothing for a reader who is not a platform administrator', () => {
    render(
      <RouteAccessProvider http={nobody} platformAdmin={false}>
        <AuditPayloadNotes payload={breakerPayload(4)} />
      </RouteAccessProvider>,
    );
    const note = screen.getByTestId('audit-admin-proposal-breaker');
    expect(note.textContent).toContain(
      '目标工作区「00000000」在 7 天内拒绝了这位管理员的提案 4 次，上限是 3 次。',
    );
    expect(note.querySelector('a')).toBeNull();
    expect(screen.getByTestId('audit-admin-proposal-breaker-proposals').textContent).toBe(
      '平台 → 管理员提案',
    );
    expect(screen.getAllByTestId('audit-admin-proposal-breaker-rejection')).toHaveLength(4);
  });

  it('S11 AA5a-2: says it in English with the counts spelled out', () => {
    localStorage.setItem('nexttime.lang', 'en');
    try {
      render(
        <LangProvider>
          <AuditPayloadNotes
            payload={breakerPayload()}
            workspaceNames={new Map([[TARGET, 'Ops production']])}
          />
        </LangProvider>,
      );
      const text = screen.getByTestId('audit-admin-proposal-breaker').textContent ?? '';
      expect(text).toContain(
        'The target workspace “Ops production” rejected this administrator’s proposals 3 times within 7 days, which is the limit, so the admin agent cannot propose to it again until',
      );
      expect(text).not.toContain('(s)');
      expect(text).toContain(
        'The owner’s reasons are under Platform → Admin proposals; the agent never sees them.',
      );
      expect(text).toContain('The rejected proposals, by when they were rejected: ');
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });

  it('legacy 967 stage 3 (UX on #1793): a task.not_continued row says, in a line, why this Task was not carried on', () => {
    const shown = (payload: Record<string, unknown>, action = 'task.not_continued') => {
      render(<AuditPayloadNotes action={action} payload={payload} />);
      const text = screen.queryByTestId('audit-not-continued')?.textContent ?? null;
      cleanup();
      return text;
    };
    expect(
      shown({
        reason: 'continuations',
        judgmentReason: 'budget_share',
        continuationsBefore: 3,
        maxContinuations: 3,
      }),
    ).toBe('没有续作：续作次数到了上限（已续作 3 次，上限 3；上限在「模型与配额」里调）。');
    expect(
      shown({
        reason: 'continuations',
        judgmentReason: 'budget_share',
        continuationsBefore: 0,
        maxContinuations: 0,
      }),
    ).toBe('没有续作：这个工作区关掉了续作（「模型与配额」里的续作次数上限是 0）。');
    expect(shown({ reason: 'same_unfinished', judgmentReason: 'budget_share' })).toBe(
      '没有续作：交回的未完成清单和上一个任务的一样，再续也没有进展。',
    );
    expect(shown({ reason: 'no_progress', judgmentReason: 'recent_calls' })).toBe(
      '没有续作：和它接着做的那几个任务相比，没有新的门调用，也没有新观察到的事实。',
    );
    expect(shown({ reason: 'authority', judgmentReason: 'budget_share', detail: 'disabled' })).toBe(
      '没有续作：这个人已被停用。',
    );
    expect(shown({ reason: 'authority', detail: 'role' })).toBe(
      '没有续作：这个人的角色已没有起 Worker 的权限。',
    );
    expect(shown({ reason: 'authority', detail: 'definition_not_enabled' })).toBe(
      '没有续作：这个 Worker 已不在这个人启用的列表里。',
    );
    expect(shown({ reason: 'authority', detail: 'caller_revoked' })).toBe(
      '没有续作：起这件事的客户端（MCP 客户端或服务）的会话已被撤销，可能是本人撤销的，也可能是改角色、改密码时平台撤销的。',
    );
    expect(shown({ reason: 'authority', detail: 'api_key_revoked' })).toBe(
      '没有续作：起这件事时用的 API key 已被收回：被换掉了，或在停用、重置、改密码时被清掉了。',
    );
    expect(shown({ reason: 'authority', detail: 'no_previous_scope' })).toBe(
      '没有续作：读不到这个任务运行时的权限范围，定不了新任务能拿多少权限。',
    );
    // A detail this console does not know still says why, in general.
    expect(shown({ reason: 'authority', detail: 'later' })).toBe(
      '没有续作：这个人已没有起这个 Worker 的权限。',
    );
    expect(shown({ reason: 'quota', code: 'quota_exceeded' })).toBe(
      '没有续作：工作区的配额（如日成本上限）已满。',
    );
    expect(shown({ reason: 'concurrency', code: 'quota_exceeded' })).toBe(
      '没有续作：这个人的并发任务数一直满着。',
    );
    // A reason this console does not know, and the same payload on another action: nothing.
    expect(shown({ reason: 'later' })).toBeNull();
    expect(shown({ reason: 'same_unfinished' }, 'task.continue')).toBeNull();
  });

  it('legacy 1118: a task.fail row whose crash retry was withheld says why in a line', () => {
    const shown = (payload: Record<string, unknown>, action = 'task.fail') => {
      render(<AuditPayloadNotes action={action} payload={payload} />);
      const text = screen.queryByTestId('audit-retry-withheld')?.textContent ?? null;
      cleanup();
      return text;
    };
    expect(shown({ failureReason: 'worker_failed', retryWithheld: 'caller_revoked' })).toBe(
      'Worker 中途退出后没有重试：起这件事的客户端（MCP 客户端或服务）的会话已被撤销。',
    );
    expect(shown({ failureReason: 'worker_failed', retryWithheld: 'api_key_revoked' })).toBe(
      'Worker 中途退出后没有重试：起这件事时用的 API key 已被收回。',
    );
    // A value this console does not know still says why, in general.
    expect(shown({ failureReason: 'worker_failed', retryWithheld: 'later' })).toBe(
      'Worker 中途退出后没有重试：起这件事时的授权已被收回。',
    );
    // A failure with no withheld retry, and the same payload on another action: nothing.
    expect(shown({ failureReason: 'worker_failed' })).toBeNull();
    expect(shown({ retryWithheld: 'caller_revoked' }, 'task.cancel')).toBeNull();

    localStorage.setItem('nexttime.lang', 'en');
    try {
      render(
        <LangProvider>
          <AuditPayloadNotes
            action="task.fail"
            payload={{ failureReason: 'worker_failed', retryWithheld: 'api_key_revoked' }}
          />
        </LangProvider>,
      );
      expect(screen.getByTestId('audit-retry-withheld').textContent).toBe(
        'Its Worker stopped and it was not retried: the API key this work was started with was taken back.',
      );
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });

  it('C-011: a detach_gatekeeper row says how much disconnecting the system ended', () => {
    const shown = (payload: Record<string, unknown>, action = 'detach_gatekeeper') => {
      render(<AuditPayloadNotes action={action} payload={payload} />);
      const text = screen.queryByTestId('audit-disconnected')?.textContent ?? null;
      cleanup();
      return text;
    };
    const detached = {
      name: '笔记',
      revokedGrants: [{ grantId: 'g-1' }, { grantId: 'g-2' }],
      autoApprovalsTurnedOff: ['note.archive'],
      rejectedActionRequestIds: [],
    };
    expect(shown({ detached })).toBe(
      '断开时撤销了 2 个授权，关闭了 1 条自动批准，拒绝了 0 个等待审批的请求。',
    );
    expect(shown({ detached: { ...detached, withdrawnAddressChangeId: 'gac-1' } })).toContain(
      '并撤回了换地址的申请',
    );
    // A call that was refused ended nothing, and says so by having no `detached`.
    expect(shown({ gatekeeperId: 'gk-1' })).toBeNull();
    expect(shown({ detached }, 'reattach_gatekeeper')).toBeNull();
  });

  it('legacy 1248 (UX on #1998): a user.login_locked row says whose account, until when, and where the wrong passwords were typed', () => {
    const lockedUntil = '2026-12-26T00:05:00.000Z';
    const until = formatDateTime(lockedUntil);
    const lock = { attributedActor: false, login: 'alice', lockedUntil };
    const shown = (payload: Record<string, unknown>, action = 'user.login_locked') => {
      render(<AuditPayloadNotes action={action} payload={payload} />);
      const text = screen.queryByTestId('audit-login-locked')?.textContent ?? null;
      cleanup();
      return text;
    };
    expect(shown({ ...lock, during: 'sign_in' })).toBe(
      `锁的是 alice，到 ${until}，登录时连续输错密码。`,
    );
    expect(shown({ ...lock, during: 'password_change' })).toBe(
      `锁的是 alice，到 ${until}，改密码时连续输错当前密码。`,
    );
    // A `during` this console does not know: who and until when still stand.
    expect(shown({ ...lock, during: 'later' })).toBe(`锁的是 alice，到 ${until}。`);
    // Nothing without the account or the time, nor for the same payload on another action.
    expect(shown({ lockedUntil, during: 'sign_in' })).toBeNull();
    expect(shown({ login: 'alice', during: 'sign_in' })).toBeNull();
    expect(shown({ ...lock, during: 'sign_in' }, 'reset_user_password')).toBeNull();

    localStorage.setItem('nexttime.lang', 'en');
    try {
      render(
        <LangProvider>
          <AuditPayloadNotes
            action="user.login_locked"
            payload={{ ...lock, during: 'password_change' }}
          />
        </LangProvider>,
      );
      expect(screen.getByTestId('audit-login-locked').textContent).toBe(
        `Locked alice until ${until}, after wrong current passwords while changing the password.`,
      );
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });

  it('legacy 967 stage 3: says it in English too', () => {
    localStorage.setItem('nexttime.lang', 'en');
    try {
      render(
        <LangProvider>
          <AuditPayloadNotes
            action="task.not_continued"
            payload={{ reason: 'continuations', continuationsBefore: 2, maxContinuations: 2 }}
          />
        </LangProvider>,
      );
      expect(screen.getByTestId('audit-not-continued').textContent).toBe(
        'Not carried on: its continuations ran out (2 so far, limit 2; the limit is under Models & Quotas).',
      );
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });

  it('legacy 735: a workspace.create_failed row says no workspace was made and why, by the code the caller got', () => {
    const failed = (details: Record<string, unknown>) =>
      render(
        <AuditPayloadNotes
          action="workspace.create_failed"
          payload={{ channel: 'platform', details, triggeredBy: 'create_workspace' }}
        />,
      );
    failed({ code: 'user_disabled', error: 'PlatformAdminError' });
    expect(screen.getByTestId('audit-create-failed').textContent).toBe(
      '这次没有建出工作区：所有者用户在创建过程中被停用了。同一 id 的「创建工作区」和「工作区已创建」两条记的只是这次尝试。',
    );
    cleanup();
    failed({ code: 'user_not_found', error: 'PlatformAdminError' });
    expect(screen.getByTestId('audit-create-failed').textContent).toContain(
      '所有者用户在创建过程中被删除了',
    );
    cleanup();
    failed({ code: null, error: 'Error', sqlState: null });
    expect(screen.getByTestId('audit-create-failed').textContent).toContain(
      '创建过程中出错（Error）',
    );
    cleanup();
    // #1206 review: a database error shows its class and SQLSTATE.
    failed({ code: null, error: 'DatabaseError', sqlState: '23514' });
    expect(screen.getByTestId('audit-create-failed').textContent).toContain(
      '创建过程中出错（DatabaseError 23514）',
    );
    cleanup();
    // The same details on another action say nothing of the kind.
    render(
      <AuditPayloadNotes
        action="workspace.created"
        payload={{ details: { code: 'user_disabled', error: 'PlatformAdminError' } }}
      />,
    );
    expect(screen.queryByTestId('audit-create-failed')).toBeNull();
  });

  it('legacy 735: says it in English too', () => {
    localStorage.setItem('nexttime.lang', 'en');
    try {
      render(
        <LangProvider>
          <AuditPayloadNotes
            action="workspace.create_failed"
            payload={{ details: { code: 'user_not_found', error: 'PlatformAdminError' } }}
          />
        </LangProvider>,
      );
      expect(screen.getByTestId('audit-create-failed').textContent).toBe(
        'No workspace was made: the owner user was deleted while the workspace was being made. The “Create workspace” and “Workspace created” rows with the same id record only this attempt.',
      );
    } finally {
      localStorage.removeItem('nexttime.lang');
    }
  });

  it('renders nothing for an ordinary payload or a malformed count', () => {
    const { container } = render(
      <>
        <AuditPayloadNotes payload={{ name: 'x' }} />
        <AuditPayloadNotes
          payload={{ redactedValues: 0, credentialReview: { suspectedSecretValues: '2' } }}
        />
        <AuditPayloadNotes
          payload={{ outcome: 'refused', refusal: { code: 'admin_agent_refused', status: 403 } }}
        />
        <AuditPayloadNotes
          payload={{
            outcome: 'refused',
            refusal: {
              code: 'admin_proposal_target_rejected_repeatedly',
              rejectionLimit: 3,
              windowDays: 7,
            },
          }}
        />
        <AuditPayloadNotes
          payload={{
            refusal: {
              code: 'admin_proposal_target_rejected_repeatedly',
              rejectionLimit: 3,
              windowDays: 7,
              reopensAt: '2026-11-09T08:30:00.000Z',
            },
          }}
        />
        <AuditPayloadNotes payload={null} />
        <AuditPayloadNotes payload={[1]} />
      </>,
    );
    expect(container.textContent).toBe('');
  });
});

describe('CredentialReview — a truncated path list (legacy 178)', () => {
  it('says the total and that only the first fields are listed, not a bare 「等」', () => {
    const paths = Array.from({ length: 20 }, (_, i) => `field${i}`);
    render(
      <CredentialReview
        count={31}
        paths={paths}
        subject="publish"
        checked={false}
        onChange={() => {}}
      />,
    );
    expect(screen.getByTestId('credential-review-more').textContent).toBe(
      '等（共 31 处疑似值，这里只列出前 20 个字段）',
    );
  });

  it('lists no 「等」 when every field is shown', () => {
    render(
      <CredentialReview
        count={5}
        paths={['a', 'b']}
        subject="publish"
        checked={false}
        onChange={() => {}}
      />,
    );
    expect(screen.queryByTestId('credential-review-more')).toBeNull();
  });
});
