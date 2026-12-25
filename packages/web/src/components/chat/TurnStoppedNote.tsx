import type { TurnAttributionWire } from '@nexttime/shared';
import { useT } from '../../lib/i18n.js';
import { Icon } from '../kit/icon.js';

/**
 * components/chat/TurnStoppedNote: under a Turn that was stopped, that it was, and whether the text
 * above is all there is. Read from the Turn itself, so it is still there after a reload (legacy
 * 1199: a message taken out of the queue had no word of explanation left). The Turn does not say
 * who or what stopped it: 「你」 only where this page pressed the button.
 */
export function TurnStoppedNote({
  turn,
  byYou,
  replied,
}: {
  readonly turn: TurnAttributionWire;
  readonly byYou: boolean;
  /** Something of its reply is above. */
  readonly replied: boolean;
}) {
  const t = useT();
  const neverStarted = turn.startedAt === null && !replied;
  const text = neverStarted
    ? t(
        '这条消息在排队时取消了，智能体没有处理它。要处理就再发一次。',
        'This message was taken out of the queue; the agent did not work on it. Send it again if you still need it.',
      )
    : byYou
      ? replied
        ? t(
            '你停止了这一轮，上面是已经写出的部分。',
            'You stopped this turn; what it had written is above.',
          )
        : t('你停止了这一轮，它还没有写出回复。', 'You stopped this turn before it wrote a reply.')
      : replied
        ? t(
            '这一轮没有答完就停了，上面是已经写出的部分。',
            'This turn stopped before it finished; what it had written is above.',
          )
        : t(
            '这一轮没有答完就停了，没有写出回复。',
            'This turn stopped before it finished, without a reply.',
          );
  return (
    <p
      className="turn-stopped"
      data-testid="turn-stopped"
      data-turn-id={turn.id}
      data-never-started={neverStarted || undefined}
    >
      <Icon
        name={neverStarted ? 'clock' : 'stop'}
        size="s"
        data-solid={neverStarted ? undefined : ''}
      />
      <span>{text}</span>
    </p>
  );
}
