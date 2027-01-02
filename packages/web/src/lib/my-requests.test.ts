import { ACTION_REQUEST_STATUS_VALUES } from '@nexttime/shared';
import { describe, expect, it } from 'vitest';
import { decidersText } from './action-deciders.js';
import type { Translate } from './i18n.js';
import {
  MY_REQUEST_VIEWS,
  actionRequestHref,
  askedText,
  endedAt,
  waitsForText,
} from './my-requests.js';
import { hrefs } from './router.js';

const ZH: Translate = (zh) => zh;
const EN: Translate = (_zh, en) => en;

describe('lib/my-requests (C-017)', () => {
  it('puts every status in exactly one of the two lists', () => {
    expect([...MY_REQUEST_VIEWS.open, ...MY_REQUEST_VIEWS.over].sort()).toEqual(
      [...ACTION_REQUEST_STATUS_VALUES].sort(),
    );
  });

  it('says how long a request has waited, as the one who made it', () => {
    const now = Date.parse('2027-01-01T12:00:00.000Z');
    const asked = (ms: number) => askedText(new Date(now - ms).toISOString(), ZH, now);
    expect([asked(-2_000), asked(59_000), asked(60_000), asked(3 * 3_600_000)]).toEqual([
      '刚发起',
      '刚发起',
      '已等 1 分钟',
      '已等 3 小时',
    ]);
  });

  it('counts who could decide, by role, and says when nobody could', () => {
    const both = { owners: 1, operators: 2, requesterMayDecide: false };
    expect(decidersText(both, ZH)).toBe('所有者 1 人、持有授权的运维 2 人');
    expect(decidersText(both, EN)).toBe('1 owner and 2 operators with a grant');
    expect(waitsForText({ owners: 0, operators: 1, requesterMayDecide: true }, ZH)).toBe(
      '等持有授权的运维 1 人批准',
    );
    expect(waitsForText({ owners: 0, operators: 0, requesterMayDecide: true }, ZH)).toBe(
      '等你自己批准',
    );
    expect(waitsForText({ owners: 0, operators: 0, requesterMayDecide: false }, ZH)).toBe(
      '现在没有人能批准它',
    );
  });

  it('dates an ended request by what last happened to it', () => {
    const row = {
      requestedAt: '2026-12-01T00:00:00.000Z',
      decidedAt: null,
      executedAt: null,
      failedAt: null,
    };
    const at = (over: Partial<typeof row> | Record<string, string>) =>
      endedAt({ ...row, ...over } as Parameters<typeof endedAt>[0]);
    expect(at({})).toBe(row.requestedAt);
    expect(at({ decidedAt: 'd' })).toBe('d');
    expect(at({ decidedAt: 'd', failedAt: 'f' })).toBe('f');
    expect(at({ decidedAt: 'd', executedAt: 'e' })).toBe('e');
  });

  it('opens a request in the queue for who reads it, among their own for a member, nowhere for an auditor', () => {
    const only = (open: string) => (href: string) => href === open;
    expect(actionRequestHref('ar-1', () => true)).toBe(hrefs.approval('ar-1'));
    const mine = hrefs.myActionRequests('ar-1');
    expect(actionRequestHref('ar-1', only(mine))).toBe(mine);
    expect(actionRequestHref('ar-1', () => false)).toBeNull();
  });
});
