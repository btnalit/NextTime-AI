import type { ChatAgentKind } from '@nexttime/shared';
import { messageRoleLabel } from '../../lib/chat-messages.js';
import { formatDateTime, formatTime } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { Icon } from '../kit/icon.js';

export interface ReplyLeadProps {
  readonly agentKind?: ChatAgentKind;
  /** `replying` while the Turn runs, `stopped` for one that was stopped; else when it was sent. */
  readonly state?: 'replying' | 'stopped';
  readonly at?: string;
}

/** components/chat/ReplyLead: the line over what an agent answered — whose it is, and when. */
export function ReplyLead({ agentKind, state, at }: ReplyLeadProps) {
  const t = useT();
  return (
    <div className="message-meta message-meta-lead">
      <span className="message-avatar" aria-hidden="true">
        <Icon name="sparkle" size="s" />
      </span>
      <span className="message-author">{messageRoleLabel('assistant', t, agentKind)}</span>
      {state === 'replying' ? (
        <span>{t('正在回复', 'Replying')}</span>
      ) : state === 'stopped' ? (
        <span title={at ? formatDateTime(at) : undefined}>{t('已停止', 'Stopped')}</span>
      ) : at ? (
        <time title={formatDateTime(at)}>{formatTime(at)}</time>
      ) : null}
    </div>
  );
}
