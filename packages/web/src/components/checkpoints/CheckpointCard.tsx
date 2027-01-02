import type {
  DecideStepApprovalResultWire,
  StepApprovalDecision,
  StepApprovalDetailWire,
  StepApprovalWire,
} from '@nexttime/shared';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { HttpError } from '../../lib/http-client.js';
import { useT } from '../../lib/i18n.js';
import { agreeingLines } from '../../lib/step-approvals.js';
import { Button } from '../kit/button.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Notice } from '../kit/notice.js';
import { SkeletonRows } from '../kit/skeleton.js';
import {
  CheckpointFacts,
  CheckpointFollowing,
  CheckpointOutcome,
  CheckpointQuestion,
  CheckpointUpstream,
} from './CheckpointParts.js';
import { DecideConfirm } from './DecideConfirm.js';

export interface CheckpointCardProps {
  readonly http: CapabilityCaller;
  readonly stepApprovalId: string;
  readonly readerId: string | null;
  /** The goal's own page: it says the goal's statement itself, and knows whether the goal is
   *  paused. Absent in 审批中心. */
  readonly goal?: { readonly paused: boolean };
  /** Changes when what the card shows may have changed: it is read again. */
  readonly refreshKey?: unknown;
  /** After an answer was taken — what it now is. */
  readonly onDecided: (approval: StepApprovalWire) => void;
  /** It no longer waits (someone else answered, it ran out) and the answer the reader was giving
   *  was not taken. */
  readonly onStale?: () => void;
  /** Whether the reader has an answer's dialog open: the card has to stay until that is settled. */
  readonly onAnswering?: (answering: boolean) => void;
}

const DECISIONS: readonly StepApprovalDecision[] = ['approve', 'reject'];

/** What the reader is told above the card: how their answer went, or why it was not taken. */
type CardNote = 'answered' | 'card_changed' | 'illegal_transition' | 'updated';

/**
 * components/checkpoints/CheckpointCard (GO19a-2, design §8.4, §14): one checkpoint of a goal as
 * the card a person decides by (`get_step_approval`) — the question and who wrote it, whose goal,
 * who decides and until when, what came of asking before, and, for a reader of the goal, what the
 * steps before it reported — with the two answers.
 *
 * What is decided is what was read (I-G15): an answer carries the digest of the card its dialog was
 * opened on, whatever was read since. When the kernel says the card reads otherwise by now, the
 * dialog closes, the card is read again and the person answers anew: nothing is sent again on its
 * own, and the reason they wrote is kept. The goal's page and 审批中心 show this one component.
 */
export function CheckpointCard(props: CheckpointCardProps) {
  const t = useT();
  const reads = useRoleCan(props.http)('get_step_approval');
  if (reads === true) return <LoadedCard {...props} />;
  return reads === null ? (
    <SkeletonRows count={3} label={t('正在读取检查点…', 'Loading the checkpoint…')} />
  ) : null;
}

function LoadedCard({
  http,
  stepApprovalId,
  readerId,
  goal,
  refreshKey,
  onDecided,
  onStale,
  onAnswering,
}: CheckpointCardProps) {
  const t = useT();
  const can = useRoleCan(http);
  const load = useCallback(
    () => http.call<StepApprovalDetailWire>('get_step_approval', { stepApprovalId }),
    [http, stepApprovalId],
  );
  const card = useResource(load);
  const { reload } = card;
  const seenKey = useRef(refreshKey);
  useEffect(() => {
    if (seenKey.current === refreshKey) return;
    seenKey.current = refreshKey;
    void reload();
  }, [refreshKey, reload]);
  const [note, setNote] = useState<CardNote | null>(null);
  const [open, setOpen] = useState<{
    readonly decision: StepApprovalDecision;
    readonly digest: string;
  } | null>(null);
  const [reason, setReason] = useState('');
  const keepReason = useRef(false);
  const deciding = useRef(false);
  const answering = open !== null;
  useEffect(() => onAnswering?.(answering), [answering, onAnswering]);
  // Someone else answered, or its time ran out, while the reader was writing: their dialog goes
  // with the buttons, and that must not pass for an answer taken. Unless it was: the reader's own
  // answer, sent, and only the reply to it lost.
  const read = card.state.status === 'ready' ? card.state.data : null;
  const onPage = goal !== undefined;
  useEffect(() => {
    if (open === null || read === null || read.mayDecide || deciding.current) return;
    const taken =
      read.decidedBy?.id === readerId &&
      read.status === (open.decision === 'approve' ? 'approved' : 'rejected');
    setOpen(null);
    setReason('');
    if (!onPage) setNote(taken ? 'answered' : 'illegal_transition');
    if (taken) onDecided(read);
    else onStale?.();
  }, [open, read, readerId, onPage, onDecided, onStale]);
  // What the card says may change under the reader's eyes (a push reads it again): it says so, and
  // an answer still carries the digest its own dialog opened on. Only while it waits: once settled it
  // no longer lists what the answer lets happen, which is another digest and nothing to read again.
  const shownDigest = useRef<string | null>(null);
  const digest = read?.status === 'pending' ? read.cardDigest : null;
  useEffect(() => {
    if (digest === null) return;
    const before = shownDigest.current;
    shownDigest.current = digest;
    if (before !== null && before !== digest) setNote('updated');
  }, [digest]);
  // The dialog's button may be gone with the answer: focus goes to what is said about it.
  const noteRef = useRef<HTMLOutputElement>(null);
  useEffect(() => {
    if (note !== null && note !== 'updated') noteRef.current?.focus();
  }, [note]);

  if (card.state.status === 'loading') {
    return <SkeletonRows count={3} label={t('正在读取检查点…', 'Loading the checkpoint…')} />;
  }
  if (card.state.status === 'error') {
    return (
      <ErrorBanner
        error={card.state.error}
        title={t('读不到这个检查点', 'Could not read this checkpoint')}
        onRetry={() => void reload()}
        testId="checkpoint-error"
      />
    );
  }
  const { data, refreshing, refreshError } = card.state;

  async function decide(decision: StepApprovalDecision, cardDigest: string): Promise<void> {
    const written = reason.trim();
    let result: DecideStepApprovalResultWire;
    deciding.current = true;
    try {
      result = await http.call<DecideStepApprovalResultWire>('decide_step_approval', {
        stepApprovalId,
        decision,
        cardDigest,
        ...(written !== '' ? { reason: written } : {}),
      });
    } catch (err) {
      const code = err instanceof HttpError ? err.code : undefined;
      if (code !== 'card_changed' && code !== 'illegal_transition') {
        deciding.current = false;
        throw err;
      }
      // Read before the dialog goes, so what stands behind it is already the card as it is.
      await reload();
      keepReason.current = code === 'card_changed';
      // The goal's page says itself what is no longer waiting: the card goes with it.
      if (code === 'card_changed' || goal === undefined) setNote(code);
      if (code === 'illegal_transition') onStale?.();
      settled();
      return;
    }
    await reload();
    if (goal === undefined) setNote('answered');
    onDecided(result.stepApproval);
    settled();
  }

  /** The answer was taken or refused for good. Its button may have gone with the card's re-read,
   *  and the dialog with it, before it could close itself. */
  function settled(): void {
    deciding.current = false;
    setOpen(null);
    if (!keepReason.current) setReason('');
  }

  const answer = (decision: StepApprovalDecision): ReactNode => (
    <DecideConfirm
      key={decision}
      decision={decision}
      prompt={data.prompt}
      open={open?.decision === decision}
      onOpenChange={(next) => {
        if (next) return;
        setOpen(null);
        // What the person dropped does not come back; what a changed card interrupted does.
        if (!keepReason.current) setReason('');
        keepReason.current = false;
      }}
      anchor={
        <Button
          variant={decision === 'approve' ? 'primary' : 'secondary'}
          onClick={() => {
            setNote(null);
            setOpen({ decision, digest: data.cardDigest });
          }}
          data-testid={`checkpoint-${decision}`}
        >
          {decision === 'approve'
            ? t('同意继续', 'Agree, go on')
            : t('不同意，停在这里', 'Disagree, stop here')}
        </Button>
      }
      reason={reason}
      onReason={setReason}
      paused={goal?.paused ?? null}
      following={data.following}
      onConfirm={() => (open === null ? Promise.resolve() : decide(decision, open.digest))}
    />
  );

  return (
    <div
      className="stack"
      data-testid="checkpoint-card"
      data-status={data.status}
      aria-busy={refreshing}
    >
      <output ref={noteRef} tabIndex={-1} aria-live="polite">
        {note === null || (note === 'updated' && data.status !== 'pending') ? null : (
          <Notice tone={note === 'answered' ? 'info' : 'warn'} testId="checkpoint-note">
            {note === 'answered'
              ? t('你的回答已经记下。', 'Your answer is recorded.')
              : note === 'updated'
                ? t(
                    '这个检查点的内容刚刚更新了，决定之前再看一遍。',
                    'This checkpoint was just updated: read it again before you decide.',
                  )
                : note === 'card_changed'
                  ? t(
                      '这个检查点的内容在你打开之后变了，你的回答没有保存。下面已经是新的内容，看过之后再决定。',
                      'This checkpoint changed after you opened it, so your answer was not saved. What is below is current: read it, then decide.',
                    )
                  : t(
                      '这个检查点已经不在等决定了，你的回答没有保存。它的结果见下面。',
                      'This checkpoint no longer waits for a decision, so your answer was not saved. What became of it is below.',
                    )}
          </Notice>
        )}
      </output>
      {refreshError ? <ErrorBanner error={refreshError} onRetry={() => void reload()} /> : null}
      <CheckpointQuestion approval={data} />
      <CheckpointOutcome outcome={data} readerId={readerId} />
      <CheckpointFacts card={data} readerId={readerId} onGoalPage={goal !== undefined} />
      <CheckpointUpstream card={data} />
      <CheckpointFollowing card={data} />
      {data.mayDecide && can('decide_step_approval') !== false ? (
        <div className="stack-s">
          {goal?.paused ? (
            <span className="text-small text-warn" data-testid="checkpoint-goal-paused">
              {t(
                '目标现在是暂停的：可以先决定，但同意之后它不会自己往下走，还要点「继续」。',
                'The goal is paused: you can decide now, but agreeing does not set it going again; it still has to be resumed.',
              )}
            </span>
          ) : null}
          <div className="row-wrap" data-testid="checkpoint-answers">
            {DECISIONS.map((decision) => answer(decision))}
          </div>
          <div className="stack-s text-small wrap-anywhere" data-testid="checkpoint-agreeing">
            {agreeingLines(data.following, t).map((line) => (
              <span
                key={line.key}
                className={line.tone === 'warn' ? 'text-warn' : 'text-3'}
                data-line={line.key}
              >
                {line.text}
                {t('。', '.')}
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
