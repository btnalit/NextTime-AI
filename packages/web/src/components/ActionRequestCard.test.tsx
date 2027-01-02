// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionCardData } from '../lib/action-card.js';
import { HttpError } from '../lib/http-client.js';
import { ActionRequestCard, type ActionRequestCardProps } from './ActionRequestCard.js';

// `globals: false` (vitest.base.ts) means `@testing-library/react`'s automatic afterEach cleanup
// never fires — every jsdom component test file in this package registers it itself.
afterEach(cleanup);

/**
 * ActionRequestCard.test.tsx (S6-A): the inline card on `ui/ApprovalCard`. The kit's own tests
 * (ui/ApprovalCard.test.tsx) cover the reason validation and button states; this file covers the
 * adapter — what of `ActionCardData` reaches the card, the two modes, the outcome line, the
 * stable e2e hooks (`.action-card`, `.action-card-status`) and the callback shapes.
 */

function baseCard(overrides: Partial<ActionCardData> = {}): ActionCardData {
  return {
    actionRequestId: 'ar-1',
    gatekeeperId: 'gk-1',
    title: 'docker container restart',
    description: 'Restart the web-1 container.',
    actionKindTag: 'docker.container_restart',
    actionKindLabel: 'docker container restart',
    resourceScope: 'web-1',
    blastRadius: 'medium',
    awaitDecision: false,
    status: 'pending_approval',
    isHolder: true,
    params: {},
    onBehalfOf: undefined,
    actorRuntime: undefined,
    policyDecision: undefined,
    parentWorkerRunId: undefined,
    requestedAt: undefined,
    executedAt: undefined,
    failedAt: undefined,
    publishedDefinition: { version: 2, requestIsCurrent: true },
    ...overrides,
  };
}

function renderCard(overrides: Partial<ActionRequestCardProps> = {}) {
  const props: ActionRequestCardProps = {
    card: baseCard(),
    error: null,
    onApprove: vi.fn(),
    onReject: vi.fn(),
    canAlwaysAllow: true,
    canDecide: true,
    ...overrides,
  };
  return { ...render(<ActionRequestCard {...props} />), props };
}

describe('ActionRequestCard', () => {
  it('no published version: no "总是允许", and the card says why (UX acceptance of #592)', () => {
    renderCard({
      card: baseCard({ publishedDefinition: { version: null, requestIsCurrent: false } }),
    });
    expect(screen.queryByRole('button', { name: /总是允许/ })).toBeNull();
    expect(screen.getByTestId('action-card-always-allow-unpublished').textContent).toMatch(/草稿/);
  });

  it('a request made under an older definition: no "总是允许", and the card names the version', () => {
    renderCard({
      card: baseCard({ publishedDefinition: { version: 3, requestIsCurrent: false } }),
    });
    expect(screen.queryByRole('button', { name: /总是允许/ })).toBeNull();
    expect(screen.getByTestId('action-card-always-allow-stale').textContent).toMatch(/v3/);
  });

  it('legacy 216 ①: a high-impact card, offered no "总是允许", still says which definition the request was made under', () => {
    const { unmount } = renderCard({ card: baseCard({ blastRadius: 'high' }) });
    expect(screen.queryByRole('button', { name: /总是允许/ })).toBeNull();
    expect(screen.getByTestId('action-card-definition').textContent).toMatch(/现在发布的 v2/);
    unmount();
    renderCard({
      card: baseCard({
        blastRadius: 'high',
        publishedDefinition: { version: 3, requestIsCurrent: false },
      }),
    });
    expect(screen.queryByTestId('action-card-always-allow-stale')).toBeNull();
    expect(screen.getByTestId('action-card-definition').textContent).toContain('按旧定义发起');
  });

  it('legacy 216 ②: an older request names its own definition — the version published with it, or that none was', () => {
    const digest = `sha256:${'0123456789ab'.repeat(5)}abcd`;
    const { unmount } = renderCard({
      card: baseCard({
        blastRadius: 'high',
        publishedDefinition: {
          version: 3,
          requestIsCurrent: false,
          requestDigest: digest,
          requestVersion: 2,
        },
      }),
    });
    const line = screen.getByTestId('action-card-definition').textContent ?? '';
    expect(line).toContain('按 v2 的定义');
    expect(line).toContain(digest.slice(0, 19));
    expect(line).not.toContain(digest);
    expect(line).toMatch(/门上现在发布的是\s*v3/);
    unmount();

    renderCard({
      card: baseCard({
        blastRadius: 'high',
        publishedDefinition: {
          version: 3,
          requestIsCurrent: false,
          requestDigest: digest,
          requestVersion: null,
        },
      }),
    });
    const draft = screen.getByTestId('action-card-definition').textContent ?? '';
    expect(draft).toContain('按一份未发布过的定义（比如草稿，');
    expect(draft).not.toContain('比如按草稿发起');
    expect(draft).toContain('现在发布的 v3 不同');
  });

  it('legacy 216 ②: the always-allow hint names the definition too', () => {
    renderCard({
      card: baseCard({
        publishedDefinition: {
          version: 3,
          requestIsCurrent: false,
          requestDigest: `sha256:${'ab'.repeat(32)}`,
          requestVersion: 2,
        },
      }),
    });
    const hint = screen.getByTestId('action-card-always-allow-stale').textContent ?? '';
    expect(hint).toContain('这条请求是按 v2 的定义');
    expect(hint).toContain('不能选「总是允许」');
  });

  it('legacy 216 ②: nothing published now, but the request names the version its definition was published as', () => {
    renderCard({
      card: baseCard({
        blastRadius: 'high',
        publishedDefinition: {
          version: null,
          requestIsCurrent: false,
          requestDigest: `sha256:${'cd'.repeat(32)}`,
          requestVersion: 4,
        },
      }),
    });
    const line = screen.getByTestId('action-card-definition').textContent ?? '';
    expect(line).toContain('按 v4 的定义');
    expect(line).toContain('门上现在没有已发布的定义');
  });

  it('legacy 216 ①: when the always-allow hint already names the old version, no second line repeats it', () => {
    renderCard({
      card: baseCard({ publishedDefinition: { version: 3, requestIsCurrent: false } }),
    });
    expect(screen.getByTestId('action-card-always-allow-stale')).toBeTruthy();
    expect(screen.queryByTestId('action-card-definition')).toBeNull();
  });

  it('nothing read about the definition yet: no "总是允许", decisions stay', () => {
    renderCard({ card: baseCard({ publishedDefinition: undefined }) });
    expect(screen.queryByRole('button', { name: /总是允许/ })).toBeNull();
    expect(screen.getByRole('button', { name: /批准/ })).toBeTruthy();
  });

  it('the reader’s own request that may not be self-decided: no decision buttons, says who decides', () => {
    renderCard({
      card: baseCard({ onBehalfOf: 'me', requesterCanApprove: false }),
      callerPrincipalId: 'me',
    });
    expect(screen.queryByRole('button', { name: /批准|拒绝|总是允许/ })).toBeNull();
    expect(screen.getByTestId('action-card-own-request').textContent).toMatch(/另一位有审批权的人/);
  });

  it('legacy 513: a pending card whose requester has not connected their account on the gate says so; a decided one, or a connected account, says nothing', () => {
    renderCard({
      card: baseCard({ onBehalfOf: 'principal-a', onBehalfOfAccount: 'not_connected' }),
      callerPrincipalId: 'principal-b',
    });
    expect(screen.getByTestId('action-card-requester-account').textContent).toMatch(
      /申请人还没有在这个门上连接自己的账户/,
    );
    cleanup();
    renderCard({
      card: baseCard({ onBehalfOf: 'me', onBehalfOfAccount: 'not_connected' }),
      callerPrincipalId: 'me',
    });
    expect(screen.getByTestId('action-card-requester-account').textContent).toMatch(/^你还没有/);
    cleanup();
    renderCard({ card: baseCard({ onBehalfOfAccount: 'connected' }) });
    expect(screen.queryByTestId('action-card-requester-account')).toBeNull();
    cleanup();
    renderCard({ card: baseCard({ onBehalfOfAccount: 'not_connected', status: 'executed' }) });
    expect(screen.queryByTestId('action-card-requester-account')).toBeNull();
  });

  it('renders the shared card — kind, target, blast radius, description, decision buttons and the approvals link — for a holder-pending card', () => {
    renderCard();
    expect(screen.getByTestId('action-request-card')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'docker.container_restart' })).toBeTruthy();
    expect(screen.getByTestId('approval-target').textContent).toBe('web-1');
    expect(screen.getByTestId('approval-blast-radius').getAttribute('data-status')).toBe('medium');
    expect(screen.getByText('Restart the web-1 container.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /批准/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /拒绝/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /总是允许/ })).toBeTruthy();
    expect(screen.getByTestId('approval-open-page').getAttribute('href')).toBe(
      '#/work/approvals/ar-1',
    );
    // The stable e2e hooks: `.action-card` wraps, `.action-card-status` carries the raw status.
    expect(document.querySelector('.action-card')).toBeTruthy();
    const chip = document.querySelector('.action-card-status');
    expect(chip?.getAttribute('data-status')).toBe('pending_approval');
    expect(screen.getByTestId('action-outcome').textContent).toContain('待审批');
  });

  it('renders a status-only line with no buttons when isHolder is false', () => {
    renderCard({ card: baseCard({ isHolder: false }) });
    expect(screen.queryByRole('button', { name: /批准/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /拒绝/ })).toBeNull();
    expect(screen.queryByTestId('action-request-card')).toBeNull();
    expect(document.querySelector('.action-card-status-only')).toBeTruthy();
    expect(document.querySelector('.action-card-status')?.getAttribute('data-status')).toBe(
      'pending_approval',
    );
    // C-017: whom it waits for is one step away, among the reader's own requests.
    const { actionRequestId } = baseCard();
    expect(screen.getByTestId('action-card-follow').getAttribute('href')).toBe(
      `#/work/approvals/mine/${actionRequestId}`,
    );
  });

  it('goes read-only and shows the outcome line once status is no longer pending_approval', () => {
    renderCard({ card: baseCard({ status: 'executed' }) });
    expect(screen.queryByRole('button', { name: /批准/ })).toBeNull();
    expect(screen.queryByTestId('approval-reason')).toBeNull();
    expect(document.querySelector('.action-card-status')?.getAttribute('data-status')).toBe(
      'executed',
    );
    expect(screen.getByTestId('action-outcome').textContent).toContain('已执行');
    // The deep link stays available on a decided card, once it is opened (batch 11a).
    fireEvent.click(screen.getByRole('button', { name: /^查看/ }));
    expect(screen.getByTestId('approval-open-page')).toBeTruthy();
  });

  it('reads 已拒绝', () => {
    renderCard({ card: baseCard({ status: 'rejected' }) });
    expect(screen.getByTestId('action-outcome').textContent).toContain('已拒绝');
  });

  it('batch 11a: decided, it is one line that says who, what, when and why; 查看 opens the card as it was', () => {
    renderCard({
      card: baseCard({ status: 'rejected', params: { container: 'web-1' } }),
      decision: {
        decidedBy: 'p-2',
        name: '许一然',
        decidedAt: '2026-09-03T00:05:00.000Z',
        reason: '先在演练环境试',
      },
    });
    expect(screen.getByTestId('action-card-decided').textContent).toContain(
      '许一然 拒绝了「docker container restart web-1」：先在演练环境试',
    );
    expect(screen.queryByTestId('action-request-card')).toBeNull();
    const toggle = screen.getByTestId('action-card-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const card = screen.getByTestId('action-request-card');
    expect(card.textContent).toContain('Restart the web-1 container.');
    expect(within(card).getByTestId('action-card-decision').textContent).toContain(
      '先在演练环境试',
    );
    expect(document.querySelectorAll('.action-card-status')).toHaveLength(1);
    fireEvent.click(toggle);
    expect(screen.queryByTestId('action-request-card')).toBeNull();
  });

  it('batch 11a: an approved action that then failed still reads as approved; an expired one names nobody', () => {
    const decision = { decidedBy: 'p-2', name: '陈默', decidedAt: null, reason: null };
    const { unmount } = renderCard({ card: baseCard({ status: 'failed' }), decision });
    expect(screen.getByTestId('action-card-decided').textContent).toContain('陈默 批准了「');
    unmount();
    renderCard({ card: baseCard({ status: 'expired' }) });
    const line = screen.getByTestId('action-card-decided').textContent;
    expect(line).toContain('「docker container restart web-1」');
    expect(line).not.toMatch(/批准了|拒绝了/);
  });

  it('batch 11a: approved, but the 「总是允许」 rule refused: the confirm and its error stay', async () => {
    const onApprove = vi.fn(async () => {
      rerender(<ActionRequestCard {...props} card={baseCard({ status: 'approved' })} />);
      throw new HttpError('capability_error', 'no rule', 'version_changed');
    });
    const { rerender, props } = renderCard({ onApprove });
    fireEvent.click(screen.getByRole('button', { name: /总是允许/ }));
    const confirm = screen.getByTestId('action-card-always-allow-confirm');
    fireEvent.click(within(confirm).getByRole('button', { name: '批准并总是允许' }));
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        within(screen.getByTestId('action-card-always-allow-confirm')).getByRole('alert'),
      ).toBeTruthy(),
    );
    expect(screen.getByTestId('action-request-card')).toBeTruthy();
  });

  it('batch 11a: approved, then taken back before it ran: the line does not say it was approved', () => {
    renderCard({
      card: baseCard({ status: 'withdrawn' }),
      decision: { decidedBy: 'p-2', name: '陈默', decidedAt: null, reason: null },
    });
    const line = screen.getByTestId('action-card-decided');
    expect(line.textContent).not.toMatch(/批准了|拒绝了/);
    expect(line.querySelector('.decided-line-lapsed')).not.toBeNull();
  });

  it('batch 11a: a decision whose error is still to be read keeps the card open', () => {
    renderCard({
      card: baseCard({ status: 'approved' }),
      error: new HttpError('capability_error', 'no rule', 'version_changed'),
    });
    expect(screen.getByTestId('action-request-card')).toBeTruthy();
  });

  it('applies the blocking style and notice when awaitDecision is true and still pending', () => {
    renderCard({ card: baseCard({ awaitDecision: true }) });
    expect(document.querySelector('.action-card-blocking')).toBeTruthy();
    expect(screen.getByText('等待你的决定，Worker 已阻塞。')).toBeTruthy();
    expect(screen.queryByTestId('action-card-planned')).toBeNull();
  });

  it('GO19b: an operation step’s action says what was confirmed, and that the goal waits, not a Worker', () => {
    renderCard({
      card: baseCard({
        awaitDecision: true,
        fromGoalStep: {
          goalRunId: 'goal-1',
          statement: '给主站换证书',
          statementTruncated: false,
          stepKey: 'renew',
          planned: { confirmedAt: '2026-10-20T00:01:00.000Z', settledSince: [] },
        },
      }),
    });
    expect(screen.getByTestId('action-card-planned').textContent).toContain(
      '确认计划不等于批准这个动作',
    );
    expect(screen.getByText('等待你的决定，目标停在这一步。')).toBeTruthy();
  });

  it('calls onApprove with the trimmed reason and alwaysAllow: false', async () => {
    const { props } = renderCard();
    fireEvent.change(screen.getByTestId('approval-reason'), {
      target: { value: '  routine restart  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    await waitFor(() =>
      expect(props.onApprove).toHaveBeenCalledWith('ar-1', {
        reason: 'routine restart',
        alwaysAllow: false,
      }),
    );
  });

  it('"Always allow" confirms the rule’s real scope first, then approves with alwaysAllow: true (R-20 / D-15)', async () => {
    const { props } = renderCard();
    fireEvent.click(screen.getByRole('button', { name: /总是允许/ }));
    const confirm = await screen.findByTestId('action-card-always-allow-confirm');
    expect(props.onApprove).not.toHaveBeenCalled();
    expect(confirm.textContent).toContain('此门');
    expect(confirm.textContent).toContain('其他门上的同名动作不受影响');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() =>
      expect(props.onApprove).toHaveBeenCalledWith('ar-1', {
        reason: undefined,
        alwaysAllow: true,
      }),
    );
  });

  it('offers no "Always allow" when the card’s gate is unknown — the rule is keyed by gate', () => {
    renderCard({ card: baseCard({ gatekeeperId: '' }) });
    expect(screen.queryByRole('button', { name: /总是允许/ })).toBeNull();
  });

  it('requires a reason to approve a high blast radius and never offers "Always allow" for it (I8)', async () => {
    const { props } = renderCard({ card: baseCard({ blastRadius: 'high' }) });
    expect(screen.queryByRole('button', { name: /总是允许/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    await screen.findByRole('alert');
    expect(props.onApprove).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('approval-reason'), {
      target: { value: 'incident 42, approved by on-call' },
    });
    fireEvent.click(screen.getByRole('button', { name: /批准/ }));
    await waitFor(() =>
      expect(props.onApprove).toHaveBeenCalledWith('ar-1', {
        reason: 'incident 42, approved by on-call',
        alwaysAllow: false,
      }),
    );
  });

  it('hides "Always allow" when the session may not write auto-approval rules', () => {
    renderCard({ canAlwaysAllow: false });
    expect(screen.queryByRole('button', { name: /总是允许/ })).toBeNull();
    expect(screen.getByRole('button', { name: /批准/ })).toBeTruthy();
  });

  it('calls onReject with the trimmed reason, or undefined when blank', async () => {
    const { props } = renderCard();
    fireEvent.click(screen.getByRole('button', { name: /拒绝/ }));
    await waitFor(() => expect(props.onReject).toHaveBeenCalledWith('ar-1', undefined));

    fireEvent.change(screen.getByTestId('approval-reason'), {
      target: { value: '  not needed  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: /拒绝/ }));
    await waitFor(() => expect(props.onReject).toHaveBeenLastCalledWith('ar-1', 'not needed'));
  });

  it('renders the decision error with its wire code', () => {
    renderCard({
      error: new HttpError(
        'capability_error',
        'I8: high blast radius cannot be auto-approved',
        'invalid_params',
      ),
    });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('high blast radius');
    expect(alert.getAttribute('data-error-code')).toBe('invalid_params');
  });

  it('redacts sensitive-looking parameters', () => {
    renderCard({
      card: baseCard({ params: { container: 'web-1', apiKey: 'sk-secret-value' } }),
    });
    const params = screen.getByTestId('approval-params');
    expect(within(params).getByRole('row', { name: 'container web-1' })).toBeTruthy();
    expect(within(params).getByRole('row', { name: 'apiKey [redacted]' })).toBeTruthy();
    expect(screen.getByTestId('action-request-card').textContent).not.toContain('sk-secret-value');
  });

  it('legacy 1242: a request without parameters says so and can be approved', () => {
    const { props } = renderCard({ card: baseCard({ params: {} }) });
    expect(screen.getByTestId('action-card-params').textContent).toContain('没有参数。');
    fireEvent.click(screen.getByTestId('approval-approve'));
    expect(props.onApprove).toHaveBeenCalledTimes(1);
  });

  it('legacy 1242: unread parameters turn 批准 and 总是允许 off, not 拒绝', () => {
    const { props } = renderCard({ card: baseCard({ params: undefined }) });
    fireEvent.click(screen.getByTestId('approval-approve'));
    fireEvent.click(screen.getByTestId('approval-always-allow'));
    expect(props.onApprove).not.toHaveBeenCalled();
    expect(screen.queryByTestId('action-card-always-allow-confirm')).toBeNull();
    fireEvent.click(screen.getByTestId('approval-reject'));
    expect(props.onReject).toHaveBeenCalledTimes(1);
  });

  it('legacy 1242: says nothing of unread parameters to a reader who may not decide', () => {
    renderCard({ card: baseCard({ params: undefined }), canDecide: false });
    expect(screen.queryByTestId('action-card-params')).toBeNull();
  });

  it('legacy 1242: shows the parameters as the approvals page does, whole', () => {
    renderCard({
      card: baseCard({
        params: {
          command: `first${'\n'.repeat(61)}  last`,
          wide: `first${' '.repeat(4000)}last`,
          count: '30',
          'na\u200Bme': 'a\u202Eb',
        },
      }),
    });
    const cells = within(screen.getByTestId('approval-params'))
      .getAllByRole('cell')
      .map((cell) => cell.textContent);
    expect(cells).toEqual([
      'command',
      'first\n（空了 60 行）\n  last',
      'wide',
      `${'first'}（空了 4000 个字符）${'last'}`,
      'count',
      '"30"',
      'na\\u{200B}me',
      'a\\u{202E}b',
    ]);
    // Never in a box that scrolls on its own.
    expect(screen.getByTestId('action-request-card').querySelector('.code-block')).toBeNull();
  });

  it('shows on-behalf-of and policy when the row carries them', () => {
    renderCard({
      card: baseCard({ onBehalfOf: 'principal-9', policyDecision: 'require_approval' }),
    });
    expect(screen.getByTestId('approval-on-behalf-of').getAttribute('data-ref-id')).toBe(
      'principal-9',
    );
    // #541 review R3: the chat's inline approval card shows the decision's label, not its raw value.
    expect(screen.getByTestId('approval-policy').textContent).toBe('策略要求人工审批');
    expect(screen.getByTestId('approval-policy').textContent).not.toContain('require_approval');
    // Legacy sweep (console batch, 2026-10-16): nor as a tooltip.
    expect(screen.getByTestId('approval-policy').querySelector('[title]')).toBeNull();
  });

  it('a card carrying a suspected-credential count sends the approver to the approvals page (decision 2026-10-09)', () => {
    renderCard({ card: baseCard({ suspectedSecretValues: 1 }) });
    expect(screen.getByTestId('approval-credential-review').textContent).toContain('含 1 处');
    expect(screen.queryByTestId('approval-approve')).toBeNull();
    expect(screen.getByTestId('approval-review-on-page').getAttribute('href')).toContain('ar-1');
  });

  it('a field the card hides is one the kernel counted: apiKey0 shows [redacted], and the card offers only the approvals page', () => {
    renderCard({
      card: baseCard({
        params: { apiKey0: 'abcdefghijklmnopqrstuvwxyz0123', maxTokens: 4096 },
        suspectedSecretValues: 1,
      }),
    });
    const params = within(screen.getByTestId('approval-params'));
    expect(params.getByRole('row', { name: 'apiKey0 [redacted]' })).toBeTruthy();
    expect(params.getByRole('row', { name: 'maxTokens 4096' })).toBeTruthy();
    expect(screen.getByTestId('approval-credential-review').textContent).toContain('含 1 处');
    expect(screen.queryByTestId('approval-approve')).toBeNull();
    expect(screen.queryByTestId('approval-always-allow')).toBeNull();
    expect(screen.getByTestId('approval-reject')).toBeTruthy();
    expect(screen.getByTestId('approval-review-on-page')).toBeTruthy();
  });

  it('a card that did not know the count learns it from the kernel’s 400 and points to the page instead of showing an error', () => {
    renderCard({
      error: new HttpError(
        'capability_error',
        'carries 3 suspected',
        'credentials_review_required',
        {
          subject: 'action_request',
          suspectedSecretValues: 3,
        },
      ),
    });
    expect(screen.getByTestId('approval-credential-review').textContent).toContain('含 3 处');
    expect(screen.queryByTestId('approval-approve')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('ActionRequestCard for a reader who may not decide (#541 review M3)', () => {
  it('shows the request and who decides, with no approve/reject button and no approvals-page link', () => {
    renderCard({ canDecide: false });
    expect(screen.getByTestId('action-card-awaits-approver').textContent).toContain(
      '运维或工作区所有者',
    );
    expect(screen.queryByRole('button', { name: /批准|拒绝|总是允许/ })).toBeNull();
    expect(screen.queryByTestId('approval-open-page')).toBeNull();
  });

  it('design review P1-9: copies a one-line reminder with the link, for whoever decides', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderCard({ canDecide: false });
    const notice = screen.getByTestId('action-card-awaits-approver');
    fireEvent.click(within(notice).getByRole('button', { name: '复制催办消息' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0]?.[0] ?? '';
    expect(text).toMatch(/^请帮我审批一个动作：/);
    expect(text).toContain('#/work/approvals/');
    expect(await within(notice).findByText('已复制')).toBeTruthy();
  });
});
