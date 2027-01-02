// @vitest-environment jsdom
import type { StepApprovalDetailWire, StepApprovalWire } from '@nexttime/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionsProvider } from '../../hooks/usePermissions.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { CheckpointCard, type CheckpointCardProps } from './CheckpointCard.js';
import { stepApprovalCard } from './checkpoint-fixtures.test-helpers.js';

afterEach(cleanup);

type Decide = (params: Record<string, unknown>) => { stepApproval: StepApprovalWire };

/** A kernel holding one card: `card.now` is what the next read gives. */
function kernel(first: StepApprovalDetailWire, decide?: Decide) {
  const card = { now: first };
  const calls: { name: string; params: Record<string, unknown> }[] = [];
  const http = {
    call: vi.fn(async (name: string, params: Record<string, unknown> = {}) => {
      calls.push({ name, params });
      if (name === 'get_step_approval') return card.now;
      if (name === 'decide_step_approval' && decide) return { changed: true, ...decide(params) };
      throw new Error(`unscripted ${name}`);
    }) as unknown as CapabilityCaller['call'],
  } satisfies CapabilityCaller;
  const decisions = () => calls.filter((call) => call.name === 'decide_step_approval');
  return { card, http, decisions };
}

function show(http: CapabilityCaller, props: Partial<CheckpointCardProps> = {}) {
  const onDecided = vi.fn();
  const onStale = vi.fn();
  const element = (over: Partial<CheckpointCardProps> = {}) => (
    <PermissionsProvider>
      <CheckpointCard
        http={http}
        stepApprovalId="cp-1"
        readerId="p-ada"
        onDecided={onDecided}
        onStale={onStale}
        {...props}
        {...over}
      />
    </PermissionsProvider>
  );
  const view = render(element());
  return {
    onDecided,
    onStale,
    update: (over: Partial<CheckpointCardProps>) => view.rerender(element(over)),
  };
}

const settled = (over: Partial<StepApprovalDetailWire>) =>
  stepApprovalCard({
    mayDecide: false,
    deciderCount: null,
    settledAt: '2026-12-01T07:00:00Z',
    decidedBy: { id: 'p-ada', displayName: 'Ada' },
    // It lets nothing more happen, so it is another card by its digest.
    following: null,
    cardDigest: 'sha256:settled',
    ...over,
  });

const reasonBox = () => screen.getByTestId('checkpoint-reason') as HTMLTextAreaElement;

describe('CheckpointCard (GO19a-2)', () => {
  it('shows what is asked, by whom, whose goal, who decides and until when — and what the reader is not shown', async () => {
    const { http } = kernel(stepApprovalCard());
    show(http);
    const card = await screen.findByTestId('checkpoint-card');
    expect(screen.getByTestId('checkpoint-prompt').textContent).toBe(
      '三台都换吗？\n先看过检查结果再答。',
    );
    expect(card.textContent).toContain('问题由智能体写');
    const facts = screen.getByTestId('checkpoint-facts').textContent;
    expect(facts).toContain('换三台的证书');
    expect(facts).toContain('Lin');
    expect(facts).toContain('请求人以外、能审批门「cert-gate」动作的人，现在有 2 人');
    expect(facts).toContain('过期不算同意');
    expect(screen.getByTestId('checkpoint-upstream-hidden').textContent).toContain(
      `先问${'请求人'} ${'Lin'}`,
    );
    // Its goal is not the reader's to open.
    expect(screen.queryByTestId('checkpoint-goal-link')).toBeNull();
    // A checkpoint approves no action: the words of one are not on its buttons.
    const buttons = screen.getByTestId('checkpoint-answers').textContent ?? '';
    expect(buttons).toBe('同意继续不同意，停在这里');
  });

  it('for a reader of the goal, shows what the steps before it handed back, secrets masked, and links the goal', async () => {
    const { http } = kernel(
      stepApprovalCard({
        goalRunId: 'g-1',
        upstream: [
          { stepKey: 'check', output: { summary: '三台都能换', api_token: 'should-not-show' } },
          { stepKey: 'long', output: { cutShort: true, json: '{"rows":[1,2' } },
          { stepKey: 'none', output: null },
        ],
      }),
    );
    show(http);
    const upstream = await screen.findByTestId('checkpoint-upstream');
    expect(upstream.textContent).toContain('三台都能换');
    expect(upstream.textContent).not.toContain('should-not-show');
    expect(upstream.textContent).toContain('太长，这里只有开头');
    // As the JSON it is the start of, not as a quoted string.
    expect(upstream.textContent).toContain('{"rows":[1,2');
    expect(upstream.textContent).toContain('步骤 none 没有交回结果');
    expect(screen.getByTestId('checkpoint-goal-link').getAttribute('href')).toBe(
      '#/work/goals/g-1',
    );
  });

  it('agreeing sends the digest of the card that was read, and says so', async () => {
    const { card, http, decisions } = kernel(stepApprovalCard(), () => {
      card.now = settled({ status: 'approved' });
      return { stepApproval: card.now };
    });
    const { onDecided } = show(http);
    fireEvent.click(await screen.findByTestId('checkpoint-approve'));
    const dialog = await screen.findByTestId('checkpoint-approve-confirm');
    expect(dialog.textContent).toContain('不批准任何动作');
    // The dialog lies over the question on the card.
    expect(within(dialog).getByTestId('checkpoint-confirm-prompt').textContent).toBe(
      '三台都换吗？ 先看过检查结果再答。',
    );
    fireEvent.click(await screen.findByRole('button', { name: '同意继续', hidden: false }));
    await waitFor(() => expect(onDecided).toHaveBeenCalledTimes(1));
    expect(decisions().map((call) => call.params)).toEqual([
      { stepApprovalId: 'cp-1', decision: 'approve', cardDigest: 'sha256:one' },
    ]);
    expect(screen.getByTestId('checkpoint-note').textContent).toBe('你的回答已经记下。');
    expect(screen.getByTestId('checkpoint-outcome').textContent).toMatch(/^你同意继续 · /);
    expect(screen.queryByTestId('checkpoint-answers')).toBeNull();
  });

  it('GO19b: shows the actions that wait for the answer, whether anyone is asked again, and the values nobody sees yet', async () => {
    const { http } = kernel(
      stepApprovalCard({
        following: {
          actions: [
            {
              stepKey: 'renew',
              gatekeeperId: 'gate-1',
              gatekeeperName: 'cert-gate',
              operationName: 'cert.renew',
              afterOthers: false,
              paramsCutShort: null,
              params: { host: 'web-1', token: 'should-not-show' },
              bindings: [
                { to: 'host', from: 'scan', path: 'hosts[0]', value: 'known' },
                { to: 'serial', from: 'scan', path: 'serial', value: 'later' },
                { to: 'zone', from: 'scan', path: 'zone', value: 'unread' },
              ],
              asks: 'nobody',
            },
            {
              stepKey: 'reload',
              gatekeeperId: 'gate-1',
              gatekeeperName: 'cert-gate',
              operationName: 'web.reload',
              afterOthers: true,
              params: {},
              paramsCutShort: null,
              bindings: [],
              asks: 'approval',
            },
            {
              stepKey: 'push',
              gatekeeperId: 'gate-1',
              gatekeeperName: 'cert-gate',
              operationName: 'web.push',
              afterOthers: true,
              params: {},
              paramsCutShort: '{"body":"a long text, cut he…',
              bindings: [],
              asks: 'approval',
            },
          ],
          elsewhere: 1,
        },
      }),
    );
    show(http);
    const [renew, reload, push] = await screen.findAllByTestId('checkpoint-following-action');
    expect(renew?.dataset.asks).toBe('nobody');
    expect(renew?.textContent).toContain('直接执行，不再问人');
    expect(renew?.textContent).toContain('web-1');
    expect(renew?.textContent).not.toContain('should-not-show');
    expect(
      within(renew as HTMLElement)
        .getAllByTestId('checkpoint-following-binding')
        .map((line) => line.textContent),
    ).toEqual([
      '参数 host 取自步骤 scan 交回的 hosts[0]',
      '参数 serial 取自步骤 scan 交回的 serial：执行时才知道，现在看不到',
      '参数 zone 取自步骤 scan 交回的 zone：这个检查点后面要取的值太多，这里没有读，不知道取不取得到',
    ]);
    expect(reload?.textContent).toContain('执行前还要单独审批');
    expect(reload?.textContent).toContain('不带参数');
    expect(reload?.textContent).toContain('前面还有别的步骤');
    expect(renew?.textContent).not.toContain('前面还有别的步骤');
    const cut = within(push as HTMLElement).getByTestId('checkpoint-following-params-cut');
    expect(cut.textContent).toBe(
      '参数太长，这里只有开头；其余的先问请求人。{"body":"a long text, cut he…',
    );
    expect(push?.textContent).not.toContain('不带参数');
    expect(screen.getByTestId('checkpoint-following-elsewhere').textContent).toBe(
      '后面还有 1 个动作在你不能审批的门上，这里不写是什么，执行前还问不问人也不写；要了解，先问请求人 Lin。',
    );
    // Said by the buttons, and again in the dialog that covers the card.
    const last = '「cert.renew（cert-gate）」按现在的规则不需要审批：同意之后会直接执行，不再问人';
    expect(screen.getByTestId('checkpoint-agreeing').textContent).toContain(last);
    fireEvent.click(screen.getByTestId('checkpoint-approve'));
    const dialog = await screen.findByTestId('checkpoint-approve-confirm');
    expect(dialog.querySelector('[data-tone="warn"]')?.textContent).toBe(last);
    expect(dialog.textContent).toContain(
      '「web.reload（cert-gate）」、「web.push（cert-gate）」执行时还要单独审批',
    );
    expect(dialog.textContent).toContain('另有 1 个动作在你不能审批的门上，执行前还问不问人');
  });

  it('disagreeing needs a reason; one that is dropped does not come back', async () => {
    const { http, decisions } = kernel(stepApprovalCard(), () => ({
      stepApproval: settled({ status: 'rejected', rejectReason: '第三台在用' }),
    }));
    show(http);
    fireEvent.click(await screen.findByTestId('checkpoint-reject'));
    const dialog = await screen.findByTestId('checkpoint-reject-confirm');
    const confirm = () =>
      Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent === '不同意，停在这里',
      ) as HTMLButtonElement;
    expect(confirm().disabled).toBe(true);
    expect(screen.getByTestId('checkpoint-missing').textContent).toContain('填写理由');
    fireEvent.change(reasonBox(), { target: { value: '先不换' } });
    expect(confirm().disabled).toBe(false);
    fireEvent.click(within(dialog).getByTestId('confirm-cancel'));
    fireEvent.click(await screen.findByRole('button', { name: /放弃/ }));
    await waitFor(() => expect(screen.queryByTestId('checkpoint-reject-confirm')).toBeNull());
    // Neither under the same answer nor under the other one.
    fireEvent.click(screen.getByTestId('checkpoint-approve'));
    await screen.findByTestId('checkpoint-approve-confirm');
    expect(reasonBox().value).toBe('');
    expect(decisions()).toEqual([]);
  });

  it('a card that changed meanwhile is read again, not answered again: the reason stays, the new digest goes with the next answer', async () => {
    let refusals = 1;
    const { card, http, decisions } = kernel(stepApprovalCard(), () => {
      if (refusals-- > 0) {
        card.now = stepApprovalCard({ prompt: '只换两台，行吗？', cardDigest: 'sha256:two' });
        throw new HttpError('capability_error', 'moved', 'card_changed');
      }
      card.now = settled({ status: 'rejected', rejectReason: '第三台在用' });
      return { stepApproval: card.now };
    });
    const { onDecided, onStale } = show(http);
    const reject = async () => {
      fireEvent.click(await screen.findByTestId('checkpoint-reject'));
      return screen.findByTestId('checkpoint-reject-confirm');
    };
    const press = (dialog: HTMLElement) =>
      fireEvent.click(
        Array.from(dialog.querySelectorAll('button')).find(
          (button) => button.textContent === '不同意，停在这里',
        ) as HTMLButtonElement,
      );
    let dialog = await reject();
    fireEvent.change(reasonBox(), { target: { value: '第三台在用' } });
    press(dialog);
    await waitFor(() =>
      expect(screen.getByTestId('checkpoint-note').textContent).toContain('你的回答没有保存'),
    );
    expect(screen.getByTestId('checkpoint-prompt').textContent).toBe('只换两台，行吗？');
    await waitFor(() => expect(screen.queryByTestId('checkpoint-reject-confirm')).toBeNull());
    expect(decisions()).toHaveLength(1);
    expect(onDecided).not.toHaveBeenCalled();
    expect(onStale).not.toHaveBeenCalled();

    dialog = await reject();
    expect(reasonBox().value).toBe('第三台在用');
    press(dialog);
    await waitFor(() => expect(onDecided).toHaveBeenCalledTimes(1));
    expect(decisions().map((call) => call.params.cardDigest)).toEqual(['sha256:one', 'sha256:two']);
  });

  it('the reason a changed card kept comes back once: dropped after that, it is gone', async () => {
    let refusals = 1;
    const { card, http } = kernel(stepApprovalCard(), () => {
      if (refusals-- > 0) {
        card.now = stepApprovalCard({ cardDigest: 'sha256:two' });
        throw new HttpError('capability_error', 'moved', 'card_changed');
      }
      throw new Error('answered twice');
    });
    show(http);
    const open = async () => {
      fireEvent.click(await screen.findByTestId('checkpoint-reject'));
      return screen.findByTestId('checkpoint-reject-confirm');
    };
    const drop = async (dialog: HTMLElement) => {
      fireEvent.click(within(dialog).getByTestId('confirm-cancel'));
      const sure = screen.queryByRole('button', { name: /放弃/ });
      if (sure) fireEvent.click(sure);
      await waitFor(() => expect(screen.queryByTestId('checkpoint-reject-confirm')).toBeNull());
    };
    let dialog = await open();
    fireEvent.change(reasonBox(), { target: { value: '第三台在用' } });
    fireEvent.click(
      Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent === '不同意，停在这里',
      ) as HTMLButtonElement,
    );
    await waitFor(() => expect(screen.queryByTestId('checkpoint-reject-confirm')).toBeNull());
    dialog = await open();
    expect(reasonBox().value).toBe('第三台在用');
    await drop(dialog);
    dialog = await open();
    expect(reasonBox().value).toBe('');
    fireEvent.change(reasonBox(), { target: { value: '又写了一句' } });
    await drop(dialog);
    await open();
    expect(reasonBox().value).toBe('');
  });

  it('shows the characters of the question that cannot be seen', async () => {
    const { http } = kernel(stepApprovalCard({ prompt: '三台都换吗？\u202e不换' }));
    show(http);
    const prompt = await screen.findByTestId('checkpoint-prompt');
    expect(prompt.textContent).not.toContain('\u202e');
    expect(prompt.textContent).toContain('202E');
  });

  it('one that no longer waits says so and shows what came of it', async () => {
    const { card, http } = kernel(stepApprovalCard(), () => {
      card.now = settled({
        status: 'approved',
        decidedBy: { id: 'p-bo', displayName: 'Bo' },
      });
      throw new HttpError('capability_error', 'settled', 'illegal_transition');
    });
    const { onDecided, onStale } = show(http);
    fireEvent.click(await screen.findByTestId('checkpoint-approve'));
    await screen.findByTestId('checkpoint-approve-confirm');
    fireEvent.click(screen.getByRole('button', { name: '同意继续' }));
    await waitFor(() => expect(onStale).toHaveBeenCalledTimes(1));
    expect(onDecided).not.toHaveBeenCalled();
    expect(screen.getByTestId('checkpoint-note').textContent).toContain('已经不在等决定了');
    expect(screen.getByTestId('checkpoint-outcome').textContent).toMatch(/^Bo 同意继续 · /);
    expect(screen.queryByTestId('checkpoint-answers')).toBeNull();
  });

  it('another refusal stays in the dialog, in words, with what was written', async () => {
    const { http } = kernel(stepApprovalCard(), () => {
      throw new HttpError('capability_error', 'refused', 'credentials_in_text');
    });
    show(http);
    fireEvent.click(await screen.findByTestId('checkpoint-reject'));
    const dialog = await screen.findByTestId('checkpoint-reject-confirm');
    fireEvent.change(reasonBox(), { target: { value: 'token=abc' } });
    fireEvent.click(
      Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent === '不同意，停在这里',
      ) as HTMLButtonElement,
    );
    await waitFor(() => expect(dialog.textContent).toContain('理由里有像凭据的写法'));
    expect(reasonBox().value).toBe('token=abc');
  });

  it('a push that changes the card under the reader says so; an open dialog still answers what it was opened on', async () => {
    const { card, http, decisions } = kernel(stepApprovalCard(), () => {
      throw new HttpError('capability_error', 'moved', 'card_changed');
    });
    const { update } = show(http, { refreshKey: 0 });
    fireEvent.click(await screen.findByTestId('checkpoint-approve'));
    await screen.findByTestId('checkpoint-approve-confirm');
    card.now = stepApprovalCard({ prompt: '只换两台，行吗？', cardDigest: 'sha256:two' });
    update({ refreshKey: 1 });
    await waitFor(() =>
      expect(screen.getByTestId('checkpoint-note').textContent).toContain('刚刚更新了'),
    );
    fireEvent.click(screen.getByRole('button', { name: '同意继续' }));
    await waitFor(() => expect(decisions()).toHaveLength(1));
    expect(decisions()[0]?.params.cardDigest).toBe('sha256:one');
    await act(async () => undefined);
  });

  it('GO19b: what it said of a change is gone once it is settled', async () => {
    const { card, http } = kernel(stepApprovalCard());
    const { update } = show(http, { refreshKey: 0 });
    await screen.findByTestId('checkpoint-card');
    card.now = stepApprovalCard({ cardDigest: 'sha256:two' });
    update({ refreshKey: 1 });
    await screen.findByTestId('checkpoint-note');
    card.now = settled({ status: 'approved', decidedBy: { id: 'p-bo', displayName: 'Bo' } });
    update({ refreshKey: 2 });
    await screen.findByTestId('checkpoint-outcome');
    expect(screen.queryByTestId('checkpoint-note')).toBeNull();
  });

  it.each([
    ['someone else gave the same answer', 'approved', { id: 'p-bo', displayName: 'Bo' }],
    ['the reader gave the other one elsewhere', 'rejected', { id: 'p-ada', displayName: 'Ada' }],
  ] as const)(
    '%s: the answer in the open dialog is not said to be recorded',
    async (_who, status, decidedBy) => {
      const { card, http } = kernel(stepApprovalCard());
      const { onDecided, onStale, update } = show(http, { refreshKey: 0 });
      fireEvent.click(await screen.findByTestId('checkpoint-approve'));
      await screen.findByTestId('checkpoint-approve-confirm');
      card.now = settled({ status, decidedBy });
      update({ refreshKey: 1 });
      await waitFor(() =>
        expect(screen.getByTestId('checkpoint-note').textContent).toContain('你的回答没有保存'),
      );
      expect(onStale).toHaveBeenCalledTimes(1);
      expect(onDecided).not.toHaveBeenCalled();
    },
  );

  it('someone else answering first, while the reader writes, says their answer was not taken', async () => {
    const { card, http, decisions } = kernel(stepApprovalCard());
    const { onStale, update } = show(http, { refreshKey: 0 });
    fireEvent.click(await screen.findByTestId('checkpoint-reject'));
    await screen.findByTestId('checkpoint-reject-confirm');
    fireEvent.change(reasonBox(), { target: { value: '第三台在用' } });
    card.now = settled({ status: 'approved', decidedBy: { id: 'p-bo', displayName: 'Bo' } });
    update({ refreshKey: 1 });
    await waitFor(() =>
      expect(screen.getByTestId('checkpoint-note').textContent).toContain('你的回答没有保存'),
    );
    expect(screen.queryByTestId('checkpoint-reject-confirm')).toBeNull();
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(decisions()).toEqual([]);
  });

  it('an answer that was taken and only its reply lost is said to be recorded', async () => {
    const { card, http } = kernel(stepApprovalCard({ prompt: '换'.repeat(200) }), () => {
      card.now = settled({ status: 'approved' });
      throw new TypeError('Failed to fetch');
    });
    const { onDecided, onStale, update } = show(http, { refreshKey: 0 });
    fireEvent.click(await screen.findByTestId('checkpoint-approve'));
    const dialog = await screen.findByTestId('checkpoint-approve-confirm');
    // Of a long question the dialog says that it goes on.
    expect(within(dialog).getByTestId('checkpoint-confirm-prompt').textContent).toMatch(
      /^换+…（后面还有，全文在卡片上）$/,
    );
    fireEvent.click(within(dialog).getByTestId('confirm-button'));
    await waitFor(() =>
      expect((within(dialog).getByTestId('confirm-button') as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(onDecided).not.toHaveBeenCalled();
    update({ refreshKey: 1 });
    await waitFor(() =>
      expect(screen.getByTestId('checkpoint-note').textContent).toBe('你的回答已经记下。'),
    );
    expect(screen.queryByTestId('checkpoint-approve-confirm')).toBeNull();
    expect(onDecided).toHaveBeenCalledTimes(1);
    expect(onStale).not.toHaveBeenCalled();
  });

  it('one who may not decide sees no buttons; on the goal’s page a paused goal says what agreeing does not do', async () => {
    const { http } = kernel(stepApprovalCard({ mayDecide: false }));
    show(http);
    await screen.findByTestId('checkpoint-card');
    expect(screen.queryByTestId('checkpoint-answers')).toBeNull();
    cleanup();

    const own = kernel(
      stepApprovalCard({ goalRunId: 'g-1', approver: { kind: 'requester' }, upstream: [] }),
    );
    show(own.http, { goal: { paused: true }, readerId: 'p-lin' });
    expect((await screen.findByTestId('checkpoint-goal-paused')).textContent).toContain(
      '还要点「继续」',
    );
    // The page already says the goal and who asked for it.
    const facts = screen.getByTestId('checkpoint-facts').textContent;
    expect(facts).not.toContain('换三台的证书');
    expect(facts).toContain('你（目标的请求人）');
  });

  it('asked again, it shows how it went last time', async () => {
    const { http } = kernel(
      stepApprovalCard({
        attempt: 2,
        previous: {
          status: 'rejected',
          settledAt: '2026-12-01T05:00:00Z',
          decidedBy: { id: 'p-bo', displayName: 'Bo' },
          rejectReason: '先查第三台',
        },
      }),
    );
    show(http);
    const previous = await screen.findByTestId('checkpoint-previous');
    expect(previous.textContent).toMatch(/^Bo 不同意继续 · /);
    expect(previous.textContent).toContain('理由：先查第三台');
  });
});
