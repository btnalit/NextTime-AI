import type { GatekeeperDetachResultWire } from '@nexttime/shared';
import type { ErrorOverrides } from './errors.js';
import type { Translate } from './i18n.js';

/**
 * lib/gate-detachment (C-011): the copy of disconnecting a system from the workspace and bringing
 * it back (`detach_gatekeeper`, `reattach_gatekeeper`) that is more than a label.
 */

/** What a disconnect ended, in one sentence; `null` when nothing stood. */
export function detachEndedText(result: GatekeeperDetachResultWire, t: Translate): string | null {
  const { revokedGrantCount, autoApprovalsTurnedOff, rejectedActionRequestCount } = result;
  const zh: string[] = [];
  const en: string[] = [];
  if (revokedGrantCount > 0) {
    zh.push(`撤销了 ${revokedGrantCount} 个授权`);
    en.push(`${revokedGrantCount} grant${revokedGrantCount === 1 ? '' : 's'} revoked`);
  }
  if (autoApprovalsTurnedOff.length > 0) {
    const count = autoApprovalsTurnedOff.length;
    zh.push(`关闭了 ${count} 条自动批准`);
    en.push(`${count} automatic approval${count === 1 ? '' : 's'} turned off`);
  }
  if (rejectedActionRequestCount > 0) {
    zh.push(`拒绝了 ${rejectedActionRequestCount} 个等待审批的请求`);
    en.push(
      `${rejectedActionRequestCount} pending request${rejectedActionRequestCount === 1 ? '' : 's'} rejected`,
    );
  }
  if (result.addressChangeWithdrawn) {
    zh.push('撤回了换地址的申请');
    en.push('the proposal to move it withdrawn');
  }
  if (zh.length === 0) return null;
  return t(`${zh.join('，')}。`, `Ended with it: ${en.join(', ')}.`);
}

/** Why a system cannot come back, as the owner reconnecting it reads it: the codes connecting a
 *  system answers with too, whose usual next steps are for a system that is not here yet. */
export function reattachErrors(t: Translate): ErrorOverrides {
  const notOffered = t(
    '平台现在没有把这个系统提供给工作区，所以接不回来，什么也没改。需要平台管理员先在「平台 · 集成」里启用它，才能重新接回。',
    'The platform does not offer this system to workspaces right now, so it cannot be reconnected and nothing changed. A platform admin has to enable it under Platform · Integrations before it can be reconnected.',
  );
  return {
    connector_not_preset: notOffered,
    gate_not_enabled: notOffered,
    gate_not_ready: notOffered,
    connector_not_self_serve: t(
      '平台现在不允许工作区自己接入这类系统，所以接不回来，什么也没改。需要平台管理员先在「平台 · 集成」里开放它，才能重新接回。',
      'The platform does not let a workspace connect this kind of system itself right now, so it cannot be reconnected and nothing changed. A platform admin has to allow it under Platform · Integrations before it can be reconnected.',
    ),
    connection_target_refused: t(
      '这个系统原来的地址不再是平台允许接入的，所以接不回来，什么也没改。用「接入一个系统」按新地址重新接入它。',
      'The platform no longer allows a connection to this system’s address, so it cannot be reconnected and nothing changed. Connect it again at a new address with “Connect a system”.',
    ),
    endpoint_is_platform_gate: t(
      '这个地址现在是平台提供的系统，什么也没改。到「可启用」里启用它，这个系统会随之接回；授权仍要重新给。',
      'This address is now a system the platform provides, and nothing changed. Enable it under Available and this system is reconnected with it; its grants still have to be given again.',
    ),
    self_connection_suspended: t(
      '平台暂停了这个系统，所以接不回来，什么也没改。需要平台管理员先恢复它，才能重新接回。',
      'The platform suspended this system, so it cannot be reconnected and nothing changed. A platform admin has to resume it before it can be reconnected.',
    ),
  };
}
