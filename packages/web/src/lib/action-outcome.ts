import {
  ACTION_REQUEST_FAILURE_KIND_VALUES,
  type ActionRequestFailureKind,
  clipCodePoints,
  failureKindOfReason,
  toolResultJsonValue,
  visibleText,
} from '@nexttime/shared';
import { withPlaintextTlsHint } from './errors.js';
import { actionKindTagText } from './format.js';
import type { Translate } from './i18n.js';
import { type ActionTargetFields, actionTargetText } from './queue-scope.js';

/**
 * lib/action-outcome (legacy 287, UX acceptance of #586): one reading of where a gate action
 * stands, shared by the chat's tool row (`components/ToolCallRowView`) and the approvals pages, so
 * the chip, the notice and the raw result never say different things about the same request.
 *
 * A `failed` request says which kind of failure it was in `failureKind` (S11 GO1, the row's own
 * column): `not_delivered` (it never reached the gate, nothing ran), `refused` (the platform or the
 * gate said no, or its target answered with an error), `outcome_unknown` (it may have run). A tool
 * result from before that field reads its kind from its reason the way the 0021 backfill reads old
 * rows (shared `failureKindOfReason`): not delivered or refused only when the reason's code says
 * nothing ran, outcome unknown otherwise (review of #601, M1). An `executing` row whose call
 * got no answer carries `outcomeInDoubt`; an approved row held back by an earlier one carries
 * `queuedBehind` (`ActionRequestWireSchema`).
 */

/** `ActionRequestWireSchema.outcomeInDoubt` / `queuedBehind` / `target`
 *  (packages/shared/src/wire/governance.ts). */
export interface ActionWaitingFields {
  readonly outcomeInDoubt?: { readonly since: string; readonly reason: string | null } | null;
  readonly queuedBehind?: {
    readonly status: 'pending_approval' | 'executing';
    readonly outcomeInDoubt: boolean;
    /** S11 GO12: `target` — held back on the same instance; `gate` — a request on the whole
     *  system is involved. Absent from an older kernel: read as the whole system. */
    readonly scope?: 'target' | 'gate';
  } | null;
  /** S11 GO12: the instance it acts on; `null` — the whole system; absent from an older kernel. */
  readonly target?: ActionTargetFields | null;
}

export type ActionOutcomeKind =
  /** executed / verified. */
  | 'done'
  /** failed, and nothing ran (`failureKind: 'not_delivered'`). Safe to request again. */
  | 'not_run'
  /** failed with `outcome_unknown`: it may have run. Check the target before anything else. */
  | 'outcome_unknown'
  /** failed: refused, by the platform or the gate, or its target answered with an error
   *  (`failureKind: 'refused'`). */
  | 'failed'
  /** executing with no answer from the gate yet: the platform will ask the gate. */
  | 'in_doubt'
  | 'running'
  /** approved / auto_approved, not run yet. */
  | 'queued'
  | 'pending_approval'
  | 'rejected'
  | 'expired'
  /** taken back before it ran (S11 GO1): its step was cancelled or revised away. */
  | 'withdrawn';

export interface ActionOutcome extends ActionWaitingFields {
  readonly kind: ActionOutcomeKind;
  readonly status: string;
  /** The ActionRequest's id, when the result shows it. */
  readonly id?: string;
}

/** What each failure kind reads as (S11 GO1). */
const FAILURE_KIND_OUTCOME: Readonly<Record<ActionRequestFailureKind, ActionOutcomeKind>> = {
  not_delivered: 'not_run',
  refused: 'failed',
  outcome_unknown: 'outcome_unknown',
};
const STATUS_NAME = /^[a-z_]+$/;

/** Where the blanks after `from` end. */
function skipBlanks(text: string, from: number): number {
  let at = from;
  while (at < text.length && ' \t\n\r'.includes(text[at] as string)) at += 1;
  return at;
}

/** The JSON string starting at `from` (its opening quote): its content as written, where it ends,
 *  and whether it is closed before the text ends. */
function stringAt(text: string, from: number): { raw: string; end: number; closed: boolean } {
  let at = from + 1;
  while (at < text.length && text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
  return at < text.length
    ? { raw: text.slice(from + 1, at), end: at + 1, closed: true }
    : { raw: text.slice(from + 1), end: text.length, closed: false };
}

/** Where the object or array starting at `from` ends, or `undefined` when the text ends first. */
function nestedEnd(text: string, from: number): number | undefined {
  let depth = 0;
  for (let at = from; at < text.length; ) {
    const c = text[at];
    if (c === '"') {
      const string = stringAt(text, at);
      if (!string.closed) return undefined;
      at = string.end;
      continue;
    }
    if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) return at + 1;
    }
    at += 1;
  }
  return undefined;
}

/** The top-level fields of the JSON object `text` starts with, in order, as far as the text shows
 *  them: a string's content as written (to where the text ends, when it ends inside it), `{` or
 *  `[` for an object or an array, any other value as it stands. It reads a preview cut short, or a
 *  result cut by characters, without parsing it; indented text (a row from before legacy 967) and
 *  compact text (the Worker's tool since then) read alike. */
export function topLevelFieldsOf(text: string): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  let at = skipBlanks(text, 0);
  if (text[at] !== '{') return fields;
  at += 1;
  for (;;) {
    at = skipBlanks(text, at);
    if (text[at] !== '"') return fields;
    const key = stringAt(text, at);
    if (!key.closed) return fields;
    at = skipBlanks(text, key.end);
    if (text[at] !== ':') return fields;
    at = skipBlanks(text, at + 1);
    const c = text[at];
    if (c === undefined) return fields;
    let name: string;
    try {
      name = JSON.parse(`"${key.raw}"`) as string;
    } catch {
      return fields;
    }
    if (c === '"') {
      const value = stringAt(text, at);
      fields.set(name, value.raw);
      if (!value.closed) return fields;
      at = value.end;
    } else if (c === '{' || c === '[') {
      fields.set(name, c);
      const end = nestedEnd(text, at);
      if (end === undefined) return fields;
      at = end;
    } else {
      let end = at;
      while (end < text.length && !',}] \t\n\r'.includes(text[end] as string)) end += 1;
      fields.set(name, text.slice(at, end));
      at = end;
    }
    at = skipBlanks(text, at);
    if (text[at] !== ',') return fields;
    at += 1;
  }
}

/** `value` as a failure kind, or `undefined` for anything else (an older result has none). */
export function failureKindOf(value: unknown): ActionRequestFailureKind | undefined {
  return typeof value === 'string' &&
    (ACTION_REQUEST_FAILURE_KIND_VALUES as readonly string[]).includes(value)
    ? (value as ActionRequestFailureKind)
    : undefined;
}

/** A preview's reason as text — `null` when there is none; what a cut-short preview still shows
 *  (enough for its code: a reason cut before it ends reads as outcome unknown). */
function previewReason(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

function kindOf(
  status: string,
  failureKind: ActionRequestFailureKind | undefined,
  reason: string | null,
  inDoubt: boolean,
): ActionOutcomeKind | null {
  switch (status) {
    case 'executed':
    case 'verified':
      return 'done';
    case 'failed':
      return FAILURE_KIND_OUTCOME[failureKind ?? failureKindOfReason(reason)];
    case 'executing':
      return inDoubt ? 'in_doubt' : 'running';
    case 'approved':
    case 'auto_approved':
      return 'queued';
    case 'pending_approval':
      return 'pending_approval';
    case 'rejected':
      return 'rejected';
    case 'expired':
      return 'expired';
    case 'withdrawn':
      return 'withdrawn';
    default:
      return null;
  }
}

/** The ActionRequest outcome object (`{id, status, …}`) a tool result carries, if any: the
 *  capability result itself, pi's `{content, details}` wrapper around it, or the text of its first
 *  content block. */
function outcomeObjectOf(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 2 || value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id === 'string' && typeof record.status === 'string') return record;
  const details = outcomeObjectOf(record.details, depth + 1);
  if (details) return details;
  const content = record.content;
  if (Array.isArray(content)) {
    const first = content[0] as { text?: unknown } | undefined;
    if (typeof first?.text === 'string') {
      const json = toolResultJsonValue(first.text);
      return json ? outcomeObjectOf(json.value, depth + 1) : null;
    }
  }
  return null;
}

/** Where a `request_action` tool result says the action stands — `null` for any other result
 *  (an observe call's data, a pending approval's simulated effect, which is not the outcome
 *  object). Reads the JSON when it parses, the text whole or before its note line (a result the
 *  Worker's tool shortened, legacy 967); a preview cut short, or a result cut by characters, falls
 *  back to the top-level `id` and `status` it starts with, and the reason code, `failureKind` and
 *  `outcomeInDoubt` it still shows — only its own, never ones inside a simulated effect or the
 *  gate's data. */
export function actionOutcomeOfToolResult(text: string): ActionOutcome | null {
  const parsed = toolResultJsonValue(text)?.value;
  const object = outcomeObjectOf(parsed);
  if (object) {
    const status = object.status as string;
    const reason = typeof object.reason === 'string' ? object.reason : null;
    const waiting = object as ActionWaitingFields;
    const kind = kindOf(
      status,
      failureKindOf(object.failureKind),
      reason,
      Boolean(waiting.outcomeInDoubt),
    );
    return kind
      ? {
          kind,
          status,
          id: object.id as string,
          outcomeInDoubt: waiting.outcomeInDoubt ?? null,
          queuedBehind: waiting.queuedBehind ?? null,
          ...(waiting.target !== undefined ? { target: waiting.target } : {}),
        }
      : null;
  }
  const fields = topLevelFieldsOf(text);
  const [first, second] = fields.keys();
  const id = fields.get('id');
  const status = fields.get('status');
  if (first !== 'id' || second !== 'status' || id === undefined || status === undefined) {
    return null;
  }
  if (!STATUS_NAME.test(status)) return null;
  const kind = kindOf(
    status,
    failureKindOf(fields.get('failureKind')),
    previewReason(fields.get('reason')),
    fields.get('outcomeInDoubt') === '{',
  );
  return kind ? { kind, status, id } : null;
}

/** The chip a tool row shows for an action outcome — the same words as its notice. */
export function actionOutcomeChip(
  outcome: ActionOutcome,
  t: Translate,
): { readonly className: string; readonly label: string } {
  switch (outcome.kind) {
    case 'done':
      return { className: 'chip-neutral', label: t('完成', 'done') };
    case 'not_run':
      return { className: 'chip-neutral', label: t('没执行', 'did not run') };
    case 'outcome_unknown':
      return { className: 'chip-danger', label: t('结果不明', 'outcome unknown') };
    case 'failed':
      return { className: 'chip-danger', label: t('失败', 'failed') };
    case 'in_doubt':
      return { className: 'chip-warn', label: t('结果不明·查询中', 'outcome unknown · asking') };
    case 'running':
      return { className: 'chip-info', label: t('执行中', 'running') };
    case 'queued':
      return { className: 'chip-neutral', label: t('排队中', 'queued') };
    case 'pending_approval':
      return { className: 'chip-warn', label: t('待审批', 'awaiting approval') };
    case 'rejected':
      return { className: 'chip-danger', label: t('已拒绝', 'rejected') };
    case 'expired':
      return { className: 'chip-neutral', label: t('已过期', 'expired') };
    case 'withdrawn':
      return { className: 'chip-neutral', label: t('已撤回', 'withdrawn') };
  }
}

/**
 * S11 GO1: what a failed request's kind means for the reader (and, legacy 328, a withdrawn one), for the approvals pages and the chat
 * status line — `short` for a list row, `title` + `message` for a detail pane. `danger` only for
 * "outcome unknown", the one a person must check before doing anything (`kit/notice`'s "an action
 * that may already have run"); `null` when the row is not failed / compensated or carries no kind.
 * `check` names what to check where, when the caller knows it (UX acceptance of #586, P2-2 / P3-2):
 * the system by name and the action with its target, so "outcome unknown" says exactly what to look
 * at.
 */
export function failureReading(
  row: {
    readonly status: string;
    readonly failureKind?: string | null;
    readonly approvalDecisionId?: string | null;
    readonly policyDecision?: string | null;
  },
  t: Translate,
  check?: { readonly system?: string | null; readonly action?: string | null },
): {
  readonly kind: ActionRequestFailureKind | 'withdrawn';
  readonly tone: 'danger' | 'info';
  readonly short: string;
  readonly title: string;
  readonly message: string;
} | null {
  // Legacy 328 (UX acceptance of #601, P2-2): a withdrawn request ended without running — say why
  // and that nothing is owed, not only 「已撤回」. Never `executing` (the transition table refuses it).
  if (row.status === 'withdrawn') {
    // Legacy 341 (UX acceptance of #609, P3-1): only the case that happened — approved (by a
    // person, or by policy) before it was withdrawn, or still waiting for a decision; a row that
    // does not say which gets neither.
    const approved =
      typeof row.approvalDecisionId === 'string' || row.policyDecision === 'allow'
        ? true
        : row.policyDecision === 'require_approval'
          ? false
          : null;
    const owed =
      approved === true
        ? t('它已经批准过，但不会再执行。', 'It had been approved, and it will not run now.')
        : approved === false
          ? t(
              '撤回时它还在等审批，现在不用再决定了。',
              'It was waiting for a decision, and none is needed now.',
            )
          : '';
    return {
      kind: 'withdrawn',
      tone: 'info',
      short: t('什么都没执行，不需要处理', 'Nothing ran — nothing to do'),
      title: t('已撤回：什么都没执行', 'Withdrawn: nothing ran'),
      message: t(
        `它所属的步骤被取消，或在计划修订中被移除，平台在它执行之前把它撤回了。目标系统没有任何变化，不需要处理。${owed}`,
        `Its step was cancelled or removed when the plan was revised, so the platform took it back before it ran. Nothing changed on the target system and nothing is needed. ${owed}`.trimEnd(),
      ),
    };
  }
  if (row.status !== 'failed' && row.status !== 'compensated') return null;
  const kind = failureKindOf(row.failureKind);
  switch (kind) {
    case 'not_delivered':
      return {
        kind,
        tone: 'info',
        short: t('没发出，什么都没执行', 'Not sent — nothing ran'),
        title: t(
          '请求没有到达门，什么都没执行',
          'The request never reached the gate — nothing ran',
        ),
        message: t(
          '连不上门、平台无法向门认证，或门确认从没收到这次请求。目标系统没有任何变化；仍然需要的话，可以重新发起。',
          'The gate could not be reached, the platform could not authenticate to it, or the gate confirmed it never received this request. Nothing changed on the target system; request it again if it is still wanted.',
        ),
      };
    case 'refused':
      return {
        kind,
        tone: 'info',
        short: t('被拒绝或执行失败', 'Refused or failed'),
        title: t(
          '平台或门明确答复：不执行或执行失败',
          'The platform or the gate answered: refused, or it failed',
        ),
        message: t(
          '例如操作已被停用、批准的定义已不存在、门拒绝了参数或凭据、目标不在平台管理员允许这个门改动的范围里，或目标系统返回了错误。原样重试会得到同样的结果：先按原因处理，再决定是否重新发起。',
          'For example the Operation was disabled, the approved definition is gone, the gate refused the parameters or had no credential, the target is not one a platform administrator allows this gate to change, or the target system answered with an error. Asking again unchanged gets the same answer: deal with the reason first, then decide whether to request it again.',
        ),
      };
    case 'outcome_unknown':
      return {
        kind,
        tone: 'danger',
        short: t('结果不明，需要核对', 'Outcome unknown — check it'),
        title: t('结果不明：动作可能已经执行', 'Outcome unknown: the action may have run'),
        message: outcomeUnknownMessage(t, check?.system ?? undefined, check?.action ?? undefined),
      };
    default:
      return null;
  }
}

/** The "outcome unknown" next step, naming the system and the action when known. */
function outcomeUnknownMessage(t: Translate, system?: string, action?: string): string {
  const where = system
    ? t(`到 ${system} 上`, `on ${system}`)
    : t('到目标系统', 'on the target system');
  const what = action
    ? t(`核对 ${action}${/）$/.test(action) ? '' : ' '}是否生效`, `whether ${action} took effect`)
    : t('核对它是否生效', 'whether it took effect');
  return t(
    `平台无法确认这个动作是否生效。不要直接重试：先${where}${what}，再决定要不要重新发起。`,
    `The platform cannot tell whether this action took effect. Do not just retry: check ${where} ${what}, then decide whether to request it again.`,
  );
}

/** Why a request that has not finished is waiting, said in the viewer's language: an `executing`
 *  one in doubt (warn — the platform is still asking the gate, nothing for the reader to do yet;
 *  danger is kept for the final "outcome unknown" a person has to check, UX acceptance of #586),
 *  or an approved one queued behind another request (info). `null` when the row says neither.
 *  Legacy 573: a request still awaiting approval that holds this one back is always ahead of it, so
 *  it is called earlier; a running one may have been requested after it (legacy 565: two that
 *  conflict never run together, whichever came first), so it is only ever 「另一条」. */
export function waitingReason(
  row: { readonly status: string } & ActionWaitingFields,
  t: Translate,
): {
  readonly tone: 'warn' | 'info';
  readonly title: string;
  readonly message: string;
} | null {
  if (row.status === 'executing' && row.outcomeInDoubt) {
    return {
      tone: 'warn',
      title: t(
        '动作结果不明，平台正在向门查询',
        'Outcome unknown — the platform is asking the gate',
      ),
      message: withPlaintextTlsHint(
        t(
          `执行请求发出后没有收到门的答复，动作可能已经执行。平台约 10 分钟后向门查询这次请求，查到就记下结果，从不重新执行；查不到会标为「结果不明」交你核对。${
            row.target
              ? `在这之前，同一个目标（${actionTargetText(row.target, t)}）上的其他请求和作用于整个系统的请求会等它，别的目标上的请求照常执行。`
              : '在这之前，同一个系统上的其他请求都会等它。'
          }`,
          `The call got no answer from the gate after it was sent, so the action may have run. About 10 minutes after the call the platform asks the gate about this request and records what it says — it never runs it again; if the gate cannot say, it is marked "outcome unknown" for you to check. ${
            row.target
              ? `Until then, other requests on the same target (${actionTargetText(row.target, t)}) and requests on the whole system wait for it; requests on other targets run as usual.`
              : 'Until then, other requests on the same system wait for it.'
          }`,
        ),
        row.outcomeInDoubt.reason,
        t,
      ),
    };
  }
  if ((row.status === 'approved' || row.status === 'auto_approved') && row.queuedBehind) {
    const behind = row.queuedBehind;
    if (behind.scope === 'target') {
      return {
        tone: 'info',
        title: t('排队中', 'Queued'),
        message: sameTargetWaiting(behind, row.target, t),
      };
    }
    if (behind.scope === 'gate') {
      return { tone: 'info', title: t('排队中', 'Queued'), message: wholeSystemWaiting(behind, t) };
    }
    return {
      tone: 'info',
      title: t('排队中', 'Queued'),
      message:
        behind.status === 'pending_approval'
          ? t(
              '同一个系统上更早的一条请求还在等审批。同一个系统的请求按提出顺序执行，它有了决定后这条才会执行。',
              'An earlier request on the same system is still awaiting approval. Requests on one system run in the order they were made, so this one runs once that one is decided.',
            )
          : behind.outcomeInDoubt
            ? t(
                '同一个系统上另一条请求结果不明，平台正在向门查询。两条不会同时执行，它有结论后这条才会执行。',
                'Another request on the same system has an unknown outcome and the platform is asking the gate about it. The two never run at the same time, so this one runs once that one is settled.',
              )
            : t(
                '同一个系统上另一条请求正在执行。两条不会同时执行，它结束后这条才会执行。',
                'Another request on the same system is running. The two never run at the same time, so this one runs after it.',
              ),
    };
  }
  return null;
}

type QueuedBehind = NonNullable<ActionWaitingFields['queuedBehind']>;

/** S11 GO12, `scope: 'target'`: another request on the same instance holds it back. */
function sameTargetWaiting(
  behind: QueuedBehind,
  target: ActionTargetFields | null | undefined,
  t: Translate,
): string {
  const zhWhich = target ? `同一个目标（${actionTargetText(target, t)}）` : '同一个目标';
  const enWhich = target ? `the same target (${actionTargetText(target, t)})` : 'the same target';
  return behind.status === 'pending_approval'
    ? t(
        `${zhWhich}上更早的一条请求还在等审批。同一个目标上的请求按提出顺序执行，它有了决定后这条才会执行；别的目标上的请求不受影响。`,
        `An earlier request on ${enWhich} is still awaiting approval. Requests on one target run in the order they were made, so this one runs once that one is decided; requests on other targets are not held up.`,
      )
    : behind.outcomeInDoubt
      ? t(
          `${zhWhich}上另一条请求结果不明，平台正在向门查询。两条不会同时执行，它有结论后这条才会执行。`,
          `Another request on ${enWhich} has an unknown outcome and the platform is asking the gate about it. The two never run at the same time, so this one runs once that one is settled.`,
        )
      : t(
          `${zhWhich}上另一条请求正在执行。两条不会同时执行，它结束后这条才会执行。`,
          `Another request on ${enWhich} is running. The two never run at the same time, so this one runs after it.`,
        );
}

/** S11 GO12, `scope: 'gate'`: a request on the whole system is involved — this one, the one in
 *  the way, or one between them — so it waits as every request of the system did before. */
function wholeSystemWaiting(behind: QueuedBehind, t: Translate): string {
  const zhWhy = '作用于整个系统的请求不和这个系统上的其他请求同时执行，';
  const enWhy = 'A request on the whole system never runs alongside other requests on it, so';
  return behind.status === 'pending_approval'
    ? t(
        `同一个系统上更早的一条请求还在等审批。${zhWhy}它有了决定后这条才会执行。`,
        `An earlier request on the same system is still awaiting approval. ${enWhy} this one runs once that one is decided.`,
      )
    : behind.outcomeInDoubt
      ? t(
          `同一个系统上另一条请求结果不明，平台正在向门查询。${zhWhy}它有结论后这条才会执行。`,
          `Another request on the same system has an unknown outcome and the platform is asking the gate about it. ${enWhy} this one runs once that one is settled.`,
        )
      : t(
          `同一个系统上另一条请求正在执行。${zhWhy}它结束后这条才会执行。`,
          `Another request on the same system is running. ${enWhy} this one runs after it.`,
        );
}

/** The same reason in a few words, for a list row: `null` when the row says neither. */
export function waitingShortLabel(
  row: { readonly status: string } & ActionWaitingFields,
  t: Translate,
): { readonly tone: 'warn' | 'info'; readonly label: string } | null {
  if (row.status === 'executing' && row.outcomeInDoubt) {
    return {
      tone: 'warn',
      label: t('结果不明，平台向门查询中', 'Outcome unknown — the platform is asking the gate'),
    };
  }
  if ((row.status === 'approved' || row.status === 'auto_approved') && row.queuedBehind) {
    const behind = row.queuedBehind;
    if (behind.scope === 'target') {
      return {
        tone: 'info',
        label:
          behind.status === 'pending_approval'
            ? t(
                '排队中：同一目标上更早的请求在等审批',
                'Queued: an earlier request on the same target awaits approval',
              )
            : behind.outcomeInDoubt
              ? t(
                  '排队中：同一目标上另一条请求结果不明',
                  'Queued: another request on the same target has an unknown outcome',
                )
              : t(
                  '排队中：同一目标上另一条请求正在执行',
                  'Queued: another request on the same target is running',
                ),
      };
    }
    return {
      tone: 'info',
      label:
        behind.status === 'pending_approval'
          ? t(
              '排队中：同一系统上更早的请求在等审批',
              'Queued: an earlier request on this system awaits approval',
            )
          : behind.outcomeInDoubt
            ? t(
                '排队中：同一系统上另一条请求结果不明',
                'Queued: another request on this system has an unknown outcome',
              )
            : t(
                '排队中：同一系统上另一条请求正在执行',
                'Queued: another request on this system is running',
              ),
    };
  }
  return null;
}

/** "container.restart（id: media）": the Operation a gate call names and up to three of its
 *  plain parameters, for a sentence that says what to check. From a `request_action` call's
 *  `{operation, params}`, else the tool's own name and arguments. `undefined` when there is no
 *  name to give. */
export function actionTargetLabel(
  toolName: string | undefined,
  args: unknown,
  t: Translate,
): string | undefined {
  let value = args;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = undefined;
    }
  }
  const record =
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  const operation = typeof record?.operation === 'string' ? record.operation : toolName;
  if (operation === undefined || operation === '') return undefined;
  // Legacy 232: the name and values are whatever the model sent — shown visibly (`format.ts`).
  const shownOperation = actionKindTagText(operation);
  const params =
    typeof record?.operation === 'string'
      ? record.params
      : record
        ? Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'gatekeeperId'))
        : undefined;
  const shown =
    params !== null && typeof params === 'object'
      ? Object.entries(params as Record<string, unknown>)
          .filter(
            ([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
          )
          .slice(0, 3)
          .map(([key, v]) => {
            const text = String(v);
            return `${visibleText(key)}: ${visibleText(clipCodePoints(text, 40))}`;
          })
      : [];
  if (shown.length === 0) return shownOperation;
  return t(`${shownOperation}（${shown.join('，')}）`, `${shownOperation} (${shown.join(', ')})`);
}
