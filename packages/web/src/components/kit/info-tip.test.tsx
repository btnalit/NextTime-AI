// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InfoLabel, InfoTip } from './info-tip.js';
import { tipOf } from './info-tip.test-helpers.js';

const TIP = '每次运行按创建人当时的角色签发，只会收窄。';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderTip() {
  render(
    <div>
      <InfoTip topic="运行身份">{TIP}</InfoTip>
      <button type="button">别处</button>
    </div>,
  );
  return screen.getByRole('button', { name: '关于「运行身份」' });
}

/** The visible popup — `aria-hidden`, so found by its marker rather than by role. */
function popup(): Element | null {
  return document.body.querySelector('[data-info-tip]');
}

describe('kit/InfoTip', () => {
  it('names the trigger after its topic and describes it with the tip even while closed', () => {
    const trigger = renderTip();
    const describedBy = trigger.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? '')?.textContent).toBe(TIP);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(popup()).toBeNull();
  });

  it('opens after a short hover and closes after the pointer leaves', () => {
    const trigger = renderTip();
    fireEvent.pointerEnter(trigger, { pointerType: 'mouse' });
    expect(popup()).toBeNull();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(popup()?.textContent).toBe(TIP);
    expect(popup()?.getAttribute('aria-hidden')).toBe('true');
    fireEvent.pointerLeave(trigger, { pointerType: 'mouse' });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(popup()).toBeNull();
  });

  it('opens on keyboard focus and closes on blur, keeping focus on the trigger', () => {
    const trigger = renderTip();
    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => {
      trigger.focus();
    });
    expect(popup()?.textContent).toBe(TIP);
    expect(document.activeElement).toBe(trigger);
    act(() => {
      trigger.blur();
    });
    expect(popup()).toBeNull();
  });

  it('stays shut when focus did not come from Tab — a dialog focusing it as it opens (#1671 review)', () => {
    const trigger = renderTip();
    fireEvent.keyDown(document.body, { key: 'Enter' });
    act(() => {
      trigger.focus();
    });
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('pins open on click (the only way in on touch), and a second click closes it', () => {
    const trigger = renderTip();
    fireEvent.pointerEnter(trigger, { pointerType: 'touch' });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(popup()).toBeNull();
    fireEvent.pointerDown(trigger, { pointerType: 'touch' });
    fireEvent.click(trigger);
    expect(popup()?.textContent).toBe(TIP);
    expect(trigger.getAttribute('data-pinned')).toBe('true');
    // A pinned tip ignores the pointer leaving.
    fireEvent.pointerLeave(trigger, { pointerType: 'mouse' });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(popup()).not.toBeNull();
    fireEvent.click(trigger);
    expect(popup()).toBeNull();
  });

  it('closes on Escape', () => {
    const trigger = renderTip();
    fireEvent.click(trigger);
    expect(popup()).not.toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(popup()).toBeNull();
  });
});

/** Legacy 1143: what a `title` on a chip said, for a finger and a keyboard too. */
describe('kit/InfoLabel', () => {
  function renderLabel() {
    render(
      <InfoLabel tip={TIP} className="chip chip-warn" testId="mark" data={{ 'data-tone': 'warn' }}>
        被拦下
      </InfoLabel>,
    );
    return screen.getByTestId('mark');
  }

  it('is a button named by its own words alone, described by the explanation', () => {
    const label = renderLabel();
    expect(screen.getByRole('button', { name: '被拦下' })).toBe(label);
    expect(label.textContent).toBe('被拦下');
    expect(tipOf(label)).toBe(TIP);
    expect(label.getAttribute('title')).toBeNull();
    expect(label.classList.contains('chip-warn')).toBe(true);
    expect(label.getAttribute('data-tone')).toBe('warn');
  });

  it('opens on a tap and on Tab, and closes on Escape', () => {
    const label = renderLabel();
    fireEvent.pointerDown(label, { pointerType: 'touch' });
    fireEvent.click(label);
    expect(popup()?.textContent).toBe(TIP);
    fireEvent.keyDown(label, { key: 'Escape' });
    expect(popup()).toBeNull();

    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => {
      label.focus();
    });
    expect(popup()?.textContent).toBe(TIP);
  });

  it('does not press the row it stands in', () => {
    const open = vi.fn();
    render(
      // biome-ignore lint/a11y/useKeyWithClickEvents: a stand-in for a clickable table row
      <div onClick={open}>
        <InfoLabel tip={TIP}>未改变</InfoLabel>
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: '未改变' }));
    expect(popup()?.textContent).toBe(TIP);
    expect(open).not.toHaveBeenCalled();
  });
});
