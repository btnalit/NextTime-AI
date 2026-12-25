import type { ChatAgentKind } from '@nexttime/shared';
import { useEffect, useRef, useState } from 'react';
import type { ToolRun } from '../../lib/chat-thread.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import type { ToolCallRow, TurnStatus } from '../../lib/streaming-reducer.js';
import { ToolCallGroupView, ToolTimeline } from '../ToolCallRowView.js';
import { Icon } from '../kit/icon.js';
import { MessageBody } from './MessageBody.js';
import { ReplyLead } from './ReplyLead.js';

export interface LiveTurnProps {
  readonly http: CapabilityCaller;
  readonly agentKind?: ChatAgentKind;
  /** What the history does not hold yet of the live text (`lib/chat-thread` `unstoredText`). */
  readonly text: string;
  /** The Turn's tool calls no reply follows yet: the stored ones, then the ones only seen live. */
  readonly tools: ToolRun | null;
  readonly rows: readonly ToolCallRow[];
  /** `TurnState.streamPaused`. */
  readonly paused: boolean;
  /** Part of this reply is already in the history right above. */
  readonly continued: boolean;
}

const NO_RECORDS: ToolRun['records'] = [];

/**
 * components/chat/LiveTurn: the reply while it is being made, in the place it will stand (batch
 * 13a). One line says what the agent is doing, always in the same place: it thinks, it runs its
 * tools (each a line of the timeline), then the text comes and the tools fold into one line. All
 * of it is read from `TurnState` and the records already stored.
 *
 * The text may still hold a value the kernel has not replaced: nothing here offers it to the
 * clipboard (`MessageBody` `live`). A screen reader is not read each piece (`aria-busy`); the end
 * is said once (`TurnEndAnnouncement`).
 */
export function LiveTurn({ http, agentKind, text, tools, rows, paused, continued }: LiveTurnProps) {
  const t = useT();
  const records = tools?.records ?? NO_RECORDS;
  const anyTool = records.length + rows.length > 0;
  const toolRunning = rows.some((row) => row.status === 'started');
  const writing = text !== '' && !toolRunning;
  return (
    <div
      className="message message-assistant message-streaming"
      data-role="assistant"
      data-stage={toolRunning ? 'tools' : writing ? 'writing' : 'thinking'}
      aria-busy="true"
    >
      {continued ? null : <ReplyLead agentKind={agentKind} state="replying" />}
      {writing ? (
        anyTool ? (
          <ToolCallGroupView
            records={records}
            rows={rows}
            http={http}
            turnId={tools?.turnId ?? null}
          />
        ) : null
      ) : anyTool ? (
        <ToolTimeline records={records} rows={rows} http={http} />
      ) : null}
      {text === '' && !toolRunning ? (
        <p className="message-thinking">
          <span className="thinking-text">{t('正在思考…', 'Thinking…')}</span>
        </p>
      ) : null}
      {text !== '' ? <MessageBody messageRole="assistant" text={text} live /> : null}
      {paused ? (
        <p className="message-paused" data-testid="chat-stream-paused">
          <Icon name="eye-off" size="s" />
          <span>
            {t(
              '这一段先不显示：里面可能有凭据。回复写完后给你看替换过的完整内容。',
              'This part is not shown yet: it may contain a credential. The full reply, with credentials replaced, shows when it is finished.',
            )}
          </span>
        </p>
      ) : null}
    </div>
  );
}

/** Says once, to a screen reader, how the Turn this page watched ended. */
export function TurnEndAnnouncement({ status }: { readonly status: TurnStatus }) {
  const t = useT();
  const before = useRef(status);
  const [ended, setEnded] = useState<TurnStatus | null>(null);
  useEffect(() => {
    if (before.current === status) return;
    setEnded(before.current === 'running' && status !== 'queued' ? status : null);
    before.current = status;
  }, [status]);
  return (
    <output className="visually-hidden" data-testid="chat-turn-ended">
      {ended === 'completed' || ended === 'idle'
        ? t('智能体回复完了', 'The agent has finished replying')
        : ended === 'interrupted'
          ? t('这一轮停止了', 'This turn was stopped')
          : ended === 'failed'
            ? t('这一轮没有答完', 'This turn did not finish')
            : ''}
    </output>
  );
}
