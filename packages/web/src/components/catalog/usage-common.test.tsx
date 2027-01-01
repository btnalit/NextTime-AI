// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Translate } from '../../lib/i18n.js';
import { AttainmentValue } from './usage-common.js';

afterEach(cleanup);

const zh: Translate = (text) => text;
const en: Translate = (_, text) => text;

describe('AttainmentValue', () => {
  const said = (achieved: number, total: number, t: Translate = zh) => {
    const primary = {
      achieved,
      notAchieved: total - achieved,
      total,
      attainment: total > 0 ? achieved / total : null,
    };
    render(<AttainmentValue outcomes={{ primary, refuted: 0 }} t={t} testId="rate" />);
    const { textContent } = screen.getByTestId('rate');
    cleanup();
    return textContent;
  };

  it('a percentage with its counts from ten on, the counts alone below', () => {
    expect(said(4, 10)).toBe('40%（4 / 10）');
    expect(said(4, 10, en)).toBe('40% (4 of 10)');
    expect(said(9, 9)).toBe('9 / 9');
    expect(said(0, 2, en)).toBe('0 of 2');
    expect(said(399, 400)).toBe('超过 99%（399 / 400）');
  });
});
