import type {
  ActionRequestDecidersWire,
  ActionRequestStatus,
  MyActionRequestWire,
} from '@nexttime/shared';
import { waitedText } from './decisions.js';
import type { Translate } from './i18n.js';
import { hrefs } from './router.js';

/**
 * lib/my-requests (C-017): 审批中心's 「我发起的」 — the action requests made for the reader, by them
 * or by an agent working for them (`list_my_action_requests`), to follow rather than to decide.
 */

/** The part's two lists: what has not ended yet, and what has. */
export type MyRequestView = 'open' | 'over';

/** Every status under exactly one view (`my-requests.test.ts`). */
export const MY_REQUEST_VIEWS: Readonly<Record<MyRequestView, readonly ActionRequestStatus[]>> = {
  open: [
    'proposed',
    'policy_evaluated',
    'pending_approval',
    'approved',
    'auto_approved',
    'executing',
  ],
  over: [
    'executed',
    'verified',
    'failed',
    'compensated',
    'rejected',
    'denied',
    'expired',
    'withdrawn',
  ],
};

/** How long the request has waited (`waitedText`), in the words of the one who made it: one of the
 *  last minute is 「刚发起」, where the queue that received it says 「刚到」. */
export function askedText(since: string, t: Translate, now: number = Date.now()): string {
  return now - Date.parse(since) >= 60_000 ? waitedText(since, t, now) : t('刚发起', 'Just asked');
}

/** When the request ended, or what last happened to it: what its row in the second list shows. */
export function endedAt(row: MyActionRequestWire): string {
  return row.executedAt ?? row.failedAt ?? row.decidedAt ?? row.requestedAt;
}

/** The people who could decide a request, by role: 「所有者 1 人、持有授权的操作员 2 人」. `null` when
 *  nobody but the requester could. */
export function decidersText(deciders: ActionRequestDecidersWire, t: Translate): string | null {
  const parts = [
    ...(deciders.owners > 0
      ? [t(`所有者 ${deciders.owners} 人`, people(deciders.owners, 'owner', 'owners'))]
      : []),
    ...(deciders.operators > 0
      ? [
          t(
            `持有授权的操作员 ${deciders.operators} 人`,
            people(deciders.operators, 'operator with a grant', 'operators with a grant'),
          ),
        ]
      : []),
  ];
  return parts.length === 0 ? null : parts.join(t('、', ' and '));
}

function people(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A waiting row's line: who it waits for. */
export function waitsForText(deciders: ActionRequestDecidersWire, t: Translate): string {
  const others = decidersText(deciders, t);
  if (others !== null) return t(`等${others}批准`, `Waits for ${others}`);
  return deciders.requesterMayDecide
    ? t('等你自己批准', 'Waits for you to approve it')
    : t('现在没有人能批准它', 'Nobody can approve it now');
}

/**
 * Where the reader opens an ActionRequest that reached them: its page in the queue, for a role that
 * reads the queue; else — a push, a notification, a chat card or a goal's chip reaches a member only
 * for what was requested for them — its place in 「我发起的」. `null` for a reader with neither.
 */
export function actionRequestHref(
  actionRequestId: string,
  canOpen: (href: string) => boolean | null,
): string | null {
  const approval = hrefs.approval(actionRequestId);
  if (canOpen(approval) !== false) return approval;
  const mine = hrefs.myActionRequests(actionRequestId);
  return canOpen(mine) !== false ? mine : null;
}
