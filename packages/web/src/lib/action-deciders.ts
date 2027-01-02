import type { ActionRequestDecidersWire } from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/action-deciders: who could decide an action, in words — of a request that waits (C-017, 「我发起的」)
 * and of one an operation step has yet to make (GO19b, a plan's hints).
 */

/** The people who could decide a request, by role: 「所有者 1 人、持有授权的运维 2 人」. `null` when
 *  nobody but the requester could. */
export function decidersText(deciders: ActionRequestDecidersWire, t: Translate): string | null {
  const parts = [
    ...(deciders.owners > 0
      ? [t(`所有者 ${deciders.owners} 人`, people(deciders.owners, 'owner', 'owners'))]
      : []),
    ...(deciders.operators > 0
      ? [
          t(
            `持有授权的运维 ${deciders.operators} 人`,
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
