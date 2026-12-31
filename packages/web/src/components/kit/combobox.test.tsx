// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Combobox, ComboboxChips, type ComboboxOption, filterComboboxOptions } from './combobox.js';

afterEach(cleanup);

const OPTIONS: readonly ComboboxOption[] = [
  { value: 'docker.restart', label: 'docker.restart', secondary: '中影响' },
  { value: 'docker.prune', label: 'docker.prune', secondary: '高影响' },
  { value: 'host.reboot', label: 'host.reboot', secondary: '高影响' },
  { value: 'restart_all', label: 'restart_all', disabled: true },
];

function Harness({
  initial = '',
  onChange = () => undefined,
  ...rest
}: {
  readonly initial?: string;
  readonly onChange?: (value: string) => void;
  readonly allowFreeEntry?: boolean;
  readonly loading?: boolean;
  readonly options?: readonly ComboboxOption[];
  readonly maxVisible?: number;
}) {
  const [value, setValue] = useState(initial);
  return (
    <form onSubmit={(event) => event.preventDefault()}>
      <label htmlFor="cb">动作</label>
      <Combobox
        id="cb"
        options={rest.options ?? OPTIONS}
        value={value}
        onChange={(next) => {
          setValue(next);
          onChange(next);
        }}
        allowFreeEntry={rest.allowFreeEntry}
        loading={rest.loading}
        maxVisible={rest.maxVisible}
        testId="cb"
      />
      <output data-testid="value">{value}</output>
    </form>
  );
}

function input(): HTMLInputElement {
  return screen.getByRole('combobox', { name: '动作' }) as HTMLInputElement;
}

function optionLabels(): string[] {
  return screen.getAllByRole('option').map((option) => option.textContent ?? '');
}

/** A mouse click as Chromium does it: unless `mouseup` is cancelled, the release puts the caret
 *  where the pointer was (here: the end) — before `click` on a box that gets the focus by it, and
 *  after `click` on a box that already had it. `fireEvent` alone neither focuses nor moves the
 *  caret. */
function clickAt(box: HTMLInputElement): void {
  const focused = document.activeElement === box;
  fireEvent.mouseDown(box);
  const putCaret = () => box.setSelectionRange(box.value.length, box.value.length);
  if (!focused) act(() => box.focus());
  const native = fireEvent.mouseUp(box);
  if (native && !focused) putCaret();
  fireEvent.click(box);
  if (native && focused) putCaret();
}

/** Key-by-key typing into whatever is selected or at the caret — `fireEvent.change` alone replaces
 *  the whole value, as Playwright's `fill` does, and so never shows where the text lands. */
function typeKeys(box: HTMLInputElement, text: string): void {
  for (const key of text) {
    const start = box.selectionStart ?? box.value.length;
    const end = box.selectionEnd ?? start;
    fireEvent.change(box, {
      target: { value: box.value.slice(0, start) + key + box.value.slice(end) },
    });
  }
}

describe('kit/Combobox', () => {
  it('legacy 431: submitting the surrounding form closes the list', () => {
    render(<Harness allowFreeEntry />);
    fireEvent.change(input(), { target: { value: 'no-such-id' } });
    expect(screen.getByTestId('cb-empty')).toBeTruthy();
    fireEvent.submit(input().form as HTMLFormElement);
    expect(input().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('cb-empty')).toBeNull();
    expect(input().value).toBe('no-such-id');
  });

  it('legacy 153 ⑨: a pasted exact value is picked and the list stays closed', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.paste(input());
    fireEvent.change(input(), { target: { value: ' host.reboot ' } });
    expect(onChange).toHaveBeenLastCalledWith('host.reboot');
    expect(input().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('legacy 153 ⑨: a pasted text with no exact match is kept, list closed; ArrowDown reopens it', () => {
    render(<Harness />);
    fireEvent.paste(input());
    fireEvent.change(input(), { target: { value: 'docker' } });
    expect(input().value).toBe('docker');
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    const labels = optionLabels();
    expect(labels).toHaveLength(2);
    expect(labels[0]).toContain('docker.restart');
    expect(labels[1]).toContain('docker.prune');
  });

  it('legacy 153 ⑨: free entry commits a pasted id and keeps the list closed; typing still opens it', () => {
    const onChange = vi.fn();
    render(<Harness allowFreeEntry onChange={onChange} />);
    fireEvent.paste(input());
    fireEvent.change(input(), { target: { value: '0f9e8d7c-aaaa' } });
    expect(onChange).toHaveBeenLastCalledWith('0f9e8d7c-aaaa');
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(input(), { key: 'Backspace' });
    fireEvent.change(input(), { target: { value: '0f9e8d7c-aaa' } });
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('UX P2 on #672: strict mode picks a paste that matches exactly one option', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.paste(input());
    fireEvent.change(input(), { target: { value: 'prune' } });
    expect(onChange).toHaveBeenLastCalledWith('docker.prune');
    expect(input().value).toBe('docker.prune');
    expect(screen.queryByTestId('cb-paste-note')).toBeNull();
  });

  it('UX P2 on #672: a strict paste with several or no matches says so under the field', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.paste(input());
    fireEvent.change(input(), { target: { value: 'docker' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('cb-paste-note').textContent).toContain('有 2 个匹配');
    // Opening the list replaces the note.
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(screen.queryByTestId('cb-paste-note')).toBeNull();
    fireEvent.keyDown(input(), { key: 'Escape' });
    fireEvent.paste(input());
    fireEvent.change(input(), { target: { value: 'nginx' } });
    expect(screen.getByTestId('cb-paste-note').textContent).toContain('没有匹配的选项');
    // Typing is a search again: the note goes.
    fireEvent.change(input(), { target: { value: 'ngin' } });
    expect(screen.queryByTestId('cb-paste-note')).toBeNull();
  });

  it('UX P2 on #672: a strict paste over the chosen label replaces it instead of appending', () => {
    const onChange = vi.fn();
    render(<Harness initial="docker.restart" onChange={onChange} />);
    expect(input().value).toBe('docker.restart');
    fireEvent.paste(input(), { clipboardData: { getData: () => 'reboot' } });
    expect(onChange).toHaveBeenLastCalledWith('host.reboot');
    expect(input().value).toBe('host.reboot');
  });

  it('UX P2 on #672: a strict paste waits for a loading list, then picks its only match', () => {
    const onChange = vi.fn();
    const { rerender } = render(<Harness onChange={onChange} loading options={[]} />);
    fireEvent.paste(input());
    fireEvent.change(input(), { target: { value: 'li.si' } });
    expect(screen.getByTestId('cb-paste-note').textContent).toContain('正在查找');
    rerender(
      <Harness
        onChange={onChange}
        options={[{ value: 'u-2', label: 'li.si — Li Si' }, ...OPTIONS]}
      />,
    );
    expect(onChange).toHaveBeenLastCalledWith('u-2');
  });

  it('is a labelled WAI-ARIA combobox whose listbox opens on click', () => {
    render(<Harness />);
    const box = input();
    expect(box.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.click(box);
    expect(box.getAttribute('aria-expanded')).toBe('true');
    const listbox = screen.getByRole('listbox');
    expect(box.getAttribute('aria-controls')).toBe(listbox.id);
    expect(optionLabels()).toEqual([
      'docker.restart中影响',
      'docker.prune高影响',
      'host.reboot高影响',
      'restart_all',
    ]);
  });

  it('typing filters (label, value or secondary text) and Enter picks the highlighted match', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.change(input(), { target: { value: 'PRUNE' } });
    expect(optionLabels()).toEqual(['docker.prune高影响']);
    expect(input().getAttribute('aria-activedescendant')).toBe('cb-option-0');
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('docker.prune');
    expect(input().value).toBe('docker.prune');
    expect(screen.queryByRole('listbox')).toBeNull();

    fireEvent.change(input(), { target: { value: '高影响' } });
    expect(optionLabels()).toEqual(['docker.prune高影响', 'host.reboot高影响']);
  });

  it('UX P2-3 on #746: a controlled caller that takes the typed text clears the highlight with it', () => {
    const onChange = vi.fn();
    // A caller that takes what was typed itself (a pasted id, a list of names) and empties it.
    function Taking() {
      const [value, setValue] = useState('');
      const [typed, setTyped] = useState('');
      return (
        <>
          <label htmlFor="cb">动作</label>
          <Combobox
            id="cb"
            options={OPTIONS}
            value={value}
            onChange={(next) => {
              setValue(next);
              onChange(next);
            }}
            inputValue={typed}
            onInputValueChange={(text) => setTyped(text === 'prune' ? '' : text)}
          />
        </>
      );
    }
    render(<Taking />);
    // 'prune' highlighted the first of its matches; taken, the text is gone and every row is back,
    // so Enter must not take the first of those.
    fireEvent.change(input(), { target: { value: 'prune' } });
    expect(input().getAttribute('aria-activedescendant')).toBeNull();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('arrow keys move the active option, skipping disabled rows', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const box = input();
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(box.getAttribute('aria-activedescendant')).toBe('cb-option-0');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    // restart_all (index 3) is disabled: the highlight stays on host.reboot.
    expect(box.getAttribute('aria-activedescendant')).toBe('cb-option-2');
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    expect(box.getAttribute('aria-activedescendant')).toBe('cb-option-1');
    expect(screen.getByRole('option', { name: /docker.prune/ }).getAttribute('data-active')).toBe(
      'true',
    );
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('docker.prune');
  });

  it('clicking an option picks it; a disabled option cannot be picked', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.click(input());
    fireEvent.click(screen.getByRole('option', { name: /restart_all/ }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('option', { name: /host.reboot/ }));
    expect(onChange).toHaveBeenCalledWith('host.reboot');
    fireEvent.click(input());
    expect(screen.getByRole('option', { name: /host.reboot/ }).getAttribute('aria-selected')).toBe(
      'true',
    );
  });

  it('Escape closes the list and reverts the typed text, without reaching a document listener', () => {
    const documentEscape = vi.fn();
    document.addEventListener('keydown', documentEscape, true);
    try {
      render(<Harness initial="docker.restart" />);
      fireEvent.change(input(), { target: { value: 'host' } });
      expect(screen.getByRole('listbox')).toBeTruthy();
      fireEvent.keyDown(input(), { key: 'Escape' });
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(input().value).toBe('docker.restart');
      expect(documentEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', documentEscape, true);
    }
  });

  it('strict mode: leaving the field with unpicked text puts the chosen label back', () => {
    render(<Harness initial="docker.restart" />);
    fireEvent.change(input(), { target: { value: 'nothing-like-this' } });
    expect(screen.getByTestId('cb-empty').textContent).toBe('没有匹配项。');
    fireEvent.blur(input());
    expect(input().value).toBe('docker.restart');
    expect(screen.getByTestId('value').textContent).toBe('docker.restart');
  });

  it('free entry keeps a typed value that is not on the list', () => {
    render(<Harness allowFreeEntry />);
    fireEvent.change(input(), { target: { value: 'custom.op' } });
    expect(screen.getByTestId('value').textContent).toBe('custom.op');
    expect(screen.getByTestId('cb-empty').textContent).toContain('将使用输入的值');
    // Enter with nothing highlighted keeps the typed value instead of picking a row.
    fireEvent.keyDown(input(), { key: 'Enter' });
    fireEvent.blur(input());
    expect(input().value).toBe('custom.op');
    expect(screen.getByTestId('value').textContent).toBe('custom.op');
  });

  it('the clear button empties the value', () => {
    const onChange = vi.fn();
    render(<Harness initial="host.reboot" onChange={onChange} />);
    fireEvent.click(screen.getByTestId('cb-clear'));
    expect(onChange).toHaveBeenCalledWith('');
    expect(input().value).toBe('');
    expect(screen.queryByTestId('cb-clear')).toBeNull();
  });

  it('shows a loading note while the list loads', () => {
    render(<Harness loading options={[]} />);
    fireEvent.click(input());
    // An <output> — a polite status region.
    expect(screen.getByText('正在加载…').tagName).toBe('OUTPUT');
    expect(input().getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByTestId('cb-empty')).toBeNull();
  });

  it('caps the rendered rows and says how many more typing would reach', () => {
    const many = Array.from({ length: 30 }, (_, index) => ({
      value: `op-${index}`,
      label: `op-${index}`,
    }));
    render(<Harness options={many} maxVisible={10} />);
    fireEvent.click(input());
    expect(screen.getAllByRole('option')).toHaveLength(10);
    expect(screen.getByText(/还有 20 项未显示/)).toBeTruthy();
  });

  describe('legacy 1177: typing into a box that shows the chosen name starts a new search', () => {
    const chosen = () => render(<Harness initial="docker.restart" />);

    it('after a click, also a second one', () => {
      chosen();
      clickAt(input());
      clickAt(input());
      typeKeys(input(), 'host');
      expect(input().value).toBe('host');
      expect(screen.getByRole('option', { name: /host.reboot/ })).toBeTruthy();
    });

    it('when the name arrives while the box has the focus', () => {
      const { rerender } = render(
        <Harness initial="u-1" options={[{ value: 'u-1', label: '正在读取…' }]} />,
      );
      clickAt(input());
      rerender(<Harness initial="u-1" options={[{ value: 'u-1', label: 'admin — Admin' }]} />);
      typeKeys(input(), 'ad');
      expect(input().value).toBe('ad');
    });

    it('after picking an option, with the focus still in the box', () => {
      render(<Harness />);
      clickAt(input());
      fireEvent.click(screen.getByRole('option', { name: /host.reboot/ }));
      typeKeys(input(), 'prune');
      expect(input().value).toBe('prune');
    });

    it('after the name was deleted, when the caller holds the typed text', async () => {
      // With `''` the caller's text shows the chosen name again, so deleting it changes nothing.
      function Held() {
        const [typed, setTyped] = useState('');
        return (
          <>
            <label htmlFor="cb">动作</label>
            <Combobox
              id="cb"
              options={OPTIONS}
              value="docker.restart"
              onChange={() => undefined}
              inputValue={typed}
              onInputValueChange={setTyped}
            />
          </>
        );
      }
      render(<Held />);
      clickAt(input());
      await act(async () => {
        fireEvent.change(input(), { target: { value: '' } });
      });
      expect(input().value).toBe('docker.restart');
      typeKeys(input(), 'host');
      expect(input().value).toBe('host');
    });

    it('after the ▾ button gave the box the focus', () => {
      chosen();
      input().setSelectionRange(input().value.length, input().value.length);
      act(() => screen.getByRole('button', { name: '展开选项' }).click());
      typeKeys(input(), 'host');
      expect(input().value).toBe('host');
    });

    it('leaves the caret where it was put in text the person typed', () => {
      chosen();
      clickAt(input());
      typeKeys(input(), 'ost');
      // Not cancelled: the pointer may put the caret in it.
      expect(fireEvent.mouseUp(input())).toBe(true);
      input().setSelectionRange(0, 0);
      fireEvent.click(input());
      typeKeys(input(), 'h');
      expect(input().value).toBe('host');
    });

    it('leaves a free-entry value editable at the caret', () => {
      render(<Harness allowFreeEntry initial="docker." />);
      clickAt(input());
      typeKeys(input(), 'prune');
      expect(input().value).toBe('docker.prune');
    });
  });

  it('Enter on an open list never submits the surrounding form', () => {
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    render(<Harness />);
    input().form?.addEventListener('submit', onSubmit);
    fireEvent.click(input());
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input().dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('filterComboboxOptions', () => {
  it('ranks prefix matches before substring matches', () => {
    const ranked = filterComboboxOptions(
      [
        { value: 'a.restart', label: 'a.restart' },
        { value: 'restart', label: 'restart' },
      ],
      'rest',
    );
    expect(ranked.map((option) => option.value)).toEqual(['restart', 'a.restart']);
  });

  it('a `last` option stands after the others, though it starts with what was typed', () => {
    const ranked = filterComboboxOptions(
      [
        { value: 'rest.art', label: 'rest.art', last: true },
        { value: 'a.rest.art', label: 'a.rest.art' },
      ],
      'rest.art',
    );
    expect(ranked.map((option) => option.value)).toEqual(['a.rest.art', 'rest.art']);
    expect(filterComboboxOptions(ranked, 'other')).toEqual([]);
  });
});

describe('kit/ComboboxChips', () => {
  it('renders one removable chip per value and marks values outside the directory', () => {
    const onRemove = vi.fn();
    render(
      <ComboboxChips
        values={['Host', 'Legacy']}
        unknown={new Set(['Legacy'])}
        onRemove={onRemove}
        testId="chips"
      />,
    );
    const chips = screen.getByTestId('chips').querySelectorAll('li');
    expect(chips).toHaveLength(2);
    expect(chips[1]?.className).toContain('pick-chip-unknown');
    fireEvent.click(screen.getByRole('button', { name: /^移除 Host$/ }));
    expect(onRemove).toHaveBeenCalledWith('Host');
  });
});
