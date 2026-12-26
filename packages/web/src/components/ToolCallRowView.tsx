import {
  type AvailableGateInstanceWire,
  type OperationMode,
  type ToolCallOutcome,
  visibleText,
} from '@nexttime/shared';
import { type ReactNode, memo } from 'react';
import { useCanOpen } from '../hooks/useCanOpen.js';
import { useCapability, useCapabilityList } from '../hooks/useCapability.js';
import { useRoleCan } from '../hooks/useRoleCan.js';
import {
  type ActionOutcome,
  type ActionOutcomeKind,
  actionOutcomeChip,
  actionOutcomeOfToolResult,
  actionTargetLabel,
  waitingReason,
} from '../lib/action-outcome.js';
import type { CapabilityCaller } from '../lib/clients.js';
import { carriesGateReason, definitionMismatchStep, gateReasonNextStep } from '../lib/errors.js';
import {
  formatDateTimeSecondsRange,
  formatStepDuration,
  formatStepsDuration,
  formatTimeSecondsDated,
  prettyJsonVisible,
  shortId,
} from '../lib/format.js';
import { auditHrefForNode } from '../lib/graph-route.js';
import { sentenceGap, useT } from '../lib/i18n.js';
import { transportKindLabel } from '../lib/labels.js';
import { hrefs } from '../lib/router.js';
import type { ToolCallRow } from '../lib/streaming-reducer.js';
import { type MadeResource, madeResourceOf } from '../lib/tool-call-made.js';
import { handedInForApproval, toolCallMode } from '../lib/tool-call-mode.js';
import { type ToolCallRecord, previewDisplayText } from '../lib/tool-call-record.js';
import { toolLabel, toolTarget } from '../lib/tool-labels.js';
import { useGatekeeperDirectory } from './approvals/useDirectoryNames.js';
import { Icon } from './kit/icon.js';
import { Notice } from './kit/notice.js';
import { RouteLink } from './kit/route-link.js';

/** The `gatekeeperId` a gate call's arguments name — an object, or its JSON text (a persisted
 *  preview; one cut short does not parse and names none). */
function gatekeeperIdOf(args: unknown): string | undefined {
  let value = args;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (value === null || typeof value !== 'object') return undefined;
  const id = (value as { gatekeeperId?: unknown }).gatekeeperId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/** A gate refusal the result names (`operation_definition_mismatch`, an ActionRequest's
 *  `operation_definition_unavailable:` reason, …), said in the viewer's language with what to do —
 *  above the raw result, which stays as the agent saw it (review of #538, G3). With a link to the
 *  system the call went to when its arguments name it (UX acceptance of #538) and the reason is
 *  about that system — not for `unstorable_text`, refused before any system was asked (#602).
 *
 *  Legacy 287 (UX acceptance of #586): "not sent" is a plain note — nothing ran; "outcome unknown"
 *  is the loudest — it may have run — names what to check (`target`) and on which system, says
 *  what the raw `"status": "failed"` below means, and has no link: the system's console page
 *  cannot tell whether the action took effect. */
function GateReasonNote({
  http,
  actionRequestId,
  ...note
}: GateReasonNoteProps & {
  readonly http?: CapabilityCaller;
  readonly actionRequestId?: string;
}) {
  const t = useT();
  const code = gateReasonNextStep(note.text, t)?.code;
  if (http !== undefined && code === 'outcome_unknown') {
    return <NamedGateReasonNote http={http} actionRequestId={actionRequestId} {...note} />;
  }
  if (http !== undefined && code === 'operation_definition_mismatch' && note.gatekeeperId) {
    return <DefinitionMismatchNote http={http} gatekeeperId={note.gatekeeperId} {...note} />;
  }
  return <GateReasonNoteBody {...note} />;
}

/** Legacy 224 ③: a gate-refusal note belongs on a call that went wrong — the call failed, the gate
 *  action it reports failed, or its result reports a gate reason in its `reason` / `code` field. A
 *  successful result that merely mentions a code (a log line, a document about the codes) gets
 *  none. */
const FAILED_ACTION_KINDS: ReadonlySet<ActionOutcomeKind> = new Set([
  'not_run',
  'outcome_unknown',
  'failed',
]);

function showsGateReason(
  callFailed: boolean,
  action: ActionOutcome | null,
  resultText: string,
): boolean {
  return (
    callFailed ||
    (action !== null && FAILED_ACTION_KINDS.has(action.kind)) ||
    carriesGateReason(resultText)
  );
}

const ALL_INSTANCES: Readonly<Record<string, unknown>> = {};

/** UX acceptance of #612 (P2-4): the call names its system, so the note says only what applies to
 *  it — a platform gate's align, or a self-connected gate's 「重新读取门的清单」 — read off
 *  `list_available_gate_instances` (a linked system is one of its rows). A reader who may not
 *  list them, or before the read answers, gets the note covering both. */
function DefinitionMismatchNote({
  http,
  ...note
}: GateReasonNoteProps & { readonly http: CapabilityCaller; readonly gatekeeperId: string }) {
  const t = useT();
  const canList = useRoleCan(http)('list_available_gate_instances') === true;
  const instances = useCapabilityList<AvailableGateInstanceWire>(
    http,
    'list_available_gate_instances',
    ALL_INSTANCES,
    { enabled: canList, autoLoadAll: true },
  );
  const message =
    canList && instances.state.status === 'ready'
      ? definitionMismatchStep(
          instances.state.data.items.some((row) => row.gatekeeperId === note.gatekeeperId)
            ? 'platform'
            : 'self',
          t,
        )
      : undefined;
  return <GateReasonNoteBody {...note} message={message} />;
}

interface GateReasonNoteProps {
  readonly text: string;
  readonly gatekeeperId?: string;
  readonly target?: string;
}

/** An outcome-unknown note that names the system the call went to (UX acceptance of #586, P3):
 *  from the call's own `gatekeeperId` argument (`request_action`), else — a gate tool's arguments
 *  carry none — from the ActionRequest the result names (`get_action`, operator and up; another
 *  reader gets the note without the name). Two systems with one name add the short id. */
function NamedGateReasonNote({
  http,
  actionRequestId,
  ...note
}: GateReasonNoteProps & {
  readonly http: CapabilityCaller;
  readonly actionRequestId?: string;
}) {
  const directory = useGatekeeperDirectory(http);
  const canGetAction = useRoleCan(http)('get_action') === true;
  const lookUp = note.gatekeeperId === undefined && actionRequestId !== undefined && canGetAction;
  const action = useCapability<{ readonly gatekeeperId: string }>(
    http,
    'get_action',
    { actionRequestId: actionRequestId ?? '' },
    { enabled: lookUp },
  );
  const gatekeeperId =
    note.gatekeeperId ??
    (lookUp && action.state.status === 'ready' ? action.state.data.gatekeeperId : undefined);
  const name = gatekeeperId !== undefined ? directory.names.get(gatekeeperId) : undefined;
  const system =
    gatekeeperId !== undefined && name !== undefined
      ? directory.same.has(gatekeeperId)
        ? `${name} · ${shortId(gatekeeperId)}`
        : name
      : undefined;
  return <GateReasonNoteBody {...note} system={system} />;
}

function GateReasonNoteBody({
  text,
  gatekeeperId,
  target,
  system,
  message,
}: GateReasonNoteProps & { readonly system?: string; readonly message?: string }) {
  const t = useT();
  const step = gateReasonNextStep(text, t, target, system);
  if (!step) return null;
  const outcomeUnknown = step.code === 'outcome_unknown';
  return (
    <Notice
      tone={step.tone}
      testId="tool-call-gate-reason"
      icon={outcomeUnknown ? <Icon name="alert" size="s" /> : undefined}
    >
      <span className="stack-s" data-error-code={step.code}>
        <span className="font-medium">{step.title}</span>
        <span>{message ?? step.message}</span>
        {outcomeUnknown ? (
          <span className="text-3" data-testid="tool-call-gate-reason-raw-status">
            {t(
              '下面原始结果里的 "status": "failed" 只表示平台不再跟进这条请求，不表示动作没有执行。',
              'The raw result below says "status": "failed" only because the platform stopped following this request, not because the action did not run.',
            )}
          </span>
        ) : gatekeeperId !== undefined && step.aboutTheSystem ? (
          <a href={hrefs.gatekeeper(gatekeeperId)} data-testid="tool-call-gate-reason-link">
            {t('打开这个系统', 'Open this system')}
          </a>
        ) : null}
      </span>
    </Notice>
  );
}

/** Why an action the result reports has not finished (legacy 287, review of #586): an
 *  `executing` one whose call got no answer (warn — the platform is still asking the gate), or an
 *  approved one held back by an earlier request on the same system. */
function WaitingNote({ outcome }: { readonly outcome: ActionOutcome | null }) {
  const t = useT();
  const reason = outcome ? waitingReason(outcome, t) : null;
  if (!reason) return null;
  return (
    <Notice tone={reason.tone} testId="tool-call-waiting">
      <span className="stack-s">
        <span className="font-medium">{reason.title}</span>
        <span>{reason.message}</span>
      </span>
    </Notice>
  );
}

/** A live row says `ok` where a persisted one says `done`; both are machine-read (tests, e2e). */
type StepState = 'running' | 'ok' | ToolCallOutcome;

/** One step's line: its state, what it did, what about, and — with `aside` — when or how long. The
 *  state is a shape and a word for a screen reader; a call that finished with something left to
 *  know about its action (it waits, its outcome is unknown) keeps the chip that says so. */
function StepSummary({
  name,
  args,
  state,
  action,
  aside,
  showName = false,
  mode = null,
  handedIn = false,
}: {
  readonly name: string | null;
  readonly args: unknown;
  readonly state: StepState;
  readonly action: ActionOutcome | null;
  readonly aside?: ReactNode;
  /** The tool's own name beside its label, where a reader looks for it (the audit page). */
  readonly showName?: boolean;
  /** Whether it read from a gate or asked it to act, where the page says which. */
  readonly mode?: OperationMode | null;
  /** The call handed an action in for approval (`lib/tool-call-mode`): it is over, the action not
   *  done, and what became of it since is not the record's to say. */
  readonly handedIn?: boolean;
}) {
  const t = useT();
  const label = name === null ? null : toolLabel(name, t);
  const target = toolTarget(args);
  const chip = handedIn
    ? { className: 'chip-warn', label: t('已提交审批', 'sent for approval') }
    : action
      ? actionOutcomeChip(action, t)
      : state === 'not_finished'
        ? { className: 'chip-warn', label: t('未完成', 'not finished') }
        : null;
  const word =
    state === 'running'
      ? t('运行中', 'running')
      : state === 'failed'
        ? t('失败', 'failed')
        : t('完成', 'done');
  const tone =
    state === 'running'
      ? 'running'
      : state === 'failed'
        ? 'danger'
        : chip?.className === 'chip-danger'
          ? 'danger'
          : chip?.className === 'chip-warn'
            ? 'warn'
            : 'ok';
  return (
    <summary>
      <span className="tool-call-state" data-tone={tone}>
        {state === 'running' ? (
          <span className="breathing-dot" aria-hidden />
        ) : (
          <Icon
            name={
              handedIn ? 'clock' : state === 'failed' ? 'close' : tone === 'ok' ? 'check' : 'alert'
            }
            size="s"
          />
        )}
        {chip === null ? (
          <span className="visually-hidden" data-tool-outcome={state}>
            {word}
          </span>
        ) : null}
      </span>
      {mode === null ? null : (
        <span
          className={`chip chip-s ${mode === 'observe' ? 'chip-observe' : 'chip-warn'}${
            handedIn ? ' tool-call-mode-told' : ''
          }`}
          data-testid="tool-call-mode"
          data-mode={mode}
        >
          {mode === 'observe' ? t('只读', 'Read-only') : t('执行', 'Execute')}
        </span>
      )}
      {name === null ? (
        <span className="tool-call-label">{t('（未知工具）', '(unknown tool)')}</span>
      ) : label === null ? (
        <span className="tool-call-name">{visibleText(name)}</span>
      ) : (
        <span className="tool-call-label">
          {state === 'running' ? t(`正在${label}`, label) : label}
        </span>
      )}
      {showName && name !== null && label !== null ? (
        <span className="tool-call-name tool-call-target">{visibleText(name)}</span>
      ) : target !== null ? (
        <span className="tool-call-target" title={target}>
          {target}
        </span>
      ) : null}
      {chip ? (
        <span
          className={`chip chip-s ${chip.className}`}
          data-tool-outcome={state}
          data-action-outcome={action?.kind}
        >
          {chip.label}
        </span>
      ) : null}
      {aside}
    </summary>
  );
}

/** The tool's own name, first thing in a step's detail — its line shows the label. */
function ToolName({ name }: { readonly name: string | null }) {
  const t = useT();
  if (name === null || toolLabel(name, t) === null) return null;
  return (
    <span className="text-3 text-small">
      {t('工具', 'Tool')} <span className="mono">{visibleText(name)}</span>
    </span>
  );
}

/** components/ToolCallRowView: one `toolCallStarted`/`toolCallEnded` pair (S1.8 deliverable 1:
 *  "tool-call rows from toolCallStarted/Ended") as one step of the reply's timeline — what it did and
 *  its state on the line, arguments and result inside; a failed one opens by itself. */
export function ToolCallRowView({
  row,
  http,
}: {
  readonly row: ToolCallRow;
  /** Names the system an outcome-unknown note points at; without it the note names none. */
  readonly http?: CapabilityCaller;
}) {
  const t = useT();
  const running = row.status === 'started';
  // W7: a tool call the runtime flagged `isError` reads "failed" instead of "done" — the model saw
  // an error result, which is the single most useful thing to know when reading a transcript.
  const failed = row.status === 'ended' && row.isError === true;
  // Legacy 287 (UX acceptance of #586): a gate action's result says where the action stands, and
  // the chip says the same — not 「完成」 over an action whose outcome is unknown.
  const resultText =
    row.status === 'ended' && row.result !== undefined ? prettyJsonVisible(row.result) : undefined;
  const action =
    row.status === 'ended' && !failed && row.result !== undefined
      ? outcomeOfLiveResult(row.result)
      : null;
  const made = row.status === 'ended' && !failed ? madeResourceOf(row.name, row.result) : null;
  return (
    <details
      className={`tool-call-row tool-call-row-${row.status}${failed ? ' tool-call-row-failed' : ''}`}
      open={failed}
    >
      <StepSummary
        name={row.name}
        args={row.args}
        state={running ? 'running' : failed ? 'failed' : 'ok'}
        action={action}
      />
      <div className="tool-call-detail">
        <ToolName name={row.name} />
        {row.args !== undefined ? (
          <>
            <span className="section-title">{t('参数', 'Arguments')}</span>
            <pre className="code-block">{prettyJsonVisible(row.args)}</pre>
          </>
        ) : null}
        {resultText !== undefined ? (
          <>
            <span className="section-title">{t('结果', 'Result')}</span>
            {showsGateReason(failed, action, resultText) ? (
              <GateReasonNote
                http={http}
                actionRequestId={action?.id}
                text={resultText}
                gatekeeperId={gatekeeperIdOf(row.args)}
                target={actionTargetLabel(row.name, row.args, t)}
              />
            ) : null}
            <WaitingNote outcome={action} />
            {made !== null ? <MadeResourceLink made={made} /> : null}
            <pre className="code-block" data-failed={failed || undefined}>
              {resultText}
            </pre>
          </>
        ) : null}
        {row.args === undefined && (row.status !== 'ended' || row.result === undefined) ? (
          <span className="text-3 text-small">
            {t('未记录参数或结果。', 'No arguments or result recorded.')}
          </span>
        ) : null}
      </div>
    </details>
  );
}

/** A live row's result is pi's `{content, details}` object (redacted), or — from an older
 *  runtime or a test — the capability result itself. */
function outcomeOfLiveResult(result: unknown): ActionOutcome | null {
  return actionOutcomeOfToolResult(typeof result === 'string' ? result : JSON.stringify(result));
}

/** Where the gate action a persisted call reports stands — only for a call that finished: a
 *  failed or unfinished call's chip says so first. */
function actionOutcomeOfRecord(record: ToolCallRecord): ActionOutcome | null {
  return record.outcome === 'done' && record.result
    ? actionOutcomeOfToolResult(record.result.text)
    : null;
}

/** What a persisted call made (`lib/tool-call-made`) — only for one that finished. */
function madeResourceOfRecord(record: ToolCallRecord): MadeResource | null {
  return record.outcome === 'done' && record.result
    ? madeResourceOf(record.name, record.result.text)
    : null;
}

/** S11 AA4e (UX P2-2 on #945), AA5b: where what this call made is looked at next — linked from the
 *  call's own result, not from whatever the model wrote about it: the proposal to review, the Task
 *  to follow, the connection request a person completes. */
function MadeResourceLink({ made }: { readonly made: MadeResource }) {
  const t = useT();
  switch (made.kind) {
    case 'admin_proposal':
      return (
        <span className="text-small" data-testid="tool-call-admin-proposal">
          <RouteLink
            href={hrefs.platformAdminProposals('proposals', made.id)}
            testId="tool-call-admin-proposal-link"
          >
            {t('在 平台 · 管理员提案 查看', 'View it in Platform · Admin proposals')}
          </RouteLink>
        </span>
      );
    case 'task':
      return (
        <span className="text-small" data-testid="tool-call-task">
          <RouteLink href={hrefs.task(made.id)} testId="tool-call-task-link">
            {t('在「任务与定时」查看', 'View it in Tasks & schedules')}
          </RouteLink>
        </span>
      );
    case 'connection_request':
      return (
        <span className="text-small" data-testid="tool-call-connection-request">
          <RouteLink
            href={hrefs.completeConnectionRequest(made.id)}
            testId="tool-call-connection-request-link"
          >
            {t('在 系统与授权 完成这个连接', 'Complete it in Systems & access')}
          </RouteLink>
        </span>
      );
  }
}

/** One persisted tool call (`lib/tool-call-record`) — the same disclosure as a live row, plus what
 *  the kernel did to the preview (cut, values hidden) and when the call started and ended. */
export function PersistedToolCallRowView({
  record,
  http,
  dated = false,
  showMode = false,
}: {
  readonly record: ToolCallRecord;
  readonly http?: CapabilityCaller;
  /** The start carries its date unless it is today (legacy 255: the audit page, where a Turn may
   *  be days old or cross midnight); the chat, read beside its own messages, shows the clock alone. */
  readonly dated?: boolean;
  /** Mark a gate's call as a read or an act (`lib/tool-call-mode`): a Task's page. */
  readonly showMode?: boolean;
}) {
  const t = useT();
  const action = actionOutcomeOfRecord(record);
  const made = madeResourceOfRecord(record);
  return (
    <details
      className={`tool-call-row tool-call-row-${record.outcome}`}
      data-testid="tool-call-record"
      data-tool-call-id={record.toolCallId}
      // Where the reply is read; the audit page and a Task's page list many Turns' calls.
      open={!dated && record.outcome === 'failed'}
    >
      <StepSummary
        name={record.name}
        args={record.args?.truncated ? undefined : record.args?.text}
        state={record.outcome}
        action={action}
        showName={dated}
        mode={showMode ? toolCallMode(record) : null}
        handedIn={handedInForApproval(record)}
        aside={
          record.startedAt && (dated || record.endedAt) ? (
            // Legacy 164 ③: most calls start and end within one minute — how long it took (and,
            // read long after, when it started, to the second); the full instants in the tooltip.
            <span
              className="tool-call-time"
              data-volatile=""
              data-testid="tool-call-time"
              title={formatDateTimeSecondsRange(record.startedAt, record.endedAt)}
            >
              {dated ? <span>{formatTimeSecondsDated(record.startedAt)}</span> : null}
              {dated && record.endedAt ? (
                <>
                  <span className="tool-call-time-sep"> · </span>
                  <span>
                    {t(
                      `用时 ${formatStepDuration(record.startedAt, record.endedAt, t)}`,
                      `took ${formatStepDuration(record.startedAt, record.endedAt, t)}`,
                    )}
                  </span>
                </>
              ) : null}
              {!dated && record.endedAt
                ? formatStepDuration(record.startedAt, record.endedAt, t)
                : null}
            </span>
          ) : undefined
        }
      />
      <div className="tool-call-detail">
        <ToolName name={record.name} />
        {record.args ? (
          <>
            <span className="section-title">{t('参数', 'Arguments')}</span>
            <pre className="code-block">{previewDisplayText(record.args)}</pre>
            {record.args.truncated ? (
              <span className="text-3 text-small">
                {t(
                  `已截断，原文至少 ${record.args.totalChars} 字符`,
                  `Cut short — at least ${record.args.totalChars} characters`,
                )}
              </span>
            ) : null}
          </>
        ) : null}
        {record.result ? (
          <>
            <span className="section-title">{t('结果', 'Result')}</span>
            {showsGateReason(record.outcome === 'failed', action, record.result.text) ? (
              <GateReasonNote
                http={http}
                actionRequestId={action?.id}
                text={record.result.text}
                gatekeeperId={record.args ? gatekeeperIdOf(record.args.text) : undefined}
                target={actionTargetLabel(record.name ?? undefined, record.args?.text, t)}
              />
            ) : null}
            <WaitingNote outcome={action} />
            {made !== null ? <MadeResourceLink made={made} /> : null}
            <pre className="code-block" data-failed={record.outcome === 'failed' || undefined}>
              {previewDisplayText(record.result)}
            </pre>
            {record.result.truncated ? (
              <span className="text-3 text-small">
                {t(
                  `已截断，原文至少 ${record.result.totalChars} 字符`,
                  `Cut short — at least ${record.result.totalChars} characters`,
                )}
              </span>
            ) : null}
          </>
        ) : null}
        {/* Legacy 164 ②: an unfinished call says so whether or not its arguments were recorded. */}
        {record.outcome === 'not_finished' ? (
          <span className="text-3 text-small" data-testid="tool-call-not-finished">
            {t(
              '本轮结束时这次调用还没有结束，没有结果。',
              'The turn ended before this call finished — there is no result.',
            )}
          </span>
        ) : !record.args && !record.result ? (
          <span className="text-3 text-small">
            {t('未记录参数或结果。', 'No arguments or result recorded.')}
          </span>
        ) : null}
        {record.redactedValues > 0 ? (
          <span className="text-3 text-small" data-testid="tool-call-redacted">
            {t(
              `已隐藏 ${record.redactedValues} 处疑似凭据`,
              `${record.redactedValues} credential-like value(s) hidden`,
            )}
          </span>
        ) : null}
      </div>
    </details>
  );
}

/** A Turn's tool calls, folded into one line above its reply — collapsed unless a call failed or
 *  did not finish, which is the case a reader opens it for. Memoized: ChatPage re-renders on every
 *  streamed delta, and `records` (from `chatThread`, memoized on `messages`) keeps its identity
 *  meanwhile, so the history's previews are not re-formatted per delta. */
export const ToolCallGroupView = memo(function ToolCallGroupView({
  records,
  rows = NO_ROWS,
  http,
  turnId = null,
  startedAt,
  endedAt,
}: {
  readonly records: readonly ToolCallRecord[];
  /** Calls of a Turn that is still running whose records have not arrived. */
  readonly rows?: readonly ToolCallRow[];
  readonly http?: CapabilityCaller;
  /** The Turn they belong to, for the link to its record. */
  readonly turnId?: string | null;
  /** When the Turn started and ended, when all its calls are in this one group. */
  readonly startedAt?: string | null;
  readonly endedAt?: string | null;
}) {
  const t = useT();
  const count = records.length + rows.length;
  const failed =
    records.filter((r) => r.outcome === 'failed').length +
    rows.filter((r) => r.isError === true).length;
  const unfinished = records.filter((r) => r.outcome === 'not_finished').length;
  // Legacy 287: an action whose outcome is unknown came back from a call that finished, but it is
  // the case a reader most needs to see — counted and opened like a failure; one the platform is
  // still asking the gate about is counted apart, in the waiting tone.
  const kinds = records.map((r) => actionOutcomeOfRecord(r)?.kind);
  const outcomeUnknown = kinds.filter((kind) => kind === 'outcome_unknown').length;
  const inDoubt = kinds.filter((kind) => kind === 'in_doubt').length;
  // S11 AA4e (UX P2-2 on #945): the proposals this Turn made, linked under the folded calls — the
  // next step after an admin agent proposes is reviewing what it proposed. AA5b: so are the
  // connections it asked for, which a person completes by entering the credential, and the Tasks
  // it started (UX P3-1 on #961: the Task's progress lines follow, but the link to it is here).
  const followUps = records
    .map(madeResourceOfRecord)
    .filter((made): made is MadeResource => made !== null);
  return (
    <>
      <details
        className="tool-call-group"
        open={failed + unfinished + outcomeUnknown + inDoubt > 0}
        data-testid="tool-call-group"
      >
        <summary>
          <Icon name="wrench" size="s" />
          <span>
            {t(`用了 ${count} 个工具`, `Used ${count} tool${count === 1 ? '' : 's'}`)}
            {startedAt && endedAt ? (
              <span data-volatile=""> · {formatStepsDuration(startedAt, endedAt, t)}</span>
            ) : null}
          </span>
          {failed > 0 ? (
            <span className="tool-call-count text-danger">
              {t(`${failed} 个失败`, `${failed} failed`)}
            </span>
          ) : null}
          {unfinished > 0 ? (
            <span className="tool-call-count text-warn">
              {t(`${unfinished} 个未完成`, `${unfinished} not finished`)}
            </span>
          ) : null}
          {outcomeUnknown > 0 ? (
            <span
              className="tool-call-count text-danger"
              data-testid="tool-call-group-outcome-unknown"
            >
              {t(`${outcomeUnknown} 个结果不明`, `${outcomeUnknown} outcome unknown`)}
            </span>
          ) : null}
          {inDoubt > 0 ? (
            <span className="tool-call-count text-warn" data-testid="tool-call-group-in-doubt">
              {t(`${inDoubt} 个结果不明·查询中`, `${inDoubt} outcome unknown · asking`)}
            </span>
          ) : null}
          <Icon name="chevron-right" size="s" className="icon-chevron" />
        </summary>
        <ToolTimeline records={records} rows={rows} http={http}>
          <TimelineFoot turnId={turnId} />
        </ToolTimeline>
      </details>
      {followUps.map((made) =>
        made.kind === 'task' ? (
          <p
            key={made.id}
            className="text-3 text-small"
            data-testid="tool-call-group-task"
            data-task-id={made.id}
          >
            {t('智能体报告已派出一个任务。', 'The agent reports it started a Task.')}
            {sentenceGap(t)}
            <RouteLink href={hrefs.task(made.id)} testId="tool-call-group-task-link">
              {t('在「任务与定时」查看', 'View it in Tasks & schedules')}
            </RouteLink>
          </p>
        ) : made.kind === 'admin_proposal' ? (
          <p
            key={made.id}
            className="text-3 text-small"
            data-testid="tool-call-group-admin-proposal"
            data-proposal-id={made.id}
          >
            {made.title !== null
              ? t(
                  `智能体报告已提出管理员提案「${visibleText(made.title)}」。`,
                  `The agent reports it made the admin proposal “${visibleText(made.title)}”.`,
                )
              : t(
                  '智能体报告已提出一份管理员提案。',
                  'The agent reports it made an admin proposal.',
                )}
            {sentenceGap(t)}
            <RouteLink
              href={hrefs.platformAdminProposals('proposals', made.id)}
              testId="tool-call-group-admin-proposal-link"
            >
              {t('在 平台 · 管理员提案 查看', 'View it in Platform · Admin proposals')}
            </RouteLink>
          </p>
        ) : (
          <p
            key={made.id}
            className="text-3 text-small"
            data-testid="tool-call-group-connection-request"
            data-connection-request-id={made.id}
          >
            {made.connectionKind !== null
              ? t(
                  `智能体报告已申请接入一个 ${transportKindLabel(made.connectionKind, t)} 系统，要由人录入凭证来完成连接。`,
                  `The agent reports it asked to connect a system over ${transportKindLabel(made.connectionKind, t)}; a person completes the connection by entering its credential.`,
                )
              : t(
                  '智能体报告已申请接入一个系统，要由人录入凭证来完成连接。',
                  'The agent reports it asked to connect a system; a person completes the connection by entering its credential.',
                )}
            {sentenceGap(t)}
            <RouteLink
              href={hrefs.completeConnectionRequest(made.id)}
              testId="tool-call-group-connection-request-link"
            >
              {t('在 系统与授权 完成这个连接', 'Complete it in Systems & access')}
            </RouteLink>
          </p>
        ),
      )}
    </>
  );
});

const NO_ROWS: readonly ToolCallRow[] = [];

/** A Turn's calls one under the other, in the order they were made. */
export function ToolTimeline({
  records,
  rows,
  http,
  children,
}: {
  readonly records: readonly ToolCallRecord[];
  readonly rows: readonly ToolCallRow[];
  readonly http?: CapabilityCaller;
  readonly children?: ReactNode;
}) {
  return (
    <div className="tool-calls tool-timeline">
      {records.map((record) => (
        <PersistedToolCallRowView key={record.toolCallId} record={record} http={http} />
      ))}
      {rows.map((row) => (
        <ToolCallRowView key={row.toolCallId} row={row} http={http} />
      ))}
      {children}
    </div>
  );
}

/** Whose account this is, and where the authoritative one is: the Turn's own record in the audit
 *  trail, or the audit page for one that names no Turn (or for who cannot open it). */
function TimelineFoot({ turnId }: { readonly turnId: string | null }) {
  const t = useT();
  const canOpen = useCanOpen();
  return (
    <span className="tool-timeline-foot">
      {t(
        '智能体自己报告的，参数和结果已脱敏、截断。点一行看参数和结果 · ',
        'Reported by the agent; arguments and results are redacted and shortened. Click a line for them · ',
      )}
      {turnId !== null && canOpen(auditHrefForNode(turnId)) !== false ? (
        <RouteLink href={auditHrefForNode(turnId)} className="link-inline">
          {t('在审计里看这一轮', 'See this turn in the audit')}
        </RouteLink>
      ) : (
        <RouteLink href={hrefs.audit()} className="link-inline">
          {t('去审计看权威记录', 'The authoritative record is in the audit')}
        </RouteLink>
      )}
    </span>
  );
}
