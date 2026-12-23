import { useEffect, useState } from 'react';
import { useT } from '../../lib/i18n.js';
import type { WsConnectionStatus } from '../../lib/ws-client.js';

/** The live connection's state in words — read by assistive technology and by e2e, which also has
 *  the raw value on `data-status`. */
const STATUS_LABEL: Readonly<
  Record<WsConnectionStatus, { readonly zh: string; readonly en: string }>
> = {
  connecting: { zh: '连接中', en: 'Connecting' },
  connected: { zh: '已连接', en: 'Connected' },
  reconnecting: { zh: '重连中', en: 'Reconnecting' },
  closed: { zh: '已断开', en: 'Disconnected' },
};

/** A drop shorter than this is not worth moving the page for. */
export const CONNECTION_BAR_DELAY_MS = 1_000;

/** Whether the live connection has been down long enough to say so. */
export function useConnectionDown(status: WsConnectionStatus): boolean {
  const down = status === 'reconnecting' || status === 'closed';
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!down) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), CONNECTION_BAR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [down]);
  return down && shown;
}

/**
 * components/shell/ConnectionBar (design-gap 2026-12-23, batch 7b): a connection that works says
 * nothing; one that dropped is a thin bar across the top of the content, gone when it is back. The
 * bar's own box is always there, so a screen reader hears it appear. Beside it, never on screen,
 * the state itself (`ws-status`) — one in the DOM at every width.
 */
export function ConnectionBar({
  status,
  down,
}: {
  readonly status: WsConnectionStatus;
  readonly down: boolean;
}) {
  const t = useT();
  return (
    <>
      <span className="visually-hidden" data-status={status} data-testid="ws-status">
        {t(STATUS_LABEL[status].zh, STATUS_LABEL[status].en)}
      </span>
      <output className="connection-bar" data-shown={down || undefined}>
        {down ? (
          <span className="connection-bar-text" data-testid="connection-bar">
            <span className={`conn-dot conn-dot-${status}`} aria-hidden="true" />
            {status === 'closed'
              ? t(
                  '连接已断开，刷新页面重新连接 · 数据可能过时',
                  'Disconnected. Reload the page to reconnect · data may be out of date',
                )
              : t(
                  '连接已断开，正在重连 · 数据可能过时',
                  'Disconnected, reconnecting · data may be out of date',
                )}
          </span>
        ) : null}
      </output>
    </>
  );
}
