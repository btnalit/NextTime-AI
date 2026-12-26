// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LangProvider } from '../../lib/i18n.js';
import { AllowedModelsChecklist, EntryModelSelect } from './WorkspaceModelControls.js';

afterEach(() => {
  cleanup();
  localStorage.removeItem('nexttime.lang');
});

function renderSelect() {
  return render(
    <LangProvider>
      <EntryModelSelect id="entry" options={[]} models={[]} value={null} onChange={vi.fn()} />
    </LangProvider>,
  );
}

// Legacy 598 / 622: the hint under 入口模型 was one fixed string holding both languages.
describe('EntryModelSelect hint', () => {
  it('reads Chinese only in the Chinese console', () => {
    renderSelect();
    const hint = document.getElementById('entry-hint');
    expect(hint?.textContent).toBe('成员在「我的智能体」里没有自己选模型时用它。');
  });

  it('reads English only in the English console', () => {
    localStorage.setItem('nexttime.lang', 'en');
    renderSelect();
    const hint = document.getElementById('entry-hint');
    expect(hint?.textContent).toBe('Used until a member picks their own model in My Agent.');
    expect(screen.getByLabelText('Entry model')).toBeTruthy();
  });
});

describe('AllowedModelsChecklist', () => {
  it('legacy 1143: a click on a model’s status opens it — it neither ticks the model nor submits the form', () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    render(
      <LangProvider>
        <form onSubmit={onSubmit}>
          <AllowedModelsChecklist
            models={[{ id: 'acme/a', provider: 'acme', model: 'a' }]}
            selected={[]}
            onChange={onChange}
          />
        </form>
      </LangProvider>,
    );
    const tag = screen.getByRole('button', { name: '状态未知' });
    fireEvent.click(tag);
    expect(tag.getAttribute('aria-expanded')).toBe('true');
    expect(onChange).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'acme/a' }));
    expect(onChange).toHaveBeenCalledWith(['acme/a']);
  });
});
