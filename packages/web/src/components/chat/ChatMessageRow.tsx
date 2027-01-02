import type { ChatAgentKind } from '@nexttime/shared';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import {
  type ActionRequestRowLike,
  actionCardFromPendingContent,
  isDecidable,
  isPendingCardMessage,
} from '../../lib/action-card.js';
import { messageRoleLabel } from '../../lib/chat-messages.js';
import { isReplyFailure } from '../../lib/chat-thread.js';
import type { CapabilityCaller, PushSource } from '../../lib/clients.js';
import { formatDateTime, formatTime } from '../../lib/format.js';
import type { ActionRequestDecisionFields } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { type LatestGoalStatus, systemStatusLineFromMessage } from '../../lib/system-status.js';
import { triggerProposalFromMessage } from '../../lib/triggers.js';
import type { ChatMessage } from '../../lib/ws-client.js';
import { ActionRequestCard, type ActionRequestCardProps } from '../ActionRequestCard.js';
import { SystemStatusLineView } from '../SystemStatusLineView.js';
import { resourceScopeLabel } from '../approvals/useDirectoryNames.js';
import { useResolveRefs } from '../kit/ref-chip.js';
import { GoalProposalCard } from './GoalProposalCard.js';
import { UserMessageActions } from './MessageActions.js';
import { MessageBody } from './MessageBody.js';
import { MessageReferences } from './MessageReferences.js';
import { ReplyLead } from './ReplyLead.js';
import { TriggerProposalCard } from './TriggerProposalCard.js';
import { UserMessageText } from './UserMessageText.js';
import { type ChatGoalRead, chatGoalLabel } from './useChatGoals.js';

export interface ChatMessageRowProps {
  readonly message: ChatMessage;
  readonly http: CapabilityCaller;
  /** The chat's socket, for a card that follows what it shows (a scheduled task's proposal). */
  readonly pushes?: PushSource;
  readonly actionStatusOverrides: Readonly<Record<string, string>>;
  readonly latestActionStatus: ReadonlyMap<string, string>;
  readonly cardErrors: Readonly<Record<string, unknown>>;
  readonly canAlwaysAllow: boolean;
  readonly canDecide: boolean;
  /** The reader's own principal (`hooks/useWorkspaceIdentity`), when known. */
  readonly viewerId?: string | null;
  readonly onApprove: (
    id: string,
    options: { readonly reason: string | undefined; readonly alwaysAllow: boolean },
  ) => Promise<void>;
  readonly onReject: (id: string, reason: string | undefined) => Promise<void>;
  /** Absent when the reader cannot open an approval (`hooks/useCanOpen`): no entry leads there. */
  readonly onOpenApproval?: (actionRequestId: string) => void;
  readonly onOpenTask: (taskId: string) => void;
  /** S11 GO5e-2: each goal's latest status in this chat (`latestGoalStatuses`), for a proposal
   *  card once its goal has moved on. */
  readonly latestGoalStatus: ReadonlyMap<string, LatestGoalStatus>;
  /** The goals this chat names, each read once (`useChatGoals`). */
  readonly goals: ReadonlyMap<string, ChatGoalRead>;
  readonly onOpenGoal: (goalRunId: string) => void;
  /** S11 AA4c-3: whose replies these are — an admin chat's come from the admin agent. */
  readonly agentKind?: ChatAgentKind;
  /** Batch 13a — for the agent's reply, or the notice why there is none: the tool calls that came
   *  before it, whether the block above is the same reply (no second lead), and whether its Turn
   *  was stopped. */
  readonly tools?: ReactNode;
  readonly continued?: boolean;
  readonly stopped?: boolean;
  /** Batch 13b: puts a text into the message box; absent when nothing can be sent here. */
  readonly onWrite?: (text: string) => void;
}

/**
 * components/chat/ChatMessageRow: one row of `ChatPage`'s thread — an inline approval card
 * (`system.action_pending`, on the shared `ui/ApprovalCard` via `ActionRequestCard`), a compact
 * system notice (`system.action_update` / `system.task_update`, `SystemStatusLineView`) that opens
 * the matching Approvals/Tasks drawer, a goal's proposal (`GoalProposalCard`) or one of its later
 * milestones (a status line opening the goal's page; S11 GO5e-2), a scheduled task the entry agent
 * proposed (`TriggerProposalCard`, confirmed or turned down on the card; S11 TR3c), or an ordinary
 * message body. Split out of `ChatPage` itself
 * (console redesign P1) because, unlike the rest of that page's JSX, it imports nothing from
 * `components/ui/*` and can live in its own file under the guard `scripts/guards/
 * legacy-ui-importers.json` sets for new files.
 */
export function ChatMessageRow({
  message,
  http,
  pushes,
  actionStatusOverrides,
  latestActionStatus,
  cardErrors,
  canAlwaysAllow,
  canDecide,
  viewerId,
  onApprove,
  onReject,
  onOpenApproval,
  onOpenTask,
  latestGoalStatus,
  goals,
  onOpenGoal,
  agentKind,
  tools,
  continued = false,
  stopped = false,
  onWrite,
}: ChatMessageRowProps) {
  const t = useT();
  if (isPendingCardMessage(message) && message.content) {
    const card = actionCardFromPendingContent(message.content);
    if (card) {
      const effectiveStatus =
        actionStatusOverrides[card.actionRequestId] ??
        latestActionStatus.get(card.actionRequestId) ??
        card.status;
      return (
        <ChatActionCard
          key={message.sequence}
          http={http}
          card={{ ...card, status: effectiveStatus }}
          error={cardErrors[card.actionRequestId] ?? null}
          onApprove={onApprove}
          onReject={onReject}
          canAlwaysAllow={canAlwaysAllow}
          canDecide={canDecide}
          callerPrincipalId={viewerId ?? null}
        />
      );
    }
  }
  const triggerProposal = triggerProposalFromMessage(message);
  if (triggerProposal) {
    return (
      <TriggerProposalCard
        key={message.sequence}
        http={http}
        pushes={pushes}
        proposal={triggerProposal}
        viewerId={viewerId ?? null}
        createdAt={message.createdAt}
      />
    );
  }
  const statusLine = systemStatusLineFromMessage(message);
  if (statusLine?.variant === 'goal_update' && statusLine.change === 'propose') {
    return (
      <GoalProposalCard
        key={message.sequence}
        goalRunId={statusLine.goalRunId}
        read={goals.get(statusLine.goalRunId)}
        latestStatus={latestGoalStatus.get(statusLine.goalRunId)}
        viewerId={viewerId ?? null}
        createdAt={message.createdAt}
        onOpenGoal={onOpenGoal}
      />
    );
  }
  const lead = continued ? null : (
    <ReplyLead
      agentKind={agentKind}
      state={stopped ? 'stopped' : undefined}
      at={message.createdAt}
    />
  );
  if (statusLine && isReplyFailure(message)) {
    // Why there is no reply, where the reply would stand.
    return (
      <div className="message message-notice">
        {lead}
        {tools}
        <SystemStatusLineView agentKind={agentKind} line={statusLine} />
      </div>
    );
  }
  if (statusLine) {
    const goalRunId =
      statusLine.variant === 'goal_update'
        ? statusLine.goalRunId
        : statusLine.variant === 'task_update'
          ? statusLine.goalStep?.goalRunId
          : undefined;
    return (
      <SystemStatusLineView
        agentKind={agentKind}
        goalLabel={goalRunId ? chatGoalLabel(goals.get(goalRunId), t) : undefined}
        key={message.sequence}
        line={statusLine}
        onOpen={
          statusLine.variant === 'action_update'
            ? onOpenApproval
              ? () => onOpenApproval(statusLine.actionRequestId)
              : undefined
            : statusLine.variant === 'goal_update'
              ? () => onOpenGoal(statusLine.goalRunId)
              : statusLine.variant === 'task_update'
                ? () => onOpenTask(statusLine.taskId)
                : undefined
        }
      />
    );
  }
  return (
    <div
      key={message.sequence}
      className={`message message-${message.role}`}
      data-role={message.role}
      data-sequence={message.sequence}
    >
      {message.role === 'assistant' ? (
        <>
          {lead}
          {tools}
          <MessageBody messageRole={message.role} text={message.text} />
          <MessageReferences http={http} text={message.text} turnId={message.turnId} />
        </>
      ) : (
        <>
          {message.role === 'user' ? (
            <UserMessageText text={message.text} />
          ) : (
            <MessageBody messageRole={message.role} text={message.text} />
          )}
          <div className="message-meta">
            {message.role === 'user' ? (
              <UserMessageActions text={message.text} onWrite={onWrite} />
            ) : null}
            {/* Its side and its fill say whose it is; a screen reader is told. */}
            <span className={message.role === 'user' ? 'visually-hidden' : undefined}>
              {messageRoleLabel(message.role, t, agentKind)}
            </span>
            <time title={formatDateTime(message.createdAt)}>{formatTime(message.createdAt)}</time>
          </div>
        </>
      )}
    </div>
  );
}

/** The governance fields a chat message's card lacks (`lib/action-card`): whether it may be
 *  self-decided, which definition it was made under, (legacy 245 d) the policy that sent it to
 *  approval, (legacy 513) whether the requester has connected their own account on the gate, and
 *  (GO19b) the goal step it is — `system.action_pending` carries none of them. */
type CardGovernance = Pick<
  ActionRequestRowLike,
  | 'onBehalfOf'
  | 'requesterCanApprove'
  | 'publishedDefinition'
  | 'policyDecision'
  | 'onBehalfOfAccount'
  | 'fromGoalStep'
  | 'fromTrigger'
  | 'params'
> &
  Pick<ActionRequestDecisionFields, 'decidedBy' | 'decidedAt' | 'decisionReason'>;

/** `true` once the element has been on screen, and at once where the browser cannot tell. */
function useSeen(ref: { readonly current: HTMLElement | null }): boolean {
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const element = ref.current;
    if (seen || element === null) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, seen]);
  return seen;
}

/**
 * A chat card the reader may decide, completed from its `get_action` row (dead-end sweep of
 * #592): a persisted `system.action_pending` message carries neither the self-approval rule nor
 * the published definition, so without the row the card would offer decisions or "总是允许" the
 * kernel must refuse. One read per decidable card; until it lands "总是允许" is simply not offered.
 * The request's parameters come from the row too (legacy 1242): the card can be approved once they
 * are on it, and offers to read again when they could not be read.
 *
 * A decided card reads the same row for who decided it and why (batch 11a), once it comes into
 * view — a long conversation does not ask for every request it ever held — and again when its
 * status moves on.
 */
function ChatActionCard({
  http,
  card,
  ...rest
}: ActionRequestCardProps & { readonly http: CapabilityCaller }) {
  const roleGetsAction = useRoleCan(http)('get_action');
  const canGetAction = roleGetsAction === true;
  const root = useRef<HTMLDivElement>(null);
  const seen = useSeen(root);
  const pending = isDecidable(card.status);
  const wanted = card.isHolder && canGetAction && (pending ? rest.canDecide : seen);
  const [governance, setGovernance] = useState<CardGovernance | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const id = card.actionRequestId;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `card.status` and `attempt` are triggers — the row read while the request was pending says nothing of its decision, and 「重试」 reads again.
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    setUnreadable(false);
    http
      .call<ActionRequestRowLike & ActionRequestDecisionFields>('get_action', {
        actionRequestId: id,
      })
      .then((row) => {
        if (!live) return;
        setGovernance({
          ...(row.onBehalfOf !== undefined ? { onBehalfOf: row.onBehalfOf } : {}),
          ...(row.requesterCanApprove !== undefined
            ? { requesterCanApprove: row.requesterCanApprove }
            : {}),
          ...(row.publishedDefinition !== undefined
            ? { publishedDefinition: row.publishedDefinition }
            : {}),
          ...(row.policyDecision ? { policyDecision: row.policyDecision } : {}),
          ...(row.onBehalfOfAccount ? { onBehalfOfAccount: row.onBehalfOfAccount } : {}),
          ...(row.fromGoalStep ? { fromGoalStep: row.fromGoalStep } : {}),
          ...(row.fromTrigger ? { fromTrigger: row.fromTrigger } : {}),
          params: row.params,
          decidedBy: row.decidedBy,
          decidedAt: row.decidedAt,
          decisionReason: row.decisionReason,
        });
      })
      // Unreadable: the card keeps its decisions, offers no "总是允许", and links to the page; a
      // decided one says how it ended without saying who decided.
      .catch(() => {
        if (live) setUnreadable(true);
      });
    return () => {
      live = false;
    };
  }, [http, id, wanted, card.status, attempt]);
  const decidedBy = pending ? null : (governance?.decidedBy ?? null);
  // The gate is named only where the request's scope is the gate itself.
  const wholeGate =
    !pending && wanted && card.gatekeeperId !== '' && resourceScopeLabel(card, undefined) === null;
  const ids = [
    ...(decidedBy !== null ? [decidedBy] : []),
    ...(wholeGate ? [card.gatekeeperId] : []),
  ];
  const names = useResolveRefs(ids.length > 0 ? http : undefined, ids);
  return (
    <ActionRequestCard
      {...rest}
      rootRef={root}
      paramsReading={
        wanted ? governance === null && !unreadable : rest.canDecide && roleGetsAction === null
      }
      onRetryParams={wanted ? () => setAttempt((n) => n + 1) : undefined}
      gatekeeperName={wholeGate ? (names.get(card.gatekeeperId)?.name ?? null) : null}
      decision={
        decidedBy !== null
          ? {
              decidedBy,
              name: names.get(decidedBy)?.name ?? null,
              decidedAt: governance?.decidedAt ?? null,
              reason: governance?.decisionReason ?? null,
            }
          : null
      }
      card={
        governance
          ? {
              ...card,
              params: governance.params ?? card.params,
              onBehalfOf: governance.onBehalfOf ?? card.onBehalfOf,
              ...(governance.requesterCanApprove !== undefined
                ? { requesterCanApprove: governance.requesterCanApprove }
                : {}),
              ...(governance.publishedDefinition !== undefined
                ? { publishedDefinition: governance.publishedDefinition }
                : {}),
              policyDecision: card.policyDecision ?? governance.policyDecision,
              ...(governance.onBehalfOfAccount
                ? { onBehalfOfAccount: governance.onBehalfOfAccount }
                : {}),
              ...(governance.fromGoalStep ? { fromGoalStep: governance.fromGoalStep } : {}),
              ...(governance.fromTrigger ? { fromTrigger: governance.fromTrigger } : {}),
            }
          : card
      }
    />
  );
}
