// @vitest-environment jsdom
import { describeOutboundTargetRefusal } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteAccessProvider } from '../../hooks/useCanOpen.js';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { ActionRequestRow } from '../../lib/governance.js';
import { HttpError } from '../../lib/http-client.js';
import { hrefs } from '../../lib/router.js';
import { FailureReasonWhere } from './ActionFailure.js';
import { ApprovalDetail, type PendingConfirm } from './ApprovalDetail.js';

afterEach(cleanup);

function row(overrides: Partial<ActionRequestRow> = {}): ActionRequestRow {
  return {
    id: 'ar-1',
    status: 'pending_approval',
    gatekeeperId: 'gk-1',
    actionKindTag: 'docker.container_restart',
    resourceScope: 'web-1',
    blastRadius: 'medium',
    awaitDecision: true,
    params: { container: 'web-1', apiKey: 'sk-secret' },
    onBehalfOf: 'principal-a',
    actorRuntime: 'worker',
    policyDecision: 'require_approval',
    parentWorkerRunId: 'run-1',
    requestedAt: '2026-09-03T00:00:00.000Z',
    publishedDefinition: { version: 2, requestIsCurrent: true },
    ...overrides,
  };
}

/** `pending`/`onPendingChange` are controlled from the page in real use (S8 W1-A7 — see the
 *  prop's own doc comment on `ApprovalDetailProps`); this harness stands in for that with plain
 *  local state, the same shape `ApprovalQueuePage` owns. */
function renderDetail(
  overrides: Partial<ActionRequestRow> = {},
  props: Partial<Parameters<typeof ApprovalDetail>[0]> = {},
) {
  const onApprove = vi.fn(async () => undefined);
  const onReject = vi.fn(async () => undefined);
  function Harness() {
    const [pending, setPending] = useState<PendingConfirm | null>(null);
    return (
      <ApprovalDetail
        row={row(overrides)}
        principalNames={new Map([['principal-a', 'Alice']])}
        gatekeeperNames={new Map([['gk-1', 'docker-prod']])}
        canAlwaysAllow
        onApprove={onApprove}
        onReject={onReject}
        error={null}
        pending={pending}
        onPendingChange={setPending}
        {...props}
      />
    );
  }
  const view = render(<Harness />);
  return { ...view, onApprove, onReject };
}

describe('ApprovalDetail (S6-A B2 / B3 / C25)', () => {
  it('renders the kit/key-value action section with named gatekeeper / on-behalf-of chips, redacted params and the blocking notice', () => {
    renderDetail();
    const detail = screen.getByTestId('approval-detail');
    expect(screen.getByTestId('approval-blast-radius').getAttribute('data-status')).toBe('medium');
    expect(screen.getByTestId('approval-status').getAttribute('data-status')).toBe(
      'pending_approval',
    );
    expect(screen.getByTestId('approval-target').textContent).toBe('web-1');
    expect(screen.getByTestId('approval-on-behalf-of').textContent).toContain('Alice');
    expect(detail.querySelector('[data-ref-kind="gatekeeper"]')?.textContent).toContain(
      'docker-prod',
    );
    expect(screen.getByTestId('approval-params').textContent).toContain('[redacted]');
    expect(screen.getByTestId('approval-params').textContent).not.toContain('sk-secret');
    expect(screen.getByTestId('approval-blocking')).toBeTruthy();
    // Audit P1-13: the policy decision reads as words, the raw value only as a tooltip.
    expect(screen.getByTestId('approval-policy').textContent).toBe('策略要求人工审批');
    // Legacy sweep (console batch, 2026-10-16): the raw value is not kept as a tooltip either.
    expect(screen.getByTestId('approval-policy').getAttribute('title')).toBeNull();
    const whole = screen.getByTestId('approval-detail');
    expect(whole.textContent).toContain('Worker（被委派执行）');
    const self = whole.querySelector('[data-ref-kind="actionRequest"]');
    expect(self?.textContent).toContain('本请求');
    expect(self?.textContent).not.toContain('未知 / 已删除');
  });

  // Legacy 287 (review of #586): the detail says why an unfinished request waits.
  it('says an executing request in doubt may have run and that the platform is asking the gate', () => {
    renderDetail({
      status: 'executing',
      outcomeInDoubt: { since: '2026-10-16T07:00:00.000Z', reason: 'gate_connection_lost: …' },
    });
    const notice = screen.getByTestId('approval-waiting');
    expect(notice.className).toContain('notice-warn');
    expect(notice.textContent).toContain('动作结果不明，平台正在向门查询');
    expect(notice.textContent).toContain('动作可能已经执行');
  });

  it('says an approved request is queued behind an earlier one awaiting approval, and nothing for one that is not', () => {
    const { unmount } = renderDetail({
      status: 'approved',
      queuedBehind: { status: 'pending_approval', outcomeInDoubt: false },
    });
    const notice = screen.getByTestId('approval-waiting');
    expect(notice.className).toBe('notice');
    expect(notice.textContent).toContain('更早的一条请求还在等审批');
    unmount();
    renderDetail({ status: 'approved', queuedBehind: null });
    expect(screen.queryByTestId('approval-waiting')).toBeNull();
  });

  it('S11 GO1: says which kind of failure a failed request is — only "outcome unknown" in danger', () => {
    const failed = { status: 'failed', failedAt: '2026-10-16T07:00:00.000Z' } as const;
    const { unmount } = renderDetail({ ...failed, failureKind: 'outcome_unknown' });
    const unknown = screen.getByTestId('approval-failure');
    expect(unknown.className).toContain('notice-danger');
    expect(unknown.textContent).toContain('结果不明：动作可能已经执行');
    // UX acceptance of #586 (P2-2 / P3-2): it names the system and the action to check — by the
    // Operation's own name (UX acceptance of #601, P2-3).
    expect(unknown.textContent).toContain(
      '不要直接重试：先到 docker-prod 上核对 docker.container_restart（web-1）是否生效',
    );
    unmount();
    const second = renderDetail({ ...failed, failureKind: 'not_delivered' });
    const notSent = screen.getByTestId('approval-failure');
    expect(notSent.className).toBe('notice');
    expect(notSent.textContent).toContain('请求没有到达门，什么都没执行');
    second.unmount();
    const third = renderDetail({ ...failed, failureKind: 'refused' });
    expect(screen.getByTestId('approval-failure').textContent).toContain(
      '平台或门明确答复：不执行或执行失败',
    );
    third.unmount();
    // A pending request, and an older row without the field, say nothing of the kind.
    const fourth = renderDetail();
    expect(screen.queryByTestId('approval-failure')).toBeNull();
    fourth.unmount();
    renderDetail({ ...failed });
    expect(screen.queryByTestId('approval-failure')).toBeNull();
  });

  it('legacy 329: a refused request shows the reason the kernel recorded, as plain text with its line breaks', () => {
    renderDetail({
      status: 'failed',
      failedAt: '2026-10-16T07:00:00.000Z',
      failureKind: 'refused',
      failureReason: 'gate refused: <b>credential</b> missing\nAuthorization: [redacted]',
    });
    const reason = screen.getByTestId('approval-failure-reason-text');
    expect(reason.textContent).toBe(
      '原因：gate refused: <b>credential</b> missing\nAuthorization: [redacted]',
    );
    expect(reason.className).toBe('pre-wrap');
    expect(reason.querySelector('b')).toBeNull();
    // Short: not folded, nothing truncated.
    expect(screen.queryByTestId('approval-failure-reason-toggle')).toBeNull();
    expect(screen.queryByTestId('approval-failure-reason-truncated')).toBeNull();
  });

  it.each([
    [
      'change_scope_list_unset: docker gate: operation "container.restart" refused — no platform administrator has set yet which compose projects this gate may change, so it cannot change container "blog-web-1" (compose project "blog"); they are set on this gate\'s instance in the platform console; nothing was changed',
      '还没人设过这个门可以改动哪些 compose 项目',
    ],
    [
      'change_scope_not_listed: docker gate: operation "container.restart" refused — container "blog-web-1" (compose project "blog") is not among the compose projects a platform administrator allowed this gate to change (allowed: home-assistant); nothing was changed',
      '不在这个门可以改动的名单上',
    ],
    [
      'change_scope_platform_project: docker gate: operation "compose.down" refused — compose project "nexttime-ai" is part of the platform itself, which this gate never changes; nothing was changed',
      '请换一个目标',
    ],
    [
      'change_scope_no_project: docker gate: operation "container.restart" refused — container "scratch" belongs to no compose project, and this gate only changes containers of the compose projects a platform administrator allowed; nothing was changed',
      '目标容器不属于任何 compose 项目',
    ],
  ])(
    'legacy 1153: a change the docker gate refused says which rule and who acts: %s',
    (answer, says) => {
      const reason = `operation_refused: ${answer}`;
      renderDetail({
        status: 'failed',
        failedAt: '2026-12-21T07:00:00.000Z',
        failureKind: 'refused',
        failureReason: reason,
      });
      const step = screen.getByTestId('approval-failure-next-step');
      expect(step.getAttribute('data-error-code')).toBe('operation_refused');
      expect(step.textContent).toContain(says);
      expect(screen.getByTestId('approval-failure').textContent).not.toContain('接口清单');
      expect(screen.getByTestId('approval-failure-reason-text').textContent).toBe(
        `原因：${reason}`,
      );
    },
  );

  it("legacy 700 (UX acceptance of #1131, P2): a gate reason the console has copy for reads as its next step, the kernel's text folded under the technical details", () => {
    const failed = { status: 'failed', failedAt: '2026-10-16T07:00:00.000Z' } as const;
    const refusedReason = `target_refused: gatekeeper client: gate/apply not sent — gate endpoint "gate.example" is refused: ${describeOutboundTargetRefusal('plaintext-public')}`;
    const first = renderDetail({ ...failed, failureKind: 'refused', failureReason: refusedReason });
    const notice = screen.getByTestId('approval-failure');
    expect(notice.textContent).toContain('平台或门明确答复：不执行或执行失败');
    const step = screen.getByTestId('approval-failure-next-step');
    expect(step.getAttribute('data-error-code')).toBe('target_refused');
    expect(step.textContent).toContain('门的地址不允许调用');
    expect(step.textContent).toContain('用门的 https:// 地址重新接入它');
    // The generic examples give way to the reason's own next step.
    expect(notice.textContent).not.toContain('例如动作已被停用');
    // The kernel's own text is still there, inside the closed disclosure.
    const reason = screen.getByTestId('approval-failure-reason-text');
    expect(reason.textContent).toBe(`原因：${refusedReason}`);
    const details = reason.closest('details');
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.querySelector('summary')?.textContent).toBe('技术细节target_refused');
    first.unmount();

    // Not sent: the gate could not be reached — the same, with that reason's copy.
    const second = renderDetail({
      ...failed,
      failureKind: 'not_delivered',
      failureReason: 'gate_unreachable: gatekeeper client: gate/apply not sent — ECONNREFUSED',
    });
    expect(screen.getByTestId('approval-failure-next-step').textContent).toContain(
      '这次调用没有发出：连不上这个系统的门',
    );
    second.unmount();

    // Review #501 of #1131 (P2-1): only the code the reason starts with counts. A code further in
    // is the target system's own text, and must not make an apply that reached it read as not sent.
    const answered =
      'transport_error: the target answered 500: upstream pool reports gate_unreachable';
    const fourth = renderDetail({ ...failed, failureKind: 'refused', failureReason: answered });
    expect(screen.queryByTestId('approval-failure-next-step')).toBeNull();
    expect(screen.getByTestId('approval-failure').textContent).not.toContain('这次调用没有发出');
    const shown = screen.getByTestId('approval-failure-reason-text');
    expect(shown.textContent).toBe(`原因：${answered}`);
    expect(shown.closest('details')).toBeNull();
    fourth.unmount();

    // Outcome unknown keeps its own reading (it names what to check where), reason in plain view;
    // so does a reason the console has no copy for.
    const third = renderDetail({
      ...failed,
      failureKind: 'outcome_unknown',
      failureReason: 'outcome_unknown: the gate never answered',
    });
    expect(screen.queryByTestId('approval-failure-next-step')).toBeNull();
    expect(screen.getByTestId('approval-failure').textContent).toContain(
      '不要直接重试：先到 docker-prod 上核对',
    );
    expect(screen.getByTestId('approval-failure-reason-text').closest('details')).toBeNull();
    third.unmount();
    renderDetail({ ...failed, failureKind: 'refused', failureReason: 'apply_timeout: no answer' });
    expect(screen.queryByTestId('approval-failure-next-step')).toBeNull();
    expect(screen.getByTestId('approval-failure').textContent).toContain('例如动作已被停用');
  });

  it('legacy 339: a long reason starts folded with a toggle; a truncated one says where the whole is, by what the reader may open', async () => {
    const long = Array.from({ length: 8 }, (_, i) => `line ${i + 1}: refused_by_target`).join('\n');
    const failed = {
      status: 'failed',
      failedAt: '2026-10-16T07:00:00.000Z',
      failureKind: 'refused',
      failureReason: `${long}…`,
      failureReasonTruncated: true,
    } as const;
    const first = renderDetail(failed);
    const text = screen.getByTestId('approval-failure-reason-text');
    expect(text.className).toContain('line-clamp-4');
    const toggle = screen.getByTestId('approval-failure-reason-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('展开全部');
    fireEvent.click(toggle);
    expect(text.className).not.toContain('line-clamp-4');
    expect(toggle.textContent).toBe('收起');
    const truncated = screen.getByTestId('approval-failure-reason-truncated');
    expect(truncated.textContent).toContain('只显示了开头的 1000 个字符');
    expect(within(truncated).getByTestId('failure-reason-audit-link').getAttribute('href')).toBe(
      '#/govern/audit?actionRequestId=ar-1',
    );
    first.unmount();

    // A role that may not read the audit gets who can, never a link it would be refused at.
    const member: CapabilityCaller = {
      call: vi.fn(async (name: string) =>
        name === 'get_workspace'
          ? { id: 'ws-1', name: 'Acme', caller: { id: 'p-1', role: 'member' } }
          : {},
      ) as CapabilityCaller['call'],
    };
    render(
      <PermissionsProvider>
        <RouteAccessProvider http={member} platformAdmin={false}>
          <FailureReasonWhere actionRequestId="ar-1" />
        </RouteAccessProvider>
      </PermissionsProvider>,
    );
    const told = await screen.findByText(/完整内容在这条请求的审计记录里，只有.+能看/);
    expect(told.closest('a')).toBeNull();
  });

  it('legacy 328: a withdrawn request says nothing ran and nothing is needed, and offers no decision', () => {
    renderDetail({ status: 'withdrawn' });
    const notice = screen.getByTestId('approval-failure');
    expect(notice.className).toBe('notice');
    expect(notice.textContent).toContain('已撤回：什么都没执行');
    expect(notice.textContent).toContain('不需要处理');
    expect(screen.queryByTestId('approval-failure-reason')).toBeNull();
    expect(screen.queryByRole('button', { name: /批准|拒绝/ })).toBeNull();
  });

  it('L8a-10: a gate-scoped request (scope = the gate’s own id) reads as the whole gate, never the raw id', () => {
    const gatekeeperId = '3f2a9c1e-0b4d-4e6f-8a7b-1c2d3e4f5a6b';
    renderDetail(
      { gatekeeperId, resourceScope: gatekeeperId },
      { gatekeeperNames: new Map([[gatekeeperId, 'docker-prod']]) },
    );
    expect(screen.getByTestId('approval-target').textContent).toBe('整个门');
    expect(screen.getByTestId('approval-detail').textContent).not.toContain(gatekeeperId);
  });

  it('S11 GO12: a queue scope row, beside the approval scope row, names the instance the request queues on, or the whole system, and what waits for it while it has not finished', () => {
    // A row from before GO12 (no `target` on the wire) has no queue scope row.
    const before = renderDetail();
    expect(screen.queryByTestId('approval-queue-target')).toBeNull();
    before.unmount();
    const { unmount } = renderDetail({ target: { objectType: 'Container', identity: ['c1'] } });
    // The approval scope row still shows the request's resource scope, labelled so that 「目标」
    // is only ever the instance the queue scope row names.
    expect(screen.getByTestId('approval-target').textContent).toBe('web-1');
    const labels = [...screen.getByTestId('approval-detail').querySelectorAll('dt')].map(
      (dt) => dt.textContent,
    );
    expect(labels).toContain('审批范围');
    expect(labels).toContain('排队范围');
    expect(labels).not.toContain('目标');
    expect(screen.getByTestId('approval-queue-target').textContent).toBe('Container「c1」');
    expect(screen.getByTestId('approval-queue-holds').textContent).toBe(
      '同一个 Container 上后来的请求要等它有了结果再执行；别的 Container 上的请求不等它。',
    );
    unmount();
    const whole = renderDetail({ target: null });
    expect(screen.getByTestId('approval-queue-target').textContent).toBe('整个系统');
    expect(screen.getByTestId('approval-queue-holds').textContent).toBe(
      '这个系统上后来的请求都要等它有了结果再执行。',
    );
    whole.unmount();
    // Once it has finished, nothing waits for it.
    const done = renderDetail({
      status: 'executed',
      target: { objectType: 'Container', identity: ['c1'] },
    });
    expect(screen.getByTestId('approval-queue-target').textContent).toBe('Container「c1」');
    expect(screen.queryByTestId('approval-queue-holds')).toBeNull();
    done.unmount();
    // The queue's own scope says the same in the waiting notice.
    renderDetail({
      status: 'approved',
      target: { objectType: 'Container', identity: ['c2'] },
      queuedBehind: { status: 'pending_approval', outcomeInDoubt: false, scope: 'target' },
    });
    expect(screen.getByTestId('approval-waiting').textContent).toContain(
      '同一个目标（Container「c2」）上更早的一条请求还在等审批',
    );
  });

  it('reports the decision with the reason and the always-allow choice; Reject opens a confirm carrying the reason (S8 W1-A7: every Reject confirms)', async () => {
    const { onApprove, onReject } = renderDetail();
    fireEvent.change(screen.getByTestId('approval-reason'), { target: { value: ' why ' } });
    // R-20 / D-15: the option names the gate and says it covers every requester.
    const option = screen.getByRole('checkbox', { name: /总是允许/ });
    expect(screen.getByTestId('approval-always-allow-option').textContent).toContain('docker-prod');
    expect(screen.getByTestId('approval-always-allow-option').textContent).toContain('任何人');
    fireEvent.click(option);
    fireEvent.click(screen.getByTestId('approval-approve'));
    // Writing the rule always confirms, even at medium blast radius, and the confirm states the
    // rule's real scope.
    const alwaysConfirm = await screen.findByTestId('approval-confirm');
    expect(onApprove).not.toHaveBeenCalled();
    expect(
      within(alwaysConfirm).getByTestId('approval-confirm-always-allow-scope').textContent,
    ).toContain('docker-prod');
    expect(alwaysConfirm.textContent).toContain('其他门上的同名动作不受影响');
    // UX acceptance of #592 (P2-1): the rule covers the version published now, and says so.
    expect(screen.getByTestId('approval-always-allow-option').textContent).toContain(
      '只对现在发布的 v2 有效',
    );
    expect(
      within(alwaysConfirm).getByTestId('approval-confirm-always-allow-scope').textContent,
    ).toMatch(/只对\s*v2/);
    fireEvent.click(within(alwaysConfirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith({
        actionRequestId: 'ar-1',
        reason: 'why',
        alwaysAllow: true,
        credentialsReviewed: false,
      }),
    );
    await waitFor(() => expect(screen.queryByTestId('approval-confirm')).toBeNull());
    fireEvent.click(screen.getByTestId('approval-reject'));
    const confirm = await screen.findByTestId('approval-confirm');
    expect(within(confirm).getByTestId('approval-confirm-reason').textContent).toBe('why');
    // Legacy 314: the request row names the request on screen, never 「未知 / 已删除」.
    const requestChip = within(confirm).getByText('本请求').closest('[data-ref-kind]');
    expect(requestChip?.getAttribute('data-ref-id')).toBe('ar-1');
    expect(confirm.textContent).not.toContain('未知 / 已删除');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(onReject).toHaveBeenCalledWith({ actionRequestId: 'ar-1', reason: 'why' }),
    );
  });

  it('a request made under a definition no longer published: "总是允许" is not offered, and the page says why (UX acceptance of #592 P2-1)', () => {
    renderDetail({ publishedDefinition: { version: 3, requestIsCurrent: false } });
    expect(screen.queryByTestId('approval-always-allow-option')).toBeNull();
    const stale = screen.getByTestId('approval-always-allow-stale');
    expect(stale.textContent).toMatch(/门上现在发布的是\s*v3/);
    expect(stale.textContent).toContain('工作区所有者');
    // Batch 11a: with what will happen, not below the folded details.
    expect(stale.closest('section')?.textContent).toContain('会发生什么');
  });

  it('batch 11a: once decided, the older definition is still named', () => {
    renderDetail({
      status: 'executed',
      publishedDefinition: {
        version: 3,
        requestIsCurrent: false,
        requestDigest: `sha256:${'0f'.repeat(32)}`,
        requestVersion: 2,
      },
    });
    expect(screen.queryByTestId('approval-always-allow-stale')).toBeNull();
    expect(screen.getByTestId('approval-definition').textContent).toContain('v2');
  });

  it('legacy 216 ②: the page names the definition the older request was made under', () => {
    renderDetail({
      publishedDefinition: {
        version: 3,
        requestIsCurrent: false,
        requestDigest: `sha256:${'0f'.repeat(32)}`,
        requestVersion: 2,
      },
    });
    const stale = screen.getByTestId('approval-always-allow-stale');
    expect(stale.textContent).toContain('这条请求是按 v2 的定义');
    expect(stale.textContent).toContain('0f0f0f0f0f0f）');
    expect(stale.textContent).toMatch(/门上现在发布的是\s*v3/);
  });

  it('no published version of the action (a draft, deprecated or removed): "总是允许" is not offered, and the page says why (UX acceptance of #592)', () => {
    renderDetail(
      { publishedDefinition: { version: null, requestIsCurrent: false } },
      { gatekeeperNames: new Map([['gk-1', 'docker-prod']]) },
    );
    expect(screen.queryByTestId('approval-always-allow-option')).toBeNull();
    expect(screen.queryByTestId('approval-always-allow-stale')).toBeNull();
    const hint = screen.getByTestId('approval-always-allow-unpublished');
    expect(hint.textContent).toContain('门「docker-prod」上没有已发布的');
    expect(hint.textContent).toMatch(/草稿/);
  });

  it('legacy 216 ①: an approver who may not write rules still reads which definition the request was made under', () => {
    renderDetail({}, { canAlwaysAllow: false });
    expect(screen.queryByTestId('approval-always-allow-option')).toBeNull();
    expect(screen.getByTestId('approval-definition').textContent).toMatch(/现在发布的 v2/);
  });

  it('a row that says nothing about the definition offers no "总是允许" — nothing to bind the rule to', () => {
    renderDetail({ publishedDefinition: undefined });
    expect(screen.queryByTestId('approval-always-allow-option')).toBeNull();
    expect(screen.getByTestId('approval-approve')).toBeTruthy();
  });

  it('the requester’s own request that may not be self-decided shows no decision buttons and says who decides (dead-end sweep of #592)', () => {
    renderDetail({ requesterCanApprove: false }, { callerPrincipalId: 'principal-a' });
    expect(screen.queryByTestId('approval-approve')).toBeNull();
    expect(screen.queryByTestId('approval-always-allow-option')).toBeNull();
    expect(screen.getByTestId('approval-own-request').textContent).toMatch(/另一位有审批权的人/);
    expect(screen.queryByTestId('approval-blocking')).toBeNull();
  });

  it('the reminder names the gate, never its id, when the scope is only the gate (L8a-10)', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    try {
      renderDetail(
        { requesterCanApprove: false, resourceScope: 'gk-1' },
        { callerPrincipalId: 'principal-a' },
      );
      fireEvent.click(screen.getByTestId('approval-nudge'));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      const message = writeText.mock.calls[0]?.[0] ?? '';
      expect(message).toContain('（docker-prod）');
      expect(message).not.toContain('gk-1');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('someone else’s request, or one the requester may decide, keeps the buttons', () => {
    renderDetail({ requesterCanApprove: false }, { callerPrincipalId: 'principal-b' });
    expect(screen.getByTestId('approval-approve')).toBeTruthy();
    cleanup();
    renderDetail({ requesterCanApprove: null }, { callerPrincipalId: 'principal-a' });
    expect(screen.getByTestId('approval-approve')).toBeTruthy();
  });

  it('legacy 513: a pending request whose requester has not connected their account on the gate says so before anyone approves, with where to connect it', () => {
    renderDetail({ onBehalfOfAccount: 'not_connected' }, { callerPrincipalId: 'principal-b' });
    const notice = screen.getByTestId('approval-requester-account');
    expect(notice.textContent).toMatch(/申请人还没有在这个门上连接自己的账户/);
    expect(
      within(notice).getByTestId('approval-requester-account-connect').getAttribute('href'),
    ).toBe(hrefs.systems());
    // Approving stays possible: the notice informs, it does not decide.
    expect(screen.getByTestId('approval-approve')).toBeTruthy();
    cleanup();
    // The requester reads it about their own account, with a link to that gate's own
    // 「录入我的凭证」 (legacy 520), not the top of 系统与授权.
    renderDetail({ onBehalfOfAccount: 'not_connected' }, { callerPrincipalId: 'principal-a' });
    expect(screen.getByTestId('approval-requester-account').textContent).toMatch(
      /^你还没有在这个门上连接自己的账户/,
    );
    const own = screen.getByTestId('approval-requester-account-connect');
    expect(own.getAttribute('href')).toBe(hrefs.gateCredential('gk-1'));
    expect(own.textContent).toBe('去给这个门录入我的凭证');
    cleanup();
    for (const overrides of [
      { onBehalfOfAccount: 'connected' as const },
      {},
      { onBehalfOfAccount: 'not_connected' as const, status: 'denied' },
    ]) {
      renderDetail(overrides);
      expect(screen.queryByTestId('approval-requester-account')).toBeNull();
      cleanup();
    }
  });

  it('a medium approval without "总是允许" still goes straight through, no confirm', async () => {
    const { onApprove } = renderDetail();
    fireEvent.click(screen.getByTestId('approval-approve'));
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith({
        actionRequestId: 'ar-1',
        reason: undefined,
        alwaysAllow: false,
        credentialsReviewed: false,
      }),
    );
    expect(screen.queryByTestId('approval-confirm')).toBeNull();
  });

  it('high blast radius: never offers "总是允许" (R-20 / I8), and Approve without a reason is refused in place (the kernel rule, mirrored)', async () => {
    const { onApprove } = renderDetail({ blastRadius: 'high' });
    expect(screen.queryByTestId('approval-always-allow-option')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    // S8 W1-A10: ApprovalCard's reason error is bilingual via t() now; default zh-CN renders the
    // zh half.
    await screen.findByText('高影响动作必须填写批准理由');
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('a decided row is read-only and shows the human decision (decidedBy chip, reason, time)', () => {
    renderDetail({
      status: 'approved',
      decidedBy: 'principal-a',
      decidedAt: '2026-09-03T00:01:00.000Z',
      decisionReason: 'looks safe',
      executedAt: '2026-09-03T00:02:00.000Z',
    });
    expect(screen.queryByRole('button', { name: /批准/ })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    const decidedBy = screen.getByTestId('approval-decided-by');
    expect(decidedBy.getAttribute('data-ref-id')).toBe('principal-a');
    expect(decidedBy.textContent).toContain('Alice');
    expect(screen.getByTestId('approval-decision-reason').textContent).toBe('looks safe');
    expect(screen.getByText(/执行于/)).toBeTruthy();
  });

  it('legacy 351: a decision reason keeps its line breaks and shows hidden characters as escapes', () => {
    renderDetail({
      status: 'rejected',
      decidedBy: 'principal-a',
      decidedAt: '2026-09-03T00:01:00.000Z',
      decisionReason: 'line one\nline two\u200b\u0000',
    });
    expect(screen.getByTestId('approval-decision-reason').textContent).toBe(
      'line one\nline two\\u{200B}\\u{0}',
    );
  });

  it('legacy 420: a reason the kernel read out masked says what [redacted] stands for', () => {
    renderDetail({
      status: 'rejected',
      decidedBy: 'principal-a',
      decidedAt: '2026-09-03T00:01:00.000Z',
      decisionReason: 'the script sets PGPASSWORD=[redacted] inline',
    });
    expect(screen.getByTestId('approval-decision-reason-redacted').textContent).toContain(
      '[redacted] 处的内容看起来像密码',
    );
  });

  it('legacy 351: the reason box takes at most 1000 characters', () => {
    renderDetail();
    expect(screen.getByTestId('approval-reason').getAttribute('maxlength')).toBe('1000');
  });

  it('legacy 351 (#661 UX acceptance P3): near the cap the reason box says what is left, and at it that the rest was not entered', () => {
    renderDetail();
    const box = screen.getByTestId('approval-reason');
    expect(screen.queryByTestId('approval-reason-count')).toBeNull();
    fireEvent.change(box, { target: { value: 'x'.repeat(950) } });
    expect(screen.getByTestId('approval-reason-count').textContent).toContain('还能输入 50 字');
    fireEvent.change(box, { target: { value: 'x'.repeat(1000) } });
    expect(screen.getByTestId('approval-reason-count').textContent).toContain('已达 1000 字上限');
  });

  it('a decided row without a human decision says so instead of rendering an empty chip', () => {
    renderDetail({ status: 'auto_approved', decidedBy: null, decisionReason: null });
    expect(screen.queryByTestId('approval-decided-by')).toBeNull();
    expect(screen.getByTestId('approval-decision').textContent).toContain('无人工决定');
  });

  it.each([
    ['auto_approved', '按策略自动批准'],
    ['denied', '被策略否决'],
    ['expired', '过期了'],
    ['withdrawn', '已撤回'],
  ] as const)(
    '%s: says which way it ended without a person, and not what will happen',
    (status, why) => {
      renderDetail({ status, decidedBy: null });
      expect(screen.getByTestId('approval-decision').textContent).toBe(`无人工决定：${why}`);
      expect(screen.queryByRole('heading', { name: '会发生什么' })).toBeNull();
      expect(screen.getByRole('heading', { name: '请求做什么' })).toBeTruthy();
    },
  );

  it('batch 11a: deciding takes the buttons away, and focus goes to what was decided', () => {
    const props = {
      principalNames: new Map<string, string>(),
      gatekeeperNames: new Map<string, string>(),
      canAlwaysAllow: false,
      onApprove: vi.fn(async () => undefined),
      onReject: vi.fn(async () => undefined),
      error: null,
      pending: null,
      onPendingChange: vi.fn(),
    };
    const { rerender } = render(<ApprovalDetail {...props} row={row()} />);
    screen.getByTestId('approval-approve').focus();
    rerender(<ApprovalDetail {...props} row={row({ status: 'approved' })} />);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: '决定与结果' }));
  });

  it('links to the audit page with the request id and, when decided, the decision node', () => {
    const { unmount } = renderDetail();
    expect(screen.getByTestId('approval-provenance-link').getAttribute('href')).toBe(
      '#/govern/audit?actionRequestId=ar-1',
    );
    unmount();
    renderDetail({ status: 'approved', approvalDecisionId: 'dec-9' });
    expect(screen.getByTestId('approval-provenance-link').getAttribute('href')).toBe(
      '#/govern/audit?nodeId=dec-9&actionRequestId=ar-1',
    );
  });

  it('hides the always-allow checkbox when the session may not write rules, and renders the decision error', () => {
    renderDetail(
      {},
      {
        canAlwaysAllow: false,
        error: new HttpError('capability_error', 'already decided', 'illegal_transition'),
      },
    );
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByTestId('approval-decision-error').getAttribute('data-error-code')).toBe(
      'illegal_transition',
    );
  });

  it('a row with suspected credentials keeps Approve disabled until 「已核对凭据」, then sends it (decision 2026-10-09)', async () => {
    const { onApprove } = renderDetail({
      suspectedSecretValues: 2,
      suspectedSecretPaths: ['token', 'apiKey'],
    });
    expect(screen.getByTestId('credential-review-warning').textContent).toContain(
      '含 2 处疑似凭据',
    );
    // Names the fields, so the question is answerable where a value shows as [redacted].
    expect(screen.getByTestId('credential-review-paths').textContent).toBe('tokenapiKey');
    const approve = screen.getByTestId('approval-approve') as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    // Batch 11a: said on the page, not only on hover.
    expect(screen.getByTestId('approval-still-needed').textContent).toBe(
      '还差：核对疑似凭据并勾选',
    );
    fireEvent.click(screen.getByTestId('credential-review-confirm'));
    fireEvent.click(approve);
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith({
        actionRequestId: 'ar-1',
        reason: undefined,
        alwaysAllow: false,
        credentialsReviewed: true,
      }),
    );
  });

  it('the kernel’s 400 credentials_review_required opens the confirmation instead of an error banner', () => {
    renderDetail(
      {},
      {
        error: new HttpError('capability_error', 'carries 1', 'credentials_review_required', {
          suspectedSecretValues: 1,
        }),
      },
    );
    expect(screen.getByTestId('credential-review').getAttribute('data-count')).toBe('1');
    expect(screen.queryByTestId('approval-decision-error')).toBeNull();
  });
});

describe('the new layout (batch 11a)', () => {
  it('parameters are a table: names and values, masked, with a string told apart from what it looks like', () => {
    renderDetail({
      params: {
        container: 'web-1',
        timeout: 30,
        asText: '30',
        empty: '',
        apiKey: 'sk-secret',
        env: { A: [1] },
      },
    });
    const cells = within(screen.getByTestId('approval-params'))
      .getAllByRole('row')
      .slice(1)
      .map((tr) =>
        within(tr)
          .getAllByRole('cell')
          .map((cell) => cell.textContent),
      );
    expect(cells.slice(0, 5)).toEqual([
      ['container', 'web-1'],
      ['timeout', '30'],
      ['asText', '"30"'],
      ['empty', '""'],
      ['apiKey', '[redacted]'],
    ]);
    expect(JSON.parse(cells[5]?.[1] ?? '')).toEqual({ A: [1] });
    expect(screen.getByTestId('approval-detail').textContent).not.toContain('sk-secret');
  });

  it('a parameter hides nothing: unseen characters are shown, and a long blank stretch is said in words', () => {
    renderDetail({
      params: {
        bidi: 'a\u202Eb',
        spaced: 'web-1 ',
        nested: { inner: 'x\u200By' },
        'na\u200Bme': 'v',
        lines: `first\n${'\n'.repeat(60)}  last`,
        wide: `first${'\u2800'.repeat(200)}last`,
        script: 'one\n\ntwo\n    three',
        both: `first${'\n'.repeat(6)}${'\u2800'.repeat(200)}last`,
      },
    });
    const shown = within(screen.getByTestId('approval-params'))
      .getAllByRole('row')
      .slice(1)
      .map((tr) =>
        within(tr)
          .getAllByRole('cell')
          .map((cell) => cell.textContent),
      );
    expect(shown[0]).toEqual(['bidi', 'a\\u{202E}b']);
    expect(shown[1]).toEqual(['spaced', '"web-1 "']);
    expect(shown[2]?.[1]).toContain('x\\u{200B}y');
    expect(shown[3]?.[0]).toBe('na\\u{200B}me');
    expect(shown[4]?.[1]).toBe('first\n（空了 60 行）\n  last');
    expect(shown[5]?.[1]).toBe(`${'first'}（空了 200 个字符）${'last'}`);
    expect(shown[6]?.[1]).toBe('one\n\ntwo\n    three');
    expect(shown[7]?.[1]).toBe('first\n（空了 5 行）\nlast');
  });

  it('says whose account runs it, whether that is connected, and that its requester may not approve it', () => {
    const { unmount } = renderDetail({
      onBehalfOfAccount: 'not_connected',
      requesterCanApprove: false,
    });
    expect(screen.getByTestId('approval-identity').textContent).toMatch(/Alice.*未连接/);
    expect(screen.getByTestId('approval-policy').parentElement?.textContent).toContain(
      '请求人不能自己批',
    );
    unmount();
    renderDetail({ onBehalfOfAccount: 'connected' });
    expect(screen.getByTestId('approval-identity').textContent).toMatch(/Alice.*已连接/);
    expect(screen.getByTestId('approval-policy').parentElement?.textContent).not.toContain(
      '请求人不能自己批',
    );
  });

  it('says what happens from the request, and what its own published definition says of it', () => {
    const { unmount } = renderDetail({}, { operation: { version: 2, text: '停掉再启动' } });
    expect(screen.getByTestId('approval-sentence').textContent).toBe(
      '在 docker-prod 上执行「docker container restart」，对象是 web-1。',
    );
    const said = screen.getByTestId('approval-operation-description').textContent;
    expect(said).toContain('停掉再启动');
    expect(said).toContain('v2');
    unmount();
    renderDetail();
    expect(screen.queryByTestId('approval-operation-description')).toBeNull();
  });

  it('a definition that is not the published one stays in view; the current one is a technical detail', () => {
    const { unmount } = renderDetail({
      blastRadius: 'high',
      publishedDefinition: { version: 3, requestIsCurrent: false },
    });
    const technical = () => screen.getByTestId('approval-technical');
    expect(technical().contains(screen.getByTestId('approval-definition'))).toBe(false);
    unmount();
    renderDetail({ blastRadius: 'high' });
    expect(technical().contains(screen.getByTestId('approval-definition'))).toBe(true);
  });

  it('high impact without a reason: the footer says so, and pressing 批准 goes to the reason', () => {
    const { onApprove } = renderDetail({ blastRadius: 'high' });
    expect(screen.getByTestId('approval-still-needed').textContent).toBe('还差：填写理由');
    fireEvent.click(screen.getByTestId('approval-approve'));
    expect(document.activeElement).toBe(screen.getByTestId('approval-reason'));
    expect(onApprove).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('approval-reason'), { target: { value: '演练过' } });
    expect(screen.queryByTestId('approval-still-needed')).toBeNull();
  });

  it('rejecting offers the common reasons, one press each, and takes one back', async () => {
    const { onReject } = renderDetail();
    fireEvent.click(screen.getByTestId('approval-reject'));
    const choice = () => screen.getByRole('button', { name: '先在演练环境试' });
    fireEvent.click(choice());
    expect(choice().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('approval-confirm-reason').textContent).toBe('先在演练环境试');
    fireEvent.click(choice());
    expect(screen.getByTestId('approval-confirm-reason').textContent).toBe('（无）');
    fireEvent.click(choice());
    fireEvent.click(screen.getByRole('button', { name: '确认拒绝' }));
    await waitFor(() =>
      expect(onReject).toHaveBeenCalledWith({ actionRequestId: 'ar-1', reason: '先在演练环境试' }),
    );
  });

  it('a reason the reader typed is not replaced by a common one', () => {
    renderDetail();
    fireEvent.change(screen.getByTestId('approval-reason'), { target: { value: '自己写的' } });
    fireEvent.click(screen.getByTestId('approval-reject'));
    expect(screen.queryByTestId('approval-quick-reasons')).toBeNull();
    expect(screen.getByTestId('approval-confirm-reason').textContent).toBe('自己写的');
  });
});

describe('GO19b: an operation step’s action says what its plan said of it', () => {
  const planned = { confirmedAt: '2026-10-20T00:01:00.000Z', settledSince: ['serial'] };
  const ofStep = (own: typeof planned | { confirmedAt: null; settledSince: string[] }) => ({
    params: { host: 'web-1', serial: '01AF' },
    fromGoalStep: {
      goalRunId: 'goal-1',
      statement: '给主站换证书',
      statementTruncated: false,
      stepKey: 'renew',
      planned: own,
    },
  });
  const said = () => screen.getByTestId('approval-planned').textContent;

  it('the plan was confirmed, which approved nothing; what it could not show is marked', () => {
    renderDetail(ofStep(planned), { callerPrincipalId: 'principal-b' });
    expect(said()).toMatch(/^请求人在 .+ 确认过含这一步的计划；确认计划不等于批准这个动作。$/);
    const marked = screen.getAllByTestId('approval-param-settled-since');
    expect(marked.map((mark) => mark.textContent)).toEqual([
      '取自前面步骤的结果，确认计划时还没有这个值',
    ]);
  });

  it('the requester reads it as their own', () => {
    renderDetail(ofStep(planned), { callerPrincipalId: 'principal-a' });
    expect(said()).toMatch(/^你在 .+ 确认过/);
  });

  it('no Worker waits for the answer: the goal does', () => {
    renderDetail({ ...ofStep(planned), awaitDecision: true }, { callerPrincipalId: 'principal-a' });
    expect(screen.getByTestId('approval-blocking').textContent).toMatch(/^目标停在这一步，/);
    fireEvent.click(screen.getByTestId('approval-reject'));
    const dialog = screen.getByRole('dialog').textContent ?? '';
    expect(dialog).toContain('拒绝后这个动作不会执行，目标停在这一步，由请求人决定怎么继续');
    expect(dialog).not.toContain('Worker');
  });

  it('nobody confirmed the plan: a scheduled task’s run, or a revision the platform adopted', () => {
    const unconfirmed = ofStep({ confirmedAt: null, settledSince: ['serial'] });
    const { unmount } = renderDetail(unconfirmed, { callerPrincipalId: 'principal-b' });
    expect(said()).toBe('这一步来自平台替请求人采用的修订，这一版计划没有人确认过。');
    expect(screen.getByTestId('approval-param-settled-since').textContent).toBe(
      '取自前面步骤的结果',
    );
    unmount();
    renderDetail({
      ...unconfirmed,
      fromTrigger: {
        triggerId: 'trigger-1',
        triggerName: '每日巡检',
        triggerRunId: 'trigger-run-1',
        chatId: 'chat-1',
      },
    });
    expect(said()).toBe('这一步来自定时任务的一次运行，这次的计划没有人确认过。');
  });
});

describe('where a request came from (legacy 1052, C-006 TR4)', () => {
  const fromGoalStep = {
    goalRunId: 'goal-1',
    statement: '巡检主站并汇报',
    statementTruncated: false,
    stepKey: 'check-site',
  };
  const fromTrigger = {
    triggerId: 'trigger-1',
    triggerName: '每日巡检',
    triggerRunId: 'trigger-run-1',
    chatId: 'chat-1',
  };

  it('names the goal step that made it and the scheduled task that started the goal; the requester opens both', () => {
    renderDetail({ fromGoalStep, fromTrigger }, { callerPrincipalId: 'principal-a' });
    const origin = screen.getByTestId('approval-origin');
    expect(origin.textContent).toContain('来自目标「巡检主站并汇报」的步骤');
    expect(within(origin).getByTestId('approval-from-step').textContent).toBe('check-site');
    // #1756 UX P3: the statement is read as text in body colour; opening the goal is a short
    // link of its own right after the step, so the quoted statement never reads as a link.
    const goal = within(origin).getByTestId('approval-from-goal');
    expect(goal.tagName).toBe('SPAN');
    expect(goal.className).toContain('approval-origin-goal');
    const open = within(origin).getByTestId('approval-from-goal-link');
    expect(open.tagName).toBe('A');
    expect(open.textContent).toBe('打开目标');
    expect(open.getAttribute('href')).toBe(hrefs.goal('goal-1'));
    const trigger = within(origin).getByTestId('approval-from-trigger');
    expect(trigger.textContent).toBe('定时任务「每日巡检」');
    expect(trigger.getAttribute('href')).toBe(hrefs.trigger('trigger-1'));
  });

  it('an approver who is neither the requester nor the owner reads the goal as text — never a link to a goal they cannot open (D-21)', () => {
    renderDetail({ fromGoalStep, fromTrigger }, { callerPrincipalId: 'principal-b' });
    const goal = screen.getByTestId('approval-from-goal');
    expect(goal.tagName).toBe('SPAN');
    expect(goal.textContent).toBe('「巡检主站并汇报」');
    expect(screen.queryByTestId('approval-from-goal-link')).toBeNull();
    expect(
      screen.getByTestId('approval-detail').querySelector(`a[href="${hrefs.goal('goal-1')}"]`),
    ).toBeNull();
    // The scheduled task is every approver's to open (operators see every one).
    expect(screen.getByTestId('approval-from-trigger').tagName).toBe('A');
  });

  it('the owner opens the goal of anyone’s step', () => {
    renderDetail({ fromGoalStep }, { callerPrincipalId: 'principal-b', callerIsOwner: true });
    expect(screen.getByTestId('approval-from-goal-link').getAttribute('href')).toBe(
      hrefs.goal('goal-1'),
    );
    expect(screen.queryByTestId('approval-from-trigger')).toBeNull();
  });

  it('a statement the kernel cut says so once: `…` where it was cut short, added where only its first line was kept', () => {
    renderDetail(
      { fromGoalStep: { ...fromGoalStep, statement: '巡检主站…', statementTruncated: true } },
      { callerPrincipalId: 'principal-b' },
    );
    expect(screen.getByTestId('approval-from-goal').textContent).toBe('「巡检主站…」');
    cleanup();
    renderDetail(
      { fromGoalStep: { ...fromGoalStep, statement: '巡检主站', statementTruncated: true } },
      { callerPrincipalId: 'principal-b' },
    );
    expect(screen.getByTestId('approval-from-goal').textContent).toBe('「巡检主站…」');
  });

  it('a request no goal step made has no origin line', () => {
    renderDetail({}, { callerPrincipalId: 'principal-a' });
    expect(screen.queryByTestId('approval-origin')).toBeNull();
  });
});
