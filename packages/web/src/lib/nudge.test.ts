import { describe, expect, it } from 'vitest';
import type { Translate } from './i18n.js';
import { approvalNudgeText, approvalPageUrl } from './nudge.js';

const ZH: Translate = (zh) => zh;
const EN: Translate = (_zh, en) => en;

describe('lib/nudge (design review P1-9)', () => {
  it('the approval link is this console’s own address for the request', () => {
    const location = { origin: 'https://console.example', pathname: '/' } as Location;
    expect(approvalPageUrl('ar 1', location)).toBe(
      'https://console.example/#/work/approvals/ar%201',
    );
  });

  it('says what waits, on what, and where to open it — in the reader’s language', () => {
    const request = { kindText: '重启服务', target: 'web-01', url: 'https://c/#/work/approvals/a' };
    expect(approvalNudgeText(request, ZH)).toBe(
      '请帮我审批一个动作：重启服务（web-01）。在这里打开：https://c/#/work/approvals/a',
    );
    expect(approvalNudgeText({ ...request, target: null }, EN)).toBe(
      'Could you review an action for me: 重启服务? Open it here: https://c/#/work/approvals/a',
    );
  });
});
