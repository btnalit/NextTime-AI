import { gateDetachedDecisionReason } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { decisionReasonText } from './decision-reason.js';
import type { Translate } from './i18n.js';

const zh = ((text: string) => text) as Translate;

describe('decisionReasonText', () => {
  it('a person’s words read as typed, and are theirs to quote', () => {
    expect(decisionReasonText('先别动\n明天再说', zh)).toEqual({
      text: '先别动\n明天再说',
      quoted: true,
    });
  });

  it('C-011: what disconnecting a system recorded is said by the console, not quoted as a person’s words', () => {
    expect(decisionReasonText(gateDetachedDecisionReason('仓库'), zh)).toEqual({
      text: '断开「仓库」时一起拒绝的',
      quoted: false,
    });
  });
});
