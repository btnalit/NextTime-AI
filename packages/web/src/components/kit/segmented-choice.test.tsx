// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SegmentedChoice } from './segmented-choice.js';

afterEach(cleanup);

describe('kit/segmented-choice', () => {
  it('is a radio group named by its label and described by its hint', () => {
    const onChange = vi.fn();
    render(
      <SegmentedChoice
        label="处理方式"
        value="each"
        onChange={onChange}
        hint="高影响不能放宽"
        options={[
          { value: 'each', label: '逐次审批' },
          { value: 'always', label: '总是允许' },
        ]}
      />,
    );
    const group = screen.getByRole('radiogroup', { name: '处理方式' });
    const hint = group.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(hint)?.textContent).toBe('高影响不能放宽');
    expect((screen.getByRole('radio', { name: '逐次审批' }) as HTMLInputElement).checked).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('radio', { name: '总是允许' }));
    expect(onChange).toHaveBeenCalledWith('always');
  });

  it('an option that is not on offer cannot be chosen, and a disabled group offers none', () => {
    const options = [
      { value: 'each', label: '逐次审批' },
      { value: 'always', label: '总是允许', disabled: true },
    ] as const;
    const { rerender } = render(
      <SegmentedChoice label="处理方式" value="each" onChange={() => {}} options={options} />,
    );
    const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
    expect(radio('总是允许').disabled).toBe(true);
    expect(radio('逐次审批').disabled).toBe(false);
    rerender(
      <SegmentedChoice
        label="处理方式"
        value="each"
        onChange={() => {}}
        options={options}
        disabled
      />,
    );
    expect(radio('逐次审批').disabled).toBe(true);
  });
});
