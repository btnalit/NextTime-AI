import { Fragment } from 'react';
import { auditPayloadShown, formatDateTime, shortId } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { RedactedNote, showsRedaction } from '../kit/redacted-note.js';
import { RouteLink } from '../kit/route-link.js';

/** A non-negative whole number at `record[key]`, else `undefined`. */
function countAt(record: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** S10 E3-1b: what each param an evaluation case write keeps out of its audit copy is called
 *  (`Capability.auditWithheldParamKeys`); anything else is named as sent. */
const WITHHELD_PARAM_LABELS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  title: { zh: '标题', en: 'title' },
  mechanism: { zh: '机制', en: 'mechanism' },
  input: { zh: '输入', en: 'input' },
  fixtures: { zh: '模拟规则', en: 'simulation rules' },
  assertions: { zh: '断言', en: 'assertions' },
};

/** The names in `record[key]` when it is a list of them, else `undefined`. */
function namesAt(record: Readonly<Record<string, unknown>>, key: string): string[] | undefined {
  const value = record[key];
  if (!Array.isArray(value)) return undefined;
  const names = value.filter((item): item is string => typeof item === 'string');
  return names.length > 0 ? names : undefined;
}

/** A removed membership an audit row says no longer belongs to any account
 *  (`detachedPrincipals`), with whose it was (`login`) and where (`workspaceName`) when the row
 *  names them — legacy 725 rows do; a `merge_user` row from before them gives ids only. */
interface DetachedMembership {
  readonly login: string | undefined;
  readonly workspaceName: string | undefined;
}

function detachedAt(record: Readonly<Record<string, unknown>>): DetachedMembership[] {
  const value = record.detachedPrincipals;
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const entry = asRecord(item);
    return {
      login: typeof entry?.login === 'string' ? entry.login : undefined,
      workspaceName: typeof entry?.workspaceName === 'string' ? entry.workspaceName : undefined,
    };
  });
}

/** Legacy 725: the rows of the paths that give a person a membership and let go of a removed one
 *  of theirs there for it (`identity/memberships.ts`). `platform.user_purged` lists
 *  `detachedPrincipals` too, for another reason (the account is gone), and says nothing here. */
const READDED_ACTIONS: ReadonlySet<string> = new Set([
  'add_membership',
  'add_member',
  'principal.user_rebound',
]);

/** Legacy 735: why a `workspace.create_failed` row's attempt made no workspace — the code the
 *  caller got for a platform refusal (`details.code`), else the error's class (`details.error`)
 *  and, for a database error, its SQLSTATE (`details.sqlState`). The same workspace id's
 *  `create_workspace` and `workspace.created` rows record only the attempt. */
function createFailedNote(
  record: Readonly<Record<string, unknown>>,
  action: string | undefined,
): { readonly zh: string; readonly en: string } | undefined {
  if (action !== 'workspace.create_failed') return undefined;
  const details = asRecord(record.details);
  const code = typeof details?.code === 'string' ? details.code : undefined;
  const error = typeof details?.error === 'string' ? details.error : undefined;
  const sqlState = typeof details?.sqlState === 'string' ? details.sqlState : undefined;
  const kind = [error, sqlState].filter((part) => part !== undefined).join(' ');
  const reason =
    code === 'user_not_found'
      ? {
          zh: '所有者用户在创建过程中被删除了',
          en: 'the owner user was deleted while the workspace was being made',
        }
      : code === 'user_disabled'
        ? {
            zh: '所有者用户在创建过程中被停用了',
            en: 'the owner user was disabled while the workspace was being made',
          }
        : code !== undefined
          ? { zh: `创建被拒绝（${code}）`, en: `it was refused (${code})` }
          : {
              zh: `创建过程中出错${kind !== '' ? `（${kind}）` : ''}`,
              en: `it failed while being made${kind !== '' ? ` (${kind})` : ''}`,
            };
  return {
    zh: `这次没有建出工作区：${reason.zh}。同一 id 的「创建工作区」和「工作区已创建」两条记的只是这次尝试。`,
    en: `No workspace was made: ${reason.en}. The “Create workspace” and “Workspace created” rows with the same id record only this attempt.`,
  };
}

/** A whole number of 0 or more at `record[key]`, else `undefined` (`countAt` takes 1 or more). */
function wholeAt(record: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** Why the person can no longer have a Task carried on, by an `authority` row's `detail`
 *  (kernel application/task/continuation.ts); a detail this console does not know says it in
 *  general. */
const NOT_CONTINUED_AUTHORITY: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  disabled: { zh: '这个人已被停用', en: 'its person is disabled' },
  role: {
    zh: '这个人的角色已没有起 Worker 的权限',
    en: 'its person’s role no longer starts Workers',
  },
  definition_not_enabled: {
    zh: '这个 Worker 已不在这个人启用的列表里',
    en: 'its person no longer has this Worker enabled',
  },
  caller_revoked: {
    zh: '起这件事的客户端（MCP 客户端或服务）的会话已被撤销，可能是本人撤销的，也可能是改角色、改密码时平台撤销的',
    en: 'the session of the client (an MCP client or a service) that started this work was revoked, by its person or by the platform on a role or password change',
  },
  api_key_revoked: {
    zh: '起这件事时用的 API key 已被收回：被换掉了，或在停用、重置、改密码时被清掉了',
    en: 'the API key this work was started with was taken back: replaced, or cleared by a disable, a reset or a password change',
  },
  no_previous_scope: {
    zh: '读不到这个任务运行时的权限范围，定不了新任务能拿多少权限',
    en: 'the scope this task ran with could not be read, so no scope for a new one could be set',
  },
};

/** Legacy 967 stage 3 (UX on #1793): why a `task.not_continued` row's Task was not carried on, in a
 *  line, by its `reason` — and, for `continuations`, the count and the limit; for `authority`, its
 *  `detail`. A reason this console does not know says nothing. */
function notContinuedNote(
  record: Readonly<Record<string, unknown>>,
  action: string | undefined,
): { readonly zh: string; readonly en: string } | undefined {
  if (action !== 'task.not_continued') return undefined;
  const why = ((): { readonly zh: string; readonly en: string } | undefined => {
    switch (record.reason) {
      case 'continuations': {
        const before = wholeAt(record, 'continuationsBefore');
        const max = wholeAt(record, 'maxContinuations');
        if (max === 0) {
          return {
            zh: '这个工作区关掉了续作（「模型与配额」里的续作次数上限是 0）',
            en: 'this workspace turned continuations off (Max continuations is 0 under Models & Quotas)',
          };
        }
        const counted =
          before !== undefined && max !== undefined
            ? { zh: `已续作 ${before} 次，上限 ${max}；`, en: `${before} so far, limit ${max}; ` }
            : { zh: '', en: '' };
        return {
          zh: `续作次数到了上限（${counted.zh}上限在「模型与配额」里调）`,
          en: `its continuations ran out (${counted.en}the limit is under Models & Quotas)`,
        };
      }
      case 'same_unfinished':
        return {
          zh: '交回的未完成清单和上一个任务的一样，再续也没有进展',
          en: 'it handed back the same unfinished list as the task before it, so carrying on would make no progress',
        };
      case 'no_progress':
        return {
          zh: '和它接着做的那几个任务相比，没有新的门调用，也没有新观察到的事实',
          en: 'it made no gate call and observed no fact the tasks it carried on from had not',
        };
      case 'authority': {
        const detail = typeof record.detail === 'string' ? record.detail : undefined;
        return detail !== undefined && Object.hasOwn(NOT_CONTINUED_AUTHORITY, detail)
          ? NOT_CONTINUED_AUTHORITY[detail]
          : {
              zh: '这个人已没有起这个 Worker 的权限',
              en: 'its person may no longer start this Worker',
            };
      }
      case 'quota':
        return {
          zh: '工作区的配额（如日成本上限）已满',
          en: 'a workspace quota (such as the daily cost budget) was full',
        };
      case 'concurrency':
        return {
          zh: '这个人的并发任务数一直满着',
          en: 'its person’s concurrent tasks stayed at the limit',
        };
      default:
        return undefined;
    }
  })();
  return why === undefined
    ? undefined
    : { zh: `没有续作：${why.zh}。`, en: `Not carried on: ${why.en}.` };
}

/** Legacy 1118: why a `task.fail` row's Task had no crash retry, by its `retryWithheld` — the grant
 *  the work was started under was taken back (kernel application/task/delegation-origin.ts). A
 *  value this console does not know says it in general. */
function retryWithheldNote(
  record: Readonly<Record<string, unknown>>,
  action: string | undefined,
): { readonly zh: string; readonly en: string } | undefined {
  if (action !== 'task.fail' || typeof record.retryWithheld !== 'string') return undefined;
  const why =
    record.retryWithheld === 'caller_revoked'
      ? {
          zh: '起这件事的客户端（MCP 客户端或服务）的会话已被撤销',
          en: 'the session of the client (an MCP client or a service) that started this work was revoked',
        }
      : record.retryWithheld === 'api_key_revoked'
        ? {
            zh: '起这件事时用的 API key 已被收回',
            en: 'the API key this work was started with was taken back',
          }
        : {
            zh: '起这件事时的授权已被收回',
            en: 'the grant this work was started under was taken back',
          };
  return {
    zh: `Worker 中途退出后没有重试：${why.zh}。`,
    en: `Its Worker stopped and it was not retried: ${why.en}.`,
  };
}

/** Legacy 1248 (UX on #1998): whose account a `user.login_locked` row locked, until when, and where
 *  the wrong passwords were typed (`during`). The row has no actor, so nothing else on it says who.
 *  A `during` this console does not know is left out. */
function loginLockedNote(
  record: Readonly<Record<string, unknown>>,
  action: string | undefined,
): { readonly zh: string; readonly en: string } | undefined {
  if (action !== 'user.login_locked') return undefined;
  const { login, lockedUntil, during } = record;
  if (typeof login !== 'string' || typeof lockedUntil !== 'string') return undefined;
  const until = formatDateTime(lockedUntil);
  const where =
    during === 'sign_in'
      ? { zh: '，登录时连续输错密码', en: ', after wrong passwords at sign-in' }
      : during === 'password_change'
        ? {
            zh: '，改密码时连续输错当前密码',
            en: ', after wrong current passwords while changing the password',
          }
        : { zh: '', en: '' };
  return {
    zh: `锁的是 ${login}，到 ${until}${where.zh}。`,
    en: `Locked ${login} until ${until}${where.en}.`,
  };
}

/** C-011: what a `detach_gatekeeper` row's call ended — the grants, the automatic approvals and the
 *  requests awaiting a decision — counted, each listed in the payload below (`detached`). A refused
 *  call has no `detached`. */
function disconnectedNote(
  record: Readonly<Record<string, unknown>>,
  action: string | undefined,
): { readonly zh: string; readonly en: string } | undefined {
  if (action !== 'detach_gatekeeper') return undefined;
  const detached = asRecord(record.detached);
  if (detached === undefined) return undefined;
  const count = (key: string) => (Array.isArray(detached[key]) ? detached[key].length : 0);
  const grants = count('revokedGrants');
  const rules = count('autoApprovalsTurnedOff');
  const requests = count('rejectedActionRequestIds');
  const moved = typeof detached.withdrawnAddressChangeId === 'string';
  return {
    zh: `断开时撤销了 ${grants} 个授权，关闭了 ${rules} 条自动批准，拒绝了 ${requests} 个等待审批的请求${moved ? '，并撤回了换地址的申请' : ''}。`,
    en: `Ended with it: ${grants} grant(s) revoked, ${rules} automatic approval(s) turned off, ${requests} pending request(s) rejected${moved ? ', and the proposal to move it withdrawn' : ''}.`,
  };
}

/** Legacy 719 (`merge_user`, `platform.membership_restored`): the merge deletes the source user
 *  row, so the two logins are what still say whose memberships these were; the workspace's name,
 *  when the row is about one; the removed memberships that no longer belong to any account —
 *  legacy 725 (UX on #1189): named as whose and where, when the row says so. */
function mergeNote(record: Readonly<Record<string, unknown>>):
  | {
      readonly source: string;
      readonly target: string;
      readonly workspaceName: string | undefined;
      readonly detached: readonly DetachedMembership[];
    }
  | undefined {
  const { sourceLogin, targetLogin, workspaceName } = record;
  if (typeof sourceLogin !== 'string' || typeof targetLogin !== 'string') return undefined;
  return {
    source: sourceLogin,
    target: targetLogin,
    workspaceName: typeof workspaceName === 'string' ? workspaceName : undefined,
    detached: detachedAt(record),
  };
}

/** Whose and where each of `detached` was, or `undefined` when any of them is not named. */
function namedDetached(
  detached: readonly DetachedMembership[],
): { readonly zh: string; readonly en: string } | undefined {
  const named = detached.flatMap((entry) =>
    entry.login !== undefined && entry.workspaceName !== undefined
      ? [{ login: entry.login, workspaceName: entry.workspaceName }]
      : [],
  );
  if (named.length === 0 || named.length < detached.length) return undefined;
  return {
    zh: named.map((entry) => `${entry.login} 在 ${entry.workspaceName} 的那条`).join('、'),
    en: named.map((entry) => `${entry.login}'s in ${entry.workspaceName}`).join(', '),
  };
}

/** S10 E3-1c: where the evaluation seal stopped content on its way to an agent
 *  (`evaluation.content_withheld`'s `where`, kernel `application/eval-seal`) and what that left. */
function sealNote(
  record: Readonly<Record<string, unknown>>,
): { readonly zh: string; readonly en: string } | undefined {
  if (record.outcome !== 'withheld') return undefined;
  switch (record.where) {
    case 'capability_result':
      return record.rolledBack === false
        ? {
            zh: '这次调用的结果里有评测用例集保留的内容，没有交给智能体；调用本身已经生效。',
            en: 'The call’s result held content an evaluation suite keeps back, so it was not handed to the agent; the call itself took effect.',
          }
        : {
            zh: '这次调用的结果里有评测用例集保留的内容，没有交给智能体；调用写进平台的内容已撤回。',
            en: 'The call’s result held content an evaluation suite keeps back, so it was not handed to the agent; what the call wrote to the platform was rolled back.',
          };
    case 'capability_error':
      return {
        zh: '这次调用失败了，它的错误信息里有评测用例集保留的内容，没有交给智能体。',
        en: 'The call failed, and its error held content an evaluation suite keeps back, so the error was not handed to the agent.',
      };
    case 'worker_start':
      return {
        zh: '这个任务的 Worker 要拿到的内容（任务输入、系统提示词或技能）里有评测用例集保留的内容，Worker 没有启动，任务失败了。',
        en: 'What this task’s Worker would have started with (its input, system prompt or Skills) held content an evaluation suite keeps back, so the Worker was not started and the task failed.',
      };
    case 'entry_turn':
      return {
        zh: '这条聊天消息里有评测用例集保留的内容，没有发给智能体，也没有保存。',
        en: 'This chat message held content an evaluation suite keeps back, so it was neither sent to the agent nor saved.',
      };
    case 'entry_start':
      return {
        zh: '智能体这一轮要读的系统提示词或技能里有评测用例集保留的内容，这一轮没有开始。',
        en: 'The system prompt or Skills the agent would have started this turn with held content an evaluation suite keeps back, so the turn did not start.',
      };
    default:
      return undefined;
  }
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

interface BreakerNote {
  readonly limit: number;
  readonly windowDays: number;
  readonly rejected: number;
  readonly reopensAt: string;
  /** The target workspace, when the row names it. */
  readonly targetWorkspaceId: string | undefined;
  /** The rejected proposals that counted, oldest first, as the row lists them. */
  readonly rejections: readonly { readonly proposalId: string; readonly rejectedAt: string }[];
}

/** S11 AA5a-2 (F6(a), legacy 595): a `propose_admin_proposal` the kernel refused because the
 *  target workspace rejected this administrator's proposals too often lately
 *  (`admin_proposal_target_rejected_repeatedly`, kernel `change-plan/admin-proposal-breaker.ts`):
 *  the rule as it stood, which target, the rejections that counted and when the target opens
 *  again. */
function breakerNote(record: Readonly<Record<string, unknown>>): BreakerNote | undefined {
  if (record.outcome !== 'refused') return undefined;
  const refusal = asRecord(record.refusal);
  if (refusal?.code !== 'admin_proposal_target_rejected_repeatedly') return undefined;
  const limit = countAt(refusal, 'rejectionLimit');
  const windowDays = countAt(refusal, 'windowDays');
  const reopensAt = typeof refusal.reopensAt === 'string' ? refusal.reopensAt : undefined;
  if (limit === undefined || windowDays === undefined || reopensAt === undefined) return undefined;
  const listed = Array.isArray(refusal.rejections) ? refusal.rejections : undefined;
  const rejections = (listed ?? []).flatMap((item) => {
    const rejection = asRecord(item);
    return typeof rejection?.proposalId === 'string' && typeof rejection.rejectedAt === 'string'
      ? [{ proposalId: rejection.proposalId, rejectedAt: rejection.rejectedAt }]
      : [];
  });
  return {
    limit,
    windowDays,
    rejected: listed?.length ?? limit,
    reopensAt,
    targetWorkspaceId:
      typeof refusal.targetWorkspaceId === 'string' ? refusal.targetWorkspaceId : undefined,
    rejections,
  };
}

/** The target workspace of a breaker row (`breakerNote`), so the page can look its name up. */
export function adminProposalBreakerTarget(payload: unknown): string | undefined {
  const record = asRecord(payload);
  return record === undefined ? undefined : breakerNote(record)?.targetWorkspaceId;
}

/** "once", "twice", "3 times". */
function timesEn(count: number): string {
  if (count === 1) return 'once';
  if (count === 2) return 'twice';
  return `${count} times`;
}

/** Why the admin agent cannot propose to this target now, until when, and where the owner's
 *  reasons are: the proposals page, and each rejected proposal's detail (#956 UX P2-1, P3-1..3).
 *  The links are plain text for a reader who is not a platform administrator. */
function BreakerNoteItem({
  note,
  workspaceNames,
}: {
  readonly note: BreakerNote;
  readonly workspaceNames: ReadonlyMap<string, string> | undefined;
}) {
  const t = useT();
  const id = note.targetWorkspaceId;
  const target = id === undefined ? undefined : (workspaceNames?.get(id) ?? shortId(id));
  const reopens = formatDateTime(note.reopensAt);
  const over = note.rejected > note.limit;
  return (
    <li data-testid="audit-admin-proposal-breaker">
      {t(
        `目标工作区${target === undefined ? '' : `「${target}」`}在 ${note.windowDays} 天内拒绝了这位管理员的提案 ${note.rejected} 次，${over ? `上限是 ${note.limit} 次` : '到了上限'}。管理员智能体在 ${reopens} 之前不能再向它提案，到时自动恢复；这次提案什么也没写入。所有者写的拒绝理由在「`,
        `The target workspace${target === undefined ? '' : ` “${target}”`} rejected this administrator’s proposals ${timesEn(note.rejected)} within ${note.windowDays === 1 ? '1 day' : `${note.windowDays} days`}, ${over ? `more than the limit of ${note.limit}` : 'which is the limit'}, so the admin agent cannot propose to it again until ${reopens}, when it reopens on its own; this proposal wrote nothing. The owner’s reasons are under `,
      )}
      <RouteLink
        href={hrefs.platformAdminProposals()}
        whenRefused="plain"
        testId="audit-admin-proposal-breaker-proposals"
      >
        {t('平台 → 管理员提案', 'Platform → Admin proposals')}
      </RouteLink>
      {t('」里，智能体看不到。', '; the agent never sees them.')}
      {note.rejections.length > 0 ? (
        <>
          {t(
            '被拒的是这几份（按被拒时间）：',
            ' The rejected proposals, by when they were rejected: ',
          )}
          {note.rejections.map((rejection, index) => (
            <Fragment key={rejection.proposalId}>
              {index > 0 ? t('、', ', ') : null}
              <RouteLink
                href={hrefs.platformAdminProposals('proposals', rejection.proposalId)}
                whenRefused="plain"
                testId="audit-admin-proposal-breaker-rejection"
              >
                {formatDateTime(rejection.rejectedAt)}
              </RouteLink>
            </Fragment>
          ))}
          {t('。', '.')}
        </>
      ) : null}
    </li>
  );
}

/** The memberships a merge let go of: whose and where when the row names them (legacy 725, UX on
 *  #1189), else how many. */
function MergeDetached({ detached }: { readonly detached: readonly DetachedMembership[] }) {
  const t = useT();
  const named = namedDetached(detached);
  return named !== undefined
    ? t(
        `；${detached.length} 条已移出的成员资格因为另一个账户在同一工作区也有成员资格，不再属于任何账户：${named.zh}。`,
        `; ${detached.length} removed membership(s) no longer belong to any account, as the other account holds one in the same workspace: ${named.en}.`,
      )
    : t(
        `；${detached.length} 条已移出的成员资格因为另一个账户在同一工作区也有成员资格，不再属于任何账户（原来属于谁见负载）。`,
        `; ${detached.length} removed membership(s) no longer belong to any account, as the other account holds one in the same workspace (whose they were is in the payload).`,
      );
}

/** Legacy 725: a person given a membership where a removed one of theirs was — the removed one no
 *  longer belongs to any account, and its drafts and goals stay with it. */
function ReaddedNote({ entry }: { readonly entry: DetachedMembership }) {
  const t = useT();
  const zhWho = entry.login !== undefined ? `${entry.login} ` : '这个账户';
  const zhWhere = entry.workspaceName !== undefined ? ` ${entry.workspaceName} ` : '这个工作区';
  return t(
    `${zhWho}之前在${zhWhere}被移出的那条成员资格不再属于任何账户（那条的行和审计历史都留着）；现在在那里的是另一条成员资格，移出前那条的草稿和目标不会跟过来。`,
    `The membership ${entry.login ?? 'this account'} had in ${entry.workspaceName ?? 'this workspace'} before being removed no longer belongs to any account (its row and audit history stay); the one there now is another membership, and the removed one's drafts and goals do not come with it.`,
  );
}

/** What `AuditPayloadNotes` has to say about a payload, or `null` for nothing: a table draws the
 *  line under a row only when there is one (batch 9d). */
export function auditPayloadNotes(payload: unknown, action: string | undefined) {
  const record = asRecord(payload);
  if (record === undefined) return null;
  const review = asRecord(record.credentialReview);
  const reviewed = review !== undefined ? countAt(review, 'suspectedSecretValues') : undefined;
  const redacted = countAt(record, 'redactedValues');
  const revokedHandles = countAt(record, 'revokedHandleCount');
  const withheld = namesAt(record, 'withheldParams');
  const sealed = sealNote(record);
  const breaker = breakerNote(record);
  const merge = mergeNote(record);
  const readded = action !== undefined && READDED_ACTIONS.has(action) ? detachedAt(record) : [];
  const createFailed = createFailedNote(record, action);
  const notContinued = notContinuedNote(record, action);
  const retryWithheld = retryWithheldNote(record, action);
  const loginLocked = loginLockedNote(record, action);
  const disconnected = disconnectedNote(record, action);
  // Looked for in what the page shows below.
  const { params, ...rest } = auditPayloadShown(record) as Record<string, unknown>;
  const masked = showsRedaction(rest) || (redacted === undefined && showsRedaction(params));
  if (
    reviewed === undefined &&
    redacted === undefined &&
    revokedHandles === undefined &&
    withheld === undefined &&
    sealed === undefined &&
    breaker === undefined &&
    merge === undefined &&
    readded.length === 0 &&
    createFailed === undefined &&
    notContinued === undefined &&
    retryWithheld === undefined &&
    loginLocked === undefined &&
    disconnected === undefined &&
    !masked
  ) {
    return null;
  }
  return {
    record,
    review,
    reviewed,
    redacted,
    revokedHandles,
    withheld,
    sealed,
    breaker,
    merge,
    readded,
    createFailed,
    notContinued,
    retryWithheld,
    loginLocked,
    disconnected,
    masked,
  };
}

/**
 * What an audit row's payload says about credentials, in words above the raw payload (legacy 159,
 * 178): the kernel's `credentialReview` (a person confirmed N suspected credentials — or, for a
 * call that asks nobody, such as an observation or `invoke_worker`, only recorded them) and
 * `redactedValues` (N values hidden in this audit copy of the params; the call itself got them as
 * sent). Legacy 168 ③: `revokedHandleCount` (how many Handles an upgrade revoked, on
 * `principal.container_handles_revoked` / `principal.auditor_handles_revoked`) too. Legacy 420:
 * and what a `[redacted]` the payload below shows stands for, when `redactedValues` does not
 * already account for it — text the kernel reads out masked (an Operation description's before /
 * after, a row written before the params copy was redacted) or a value under a secret-named field
 * the console masks (`auditPayloadShown`, what the page shows below the notes). S10 E3-1b: and
 * which params the record leaves out (`withheldParams`, an evaluation case's content). S10 E3-1c:
 * and, on an `evaluation.content_withheld` row, where the seal stopped the content and what that
 * left. S11 AA5a-2: and, on an admin agent's proposal refused because its target workspace kept
 * rejecting this administrator's proposals, which target, the rule, the count, when the target
 * opens again and the rejected proposals. Legacy 719 / 725: and, on a `merge_user` row, the two
 * accounts and the removed memberships it let go of; on a row that gave a person a membership where
 * a removed one of theirs was (`action`), that the removed one stays behind with its drafts and
 * goals. Legacy 735: and, on a `workspace.create_failed` row, why no workspace was made. Legacy 967
 * stage 3: and, on a `task.not_continued` row, why its Task was not carried on. Legacy 1248: and, on
 * a `user.login_locked` row, whose account it was, until when, and where the passwords were typed.
 * C-011: and, on a `detach_gatekeeper` row, how much disconnecting the system ended.
 * Renders nothing when the payload has none of them.
 */
export function AuditPayloadNotes({
  payload,
  action,
  workspaceNames,
}: {
  readonly payload: unknown;
  /** The row's action: what a payload's `detachedPrincipals` means depends on it (legacy 725). */
  readonly action?: string;
  /** Names of workspaces the reader can see, by id — a breaker row's target is named by it, else
   *  by a short id. */
  readonly workspaceNames?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const notes = auditPayloadNotes(payload, action);
  if (notes === null) return null;
  const {
    record,
    review,
    reviewed,
    redacted,
    revokedHandles,
    withheld,
    sealed,
    breaker,
    merge,
    readded,
    createFailed,
    notContinued,
    retryWithheld,
    loginLocked,
    disconnected,
    masked,
  } = notes;
  return (
    <ul
      className="m-0 flex list-none flex-col gap-0.5 p-0 text-13 text-text-2"
      data-testid="audit-payload-notes"
    >
      {reviewed !== undefined ? (
        <li data-testid="audit-credential-review" data-confirmed={review?.confirmed === true}>
          {review?.confirmed === true
            ? t(
                `内容含 ${reviewed} 处疑似凭据，操作人已确认「已核对凭据」。`,
                `The content held ${reviewed} suspected credential value(s); the actor confirmed they were reviewed.`,
              )
            : t(
                `参数含 ${reviewed} 处疑似凭据，已记录（这类调用不经人确认）。`,
                `The parameters held ${reviewed} suspected credential value(s), recorded (this kind of call asks nobody to confirm).`,
              )}
        </li>
      ) : null}
      {redacted !== undefined ? (
        <li data-testid="audit-redacted-values">
          {t(
            `审计记录里隐藏了参数中的 ${redacted} 处疑似凭据（只隐藏这份记录，调用本身按原样执行）。`,
            `${redacted} suspected credential value(s) are hidden in this audit copy of the parameters (the call itself ran with them as sent).`,
          )}
        </li>
      ) : null}
      {withheld !== undefined ? (
        <li data-testid="audit-withheld-params">
          {t(
            `评测用例的${withheld.map((name) => (Object.hasOwn(WITHHELD_PARAM_LABELS, name) ? WITHHELD_PARAM_LABELS[name]?.zh : name)).join('、')}不写进审计记录，只存在用例集里（智能体读不到），在「评测」打开用例查看。`,
            `The evaluation case's ${withheld.map((name) => (Object.hasOwn(WITHHELD_PARAM_LABELS, name) ? WITHHELD_PARAM_LABELS[name]?.en : name)).join(', ')} are not kept in the audit record: they live in the suite only (no agent reads them); open the case under Evaluation.`,
          )}
        </li>
      ) : null}
      {sealed !== undefined ? (
        <li data-testid="audit-evaluation-withheld">
          {t(
            `${sealed.zh}记录里不写拦下的是哪段内容、属于哪个用例。`,
            `${sealed.en} The record never says which text it was or which case it belongs to.`,
          )}
        </li>
      ) : null}
      {breaker !== undefined ? (
        <BreakerNoteItem note={breaker} workspaceNames={workspaceNames} />
      ) : null}
      {merge !== undefined ? (
        <li data-testid="audit-merge">
          {t(
            `账户 ${merge.source} → ${merge.target}${merge.workspaceName !== undefined ? ` · 工作区 ${merge.workspaceName}` : ''}`,
            `Account ${merge.source} → ${merge.target}${merge.workspaceName !== undefined ? ` · workspace ${merge.workspaceName}` : ''}`,
          )}
          {merge.detached.length > 0 ? <MergeDetached detached={merge.detached} /> : null}
        </li>
      ) : null}
      {createFailed !== undefined ? (
        <li data-testid="audit-create-failed">{t(createFailed.zh, createFailed.en)}</li>
      ) : null}
      {notContinued !== undefined ? (
        <li data-testid="audit-not-continued">{t(notContinued.zh, notContinued.en)}</li>
      ) : null}
      {retryWithheld !== undefined ? (
        <li data-testid="audit-retry-withheld">{t(retryWithheld.zh, retryWithheld.en)}</li>
      ) : null}
      {loginLocked !== undefined ? (
        <li data-testid="audit-login-locked">{t(loginLocked.zh, loginLocked.en)}</li>
      ) : null}
      {disconnected !== undefined ? (
        <li data-testid="audit-disconnected">{t(disconnected.zh, disconnected.en)}</li>
      ) : null}
      {readded.length > 0 ? (
        <li data-testid="audit-readded">
          {readded.map((entry, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a row's entries never reorder.
            <ReaddedNote key={index} entry={entry} />
          ))}
        </li>
      ) : null}
      {revokedHandles !== undefined ? (
        <li data-testid="audit-revoked-handles">
          {t(
            `吊销了 ${revokedHandles} 个会话凭证。`,
            `${revokedHandles} session credential(s) revoked.`,
          )}
        </li>
      ) : null}
      {masked ? (
        <li>
          <RedactedNote value={auditPayloadShown(record)} testId="audit-payload-redacted" />
        </li>
      ) : null}
    </ul>
  );
}
