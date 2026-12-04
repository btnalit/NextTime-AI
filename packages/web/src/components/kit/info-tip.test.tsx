// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InfoTip } from './info-tip.js';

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
