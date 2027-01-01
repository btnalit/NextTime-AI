// @vitest-environment jsdom
import type { FactWire } from '@nexttime/shared';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../lib/http-client.js';
import { linkError } from './AttestFactDialog.js';
import { FactRow } from './FactRow.js';
import { parseFactValue, valueChanges } from './SupersedeFactDialog.js';
import { FACTS, NOW, type ScriptedHttp, fact, iso, scriptedHttp } from './test-fixtures.js';

// The row pushes its toasts through the app's toast hook; observe the pushes directly.
const toastPush = vi.hoisted(() => vi.fn());
vi.mock('../kit/toast.js', () => ({
  useToast: () => ({ push: toastPush, dismiss: () => undefined }),
}));

afterEach(() => {
  cleanup();
  toastPush.mockClear();
});

function expectToast(title: string): void {
  expect(toastPush).toHaveBeenCalledWith(expect.objectContaining({ tone: 'ok', title }));
}

/**
 * components/graph/FactRow.test: the Fact row's write actions — STATUS leftover 89's 附人工确认
 * (`attest_fact`, then 验证 goes through) and coverage gap G2's 取代 / 作废 (`supersede_fact`,
 * `invalidate_fact`), each behind its own confirm surface, all from the row's 「⋯」 menu.
 */

const F1 = FACTS[0] as FactWire;

function renderRow(
  options: {
    readonly http?: ScriptedHttp;
    readonly fact?: FactWire;
    readonly onFactChanged?: () => void;
  } = {},
) {
  const onFactChanged = options.onFactChanged ?? vi.fn();
  render(
    <ul>
      <FactRow
        fact={options.fact ?? F1}
        objectId="h-1"
        asOf={NOW}
        onExpand={() => undefined}
        onProvenance={() => undefined}
        http={options.http}
        onFactChanged={onFactChanged}
      />
    </ul>,
  );
  return { onFactChanged };
}

function openMenu(): void {
  fireEvent.pointerDown(screen.getByTestId('graph-fact-menu'), { button: 0 });
}

async function choose(testId: string): Promise<void> {
  openMenu();
  fireEvent.click(await screen.findByTestId(testId));
}

describe('FactRow — row menu availability', () => {
  it('offers the menu (and 验证) only for an active Fact with a capability caller', () => {
    renderRow({ http: scriptedHttp() });
    expect(screen.getByTestId('graph-fact-menu')).toBeTruthy();
    expect(screen.getByTestId('graph-fact-verify')).toBeTruthy();
    cleanup();

    renderRow();
    expect(screen.queryByTestId('graph-fact-menu')).toBeNull();
    cleanup();

    renderRow({ http: scriptedHttp(), fact: fact({ id: 'f-old', supersededAt: iso(-1000) }) });
    expect(screen.queryByTestId('graph-fact-menu')).toBeNull();
    expect(screen.queryByTestId('graph-fact-verify')).toBeNull();
    cleanup();

    renderRow({ http: scriptedHttp(), fact: fact({ id: 'f-gone', invalidatedAt: iso(-1000) }) });
    expect(screen.queryByTestId('graph-fact-menu')).toBeNull();
  });

  it('lists 溯源, 附人工确认, 取代 and 作废', async () => {
    renderRow({ http: scriptedHttp() });
    openMenu();
    expect((await screen.findByTestId('graph-fact-provenance')).textContent).toBe('溯源');
    expect((await screen.findByTestId('graph-fact-attest')).textContent).toBe('附人工确认');
    expect(screen.getByTestId('graph-fact-supersede').textContent).toBe('取代…');
    expect(screen.getByTestId('graph-fact-invalidate').textContent).toBe('作废…');
  });
});

describe('FactRow — what the row says (modules-design 11.6)', () => {
  const second = () => document.querySelector('.graph-fact-facts')?.textContent;

  it('reads relation, direction and neighbour, then how it is known and when', () => {
    renderRow({
      http: scriptedHttp(),
      fact: fact({ id: 'f-a', lastObservedAt: iso(-10 * 60_000) }),
    });
    expect(
      screen.getByTestId('graph-fact-row').querySelector('.graph-fact-line')?.textContent,
    ).toBe(`runs_on ←${'来自'} c-1`);
    expect(second()).toBe('观测10 分钟前');
    cleanup();
    renderRow({
      http: scriptedHttp(),
      fact: fact({ id: 'f-b', epistemicStatus: 'inferred', lastObservedAt: null }),
    });
    expect(second()).toBe('推断还没验证');
    cleanup();
    // Verified by a person, never observed: 「还没验证」 would contradict the word before it.
    renderRow({
      http: scriptedHttp(),
      fact: fact({
        id: 'f-c',
        epistemicStatus: 'verified',
        lastObservedAt: null,
        recordedAt: iso(-3 * 60_000),
      }),
    });
    expect(second()).toBe('已验证3 分钟前记录');
  });

  it('leaves 溯源 as a button where it is the only thing to do, and a plain click walks', () => {
    const onExpand = vi.fn();
    render(
      <ul>
        <FactRow
          fact={F1}
          objectId="h-1"
          asOf={NOW}
          onExpand={onExpand}
          onProvenance={() => undefined}
        />
      </ul>,
    );
    expect(screen.getByTestId('graph-fact-provenance').tagName).toBe('BUTTON');
    const name = screen.getByTestId('graph-fact-neighbour');
    fireEvent.click(name, { ctrlKey: true });
    expect(onExpand).not.toHaveBeenCalled();
    fireEvent.click(name);
    expect(onExpand).toHaveBeenCalledWith('c-1');
  });
});

describe('FactRow — 附人工确认 (leftover 89)', () => {
  function attestHttp(overrides: Record<string, (params: unknown) => unknown> = {}) {
    return scriptedHttp({
      attest_fact: (params) => {
        const { factId, note, link } = params as { factId: string; note: string; link?: string };
        return {
          id: 'ev-1',
          factId,
          kind: 'human_attestation',
          note,
          link: link ?? null,
          activityId: 'act-att-1',
          attestedBy: 'p-me',
          createdAt: iso(0),
        };
      },
      verify_fact: () => ({ ...F1, epistemicStatus: 'verified', verifiedBy: 'p-me' }),
      ...overrides,
    });
  }

  it('says it is recorded as the person’s own audited confirmation, requires a note, validates the link, then calls attest_fact', async () => {
    const http = attestHttp();
    const { onFactChanged } = renderRow({ http });
    await choose('graph-fact-attest');

    const dialog = await screen.findByTestId('attest-fact-dialog');
    const notice = within(dialog).getByTestId('attest-fact-notice');
    expect(notice.textContent).toContain('你本人的名义');
    expect(notice.textContent).toContain('人工确认');
    expect(notice.textContent).toContain('机器证据');
    expect(notice.textContent).toContain('审计');
    const submit = within(dialog).getByTestId('attest-fact-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    // A blank note is flagged once the person leaves the field.
    const note = within(dialog).getByTestId('attest-fact-note');
    fireEvent.change(note, { target: { value: '   ' } });
    fireEvent.blur(note);
    expect(dialog.textContent).toContain('请写下你确认了什么');
    expect(submit.disabled).toBe(true);

    // Only an http(s) link is accepted.
    fireEvent.change(note, { target: { value: '  到机房核对过  ' } });
    const link = within(dialog).getByTestId('attest-fact-link');
    fireEvent.change(link, { target: { value: 'javascript:alert(1)' } });
    expect(dialog.textContent).toContain('链接需以 http:// 或 https:// 开头');
    expect(submit.disabled).toBe(true);
    fireEvent.change(link, { target: { value: 'https://ticket.example/42' } });
    expect(submit.disabled).toBe(false);

    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByTestId('attest-fact-dialog')).toBeNull());
    expect(http.callsTo('attest_fact')).toEqual([
      { factId: 'f-1', note: '到机房核对过', link: 'https://ticket.example/42' },
    ]);
    expectToast('已附人工确认');
    // An attestation changes no Fact field — no re-read.
    expect(onFactChanged).not.toHaveBeenCalled();
  });

  it('omits the link when none is given', async () => {
    const http = attestHttp();
    renderRow({ http });
    await choose('graph-fact-attest');
    const dialog = await screen.findByTestId('attest-fact-dialog');
    fireEvent.change(within(dialog).getByTestId('attest-fact-note'), {
      target: { value: '与负责人确认过' },
    });
    fireEvent.click(within(dialog).getByTestId('attest-fact-submit'));
    await waitFor(() => expect(http.callsTo('attest_fact')).toHaveLength(1));
    expect(http.callsTo('attest_fact')[0]).toEqual({ factId: 'f-1', note: '与负责人确认过' });
  });

  it('keeps the dialog open with the kernel’s reason when the call is refused', async () => {
    const http = attestHttp({
      attest_fact: () => {
        throw new HttpError('capability_error', 'attest_fact: Fact f-1 is superseded', 'conflict');
      },
    });
    renderRow({ http });
    await choose('graph-fact-attest');
    const dialog = await screen.findByTestId('attest-fact-dialog');
    fireEvent.change(within(dialog).getByTestId('attest-fact-note'), { target: { value: 'n' } });
    fireEvent.click(within(dialog).getByTestId('attest-fact-submit'));
    const error = await within(dialog).findByTestId('attest-fact-error');
    expect(error.getAttribute('data-error-code')).toBe('conflict');
    expect(error.textContent).toContain('superseded');
    expect(screen.getByTestId('attest-fact-dialog')).toBeTruthy();
  });

  it('then 验证 goes through: verify_fact is called and the row re-reads', async () => {
    const http = attestHttp();
    const { onFactChanged } = renderRow({ http });
    await choose('graph-fact-attest');
    const dialog = await screen.findByTestId('attest-fact-dialog');
    fireEvent.change(within(dialog).getByTestId('attest-fact-note'), { target: { value: 'ok' } });
    fireEvent.click(within(dialog).getByTestId('attest-fact-submit'));
    await waitFor(() => expect(screen.queryByTestId('attest-fact-dialog')).toBeNull());

    fireEvent.click(screen.getByTestId('graph-fact-verify'));
    const confirm = await screen.findByTestId('graph-fact-verify-confirm');
    expect(confirm.textContent).toContain('附人工确认');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(onFactChanged).toHaveBeenCalledTimes(1));
    expect(http.callsTo('verify_fact')).toEqual([{ factId: 'f-1' }]);
  });
});

describe('FactRow — verify refused (legacy 1285)', () => {
  it('names what the kernel refuses: no Evidence, or a status that just changed', async () => {
    const http = scriptedHttp({
      verify_fact: () => {
        throw new HttpError('capability_error', 'verify_fact: not verifiable', 'conflict');
      },
    });
    const { onFactChanged } = renderRow({ http });
    fireEvent.click(screen.getByTestId('graph-fact-verify'));
    const confirm = await screen.findByTestId('graph-fact-verify-confirm');
    fireEvent.click(within(confirm).getByTestId('confirm-button'));
    await waitFor(() => expect(confirm.textContent).toContain('还没有证据，或者它的状态刚变过'));
    expect(onFactChanged).not.toHaveBeenCalled();
  });
});

describe('FactRow — 作废 (coverage gap G2)', () => {
  it('lists the Fact and the consequences, requires a reason, then calls invalidate_fact', async () => {
    const http = scriptedHttp({
      invalidate_fact: () => ({ ...F1, invalidatedAt: iso(0), invalidationReason: 'gone' }),
    });
    const { onFactChanged } = renderRow({ http });
    await choose('graph-fact-invalidate');

    const confirm = await screen.findByTestId('graph-fact-invalidate-confirm');
    expect(within(confirm).getByTestId('confirm-target').textContent).toContain('runs_on');
    const impact = within(confirm).getByTestId('confirm-impact').textContent ?? '';
    expect(impact).toContain('不能撤回');
    expect(impact).toContain('审计');
    const confirmButton = within(confirm).getByTestId('confirm-button') as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);

    fireEvent.change(within(confirm).getByTestId('graph-fact-invalidate-reason'), {
      target: { value: '  上周已下线  ' },
    });
    expect(confirmButton.disabled).toBe(false);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(onFactChanged).toHaveBeenCalledTimes(1));
    expect(http.callsTo('invalidate_fact')).toEqual([{ factId: 'f-1', reason: '上周已下线' }]);
    expectToast('已作废');
  });
});

describe('FactRow — 取代 (coverage gap G2)', () => {
  it('edits the value on the same identity, says why, reviews, then calls supersede_fact', async () => {
    const current = fact({ id: 'f-7', properties: { port: 80 } });
    const http = scriptedHttp({
      supersede_fact: (params) => ({
        ...current,
        id: 'f-8',
        supersedesId: 'f-7',
        properties: (params as { properties: Record<string, unknown> }).properties,
      }),
    });
    const { onFactChanged } = renderRow({ http, fact: current });
    await choose('graph-fact-supersede');

    const dialog = await screen.findByTestId('supersede-fact-dialog');
    const value = within(dialog).getByTestId('supersede-fact-value') as HTMLTextAreaElement;
    expect(JSON.parse(value.value)).toEqual({ port: 80 });
    const review = within(dialog).getByTestId('supersede-fact-review') as HTMLButtonElement;
    // Unchanged, not JSON, not an object — each refused before the review step.
    expect(review.disabled).toBe(true);
    expect(dialog.textContent).toContain('新值与当前值相同');
    fireEvent.change(value, { target: { value: '{ nope' } });
    expect(dialog.textContent).toContain('不是有效的');
    fireEvent.change(value, { target: { value: '[1]' } });
    expect(dialog.textContent).toContain('新值必须是一个 JSON 对象');
    expect(review.disabled).toBe(true);

    fireEvent.change(value, { target: { value: '{"port": 81, "proto": "tcp"}' } });
    // Legacy 1127: a reason too, and blank is none.
    expect(review.disabled).toBe(true);
    const reason = within(dialog).getByTestId('supersede-fact-reason') as HTMLTextAreaElement;
    expect(reason.getAttribute('aria-required')).toBe('true');
    expect(within(dialog).getByTestId('supersede-fact-missing').textContent).toBe('还差：填写原因');
    fireEvent.change(reason, { target: { value: '  \n' } });
    expect(review.disabled).toBe(true);
    fireEvent.change(reason, { target: { value: ' 端口换过了 ' } });
    expect(review.disabled).toBe(false);
    expect(within(dialog).queryByTestId('supersede-fact-missing')).toBeNull();
    fireEvent.click(review);

    await waitFor(() =>
      expect(screen.getByTestId('supersede-fact-dialog').getAttribute('data-step')).toBe('review'),
    );
    const changes = screen.getByTestId('supersede-fact-changes');
    const rows = within(changes).getAllByRole('listitem');
    expect(rows.map((row) => row.getAttribute('data-change'))).toEqual(['changed', 'added']);
    expect(rows[0]?.textContent).toContain('80 → 81');
    // The form stays mounted for the discard guard, but is not shown twice over the review.
    expect(screen.getByTestId('supersede-fact-edit').style.display).toBe('none');
    const reasonShown = screen.getByTestId('supersede-fact-reason-shown');
    expect(reasonShown.textContent).toBe('端口换过了');
    // As it will be audited: its lines kept, a long link wrapped rather than cut off.
    expect(reasonShown.classList).toContain('pre-wrap');
    expect(screen.getByTestId('supersede-fact-impact').textContent).toContain('审计');
    expect(http.callsTo('supersede_fact')).toEqual([]);

    fireEvent.click(screen.getByTestId('supersede-fact-confirm'));
    await waitFor(() => expect(onFactChanged).toHaveBeenCalledTimes(1));
    expect(http.callsTo('supersede_fact')).toEqual([
      {
        factId: 'f-7',
        sourceObjectId: current.sourceObjectId,
        targetObjectId: current.targetObjectId,
        linkType: current.linkType,
        properties: { port: 81, proto: 'tcp' },
        reason: '端口换过了',
      },
    ]);
    await waitFor(() => expect(screen.queryByTestId('supersede-fact-dialog')).toBeNull());
    expectToast('已取代');
  });
});

describe('dialog helpers', () => {
  it('linkError accepts blank and http(s), flags other schemes and overlong links', () => {
    expect(linkError('')).toBeNull();
    expect(linkError('  https://a.example/x ')).toBeNull();
    expect(linkError('http://a.example')).toBeNull();
    expect(linkError('javascript:alert(1)')).toBe('scheme');
    expect(linkError('file:///etc/passwd')).toBe('scheme');
    expect(linkError(`https://a.example/${'x'.repeat(3000)}`)).toBe('length');
  });

  it('parseFactValue requires a JSON object', () => {
    expect(parseFactValue('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseFactValue('nope')).toEqual({ ok: false, reason: 'json' });
    expect(parseFactValue('null')).toEqual({ ok: false, reason: 'object' });
    expect(parseFactValue('[]')).toEqual({ ok: false, reason: 'object' });
  });

  it('valueChanges ignores key order and reports added / removed / changed keys', () => {
    expect(valueChanges({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } })).toEqual([]);
    expect(valueChanges({ a: 1, b: 2 }, { b: 3, c: 4 })).toEqual([
      { key: 'a', kind: 'removed', before: '1' },
      { key: 'b', kind: 'changed', before: '2', after: '3' },
      { key: 'c', kind: 'added', after: '4' },
    ]);
  });
});

describe('FactRow — focus after a menu-opened surface closes (#798 UX P3)', () => {
  // The menu item that opened the surface unmounts with its menu; focus goes back to 更多操作.
  it.each([
    ['graph-fact-attest', 'attest-fact-dialog'],
    ['graph-fact-supersede', 'supersede-fact-dialog'],
    ['graph-fact-invalidate', 'graph-fact-invalidate-confirm'],
  ])('%s hands focus back to the menu trigger', async (item, surface) => {
    renderRow({ http: scriptedHttp({}) });
    openMenu();
    const menuItem = await screen.findByTestId(item);
    menuItem.focus();
    fireEvent.click(menuItem);
    fireEvent.keyDown(await screen.findByTestId(surface), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId(surface)).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('graph-fact-menu')));
  });
});
