// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NudgeButton } from './NudgeButton.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const TEXT =
  '请帮我审批一个动作：重启服务（docker-prod）。在这里打开：https://c/#/work/approvals/a';

/** Design review P1-9: the reminder is copied for the reader; where it cannot be, they still get it. */
describe('NudgeButton', () => {
  it('copies the reminder and says so', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    render(<NudgeButton text={TEXT} testId="nudge" />);
    fireEvent.click(screen.getByTestId('nudge'));
    expect(await screen.findByText('已复制')).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(TEXT);
    expect(screen.queryByTestId('nudge-text')).toBeNull();
  });

  it('puts the reminder on the page to select where the browser refuses the clipboard', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
    render(<NudgeButton text={TEXT} testId="nudge" />);
    fireEvent.click(screen.getByTestId('nudge'));
    expect((await screen.findByTestId('nudge-text')).textContent).toBe(TEXT);
    expect(screen.getByTestId('nudge').textContent).toContain('请手动复制下面这段');
  });
});
