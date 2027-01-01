import type {
  GatekeeperDetachPreviewWire,
  GatekeeperDetachResultWire,
  GatekeeperReattachResultWire,
} from '@nexttime/shared';
import { type FormEvent, type ReactNode, useCallback, useState } from 'react';
import { useFocusWhenLost } from '../../hooks/useFocusWhenLost.js';
import { useResource } from '../../hooks/useResource.js';
import { workerItemId } from '../../lib/catalog.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { actionKindTagText, formatDateTime, formatRelative } from '../../lib/format.js';
import { detachEndedText, reattachErrors } from '../../lib/gate-detachment.js';
import type { GatekeeperDetail } from '../../lib/governance.js';
import { HttpError } from '../../lib/http-client.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Field } from '../kit/field.js';
import { Notice } from '../kit/notice.js';
import { RouteLink } from '../kit/route-link.js';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../kit/sheet.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StillNeeded } from '../kit/still-needed.js';
import { plural } from './plural.js';

/**
 * components/systems/DisconnectSystem (C-011): an owner disconnects a system the workspace no
 * longer needs, and reconnects it. 「断开…」 is the last thing in the system's detail; it opens what
 * that ends and what still uses the system (`preview_gatekeeper_detach`), and runs
 * (`detach_gatekeeper`) once the system's name is typed. While it is disconnected the detail says
 * since when and by whom, with 「重新接回」 (`reattach_gatekeeper`) for an owner.
 */
export function DisconnectSystemSection({ onOpen }: { readonly onOpen: () => void }) {
  const t = useT();
  return (
    <section className="system-disconnect" data-testid="system-disconnect-section">
      <p>
        {t(
          '不再需要这个系统？断开后这里谁都调用不了它，记录都保留，以后可以接回。',
          'No longer need this system? Once disconnected nobody here can call it; its records stay, and it can be reconnected.',
        )}
      </p>
      <Button variant="ghost" size="s" onClick={onOpen} data-testid="system-disconnect">
        {t('断开…', 'Disconnect…')}
      </Button>
    </section>
  );
}

export interface DisconnectSystemSheetProps {
  readonly http: CapabilityCaller;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly gatekeeperId: string;
  readonly gateName: string;
  /** Resolves once the page reads the system as disconnected; the sheet waits for it. */
  readonly onDisconnected: (result: GatekeeperDetachResultWire) => Promise<void>;
  /** Where the focus goes once the sheet is gone. */
  readonly onCloseAutoFocus: (event: Event) => void;
}

export function DisconnectSystemSheet({
  http,
  open,
  onOpenChange,
  gatekeeperId,
  gateName,
  onDisconnected,
  onCloseAutoFocus,
}: DisconnectSystemSheetProps) {
  const t = useT();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent data-testid="disconnect-system" onCloseAutoFocus={onCloseAutoFocus}>
        <SheetHeader>
          <SheetTitle>{t(`断开「${gateName}」`, `Disconnect “${gateName}”`)}</SheetTitle>
          <SheetDescription>
            {t(
              '断开后，这个工作区的人和智能体都调用不了它。什么都不会删，以后可以重新接回。',
              'Once it is disconnected, neither people nor agents in this workspace can call it. Nothing is deleted, and it can be reconnected later.',
            )}
          </SheetDescription>
        </SheetHeader>
        {/* Mounted while the sheet is open only, so each opening reads the impact afresh. */}
        <DisconnectSystemBody
          http={http}
          gatekeeperId={gatekeeperId}
          onCancel={() => onOpenChange(false)}
          onDisconnected={onDisconnected}
        />
      </SheetContent>
    </Sheet>
  );
}

function DisconnectSystemBody({
  http,
  gatekeeperId,
  onCancel,
  onDisconnected,
}: {
  readonly http: CapabilityCaller;
  readonly gatekeeperId: string;
  readonly onCancel: () => void;
  readonly onDisconnected: (result: GatekeeperDetachResultWire) => Promise<void>;
}) {
  const t = useT();
  const read = useCallback(
    () => http.call<GatekeeperDetachPreviewWire>('preview_gatekeeper_detach', { gatekeeperId }),
    [http, gatekeeperId],
  );
  const { state, reload } = useResource(read);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const errorRef = useFocusWhenLost<HTMLDivElement>(error);

  if (state.status === 'loading') {
    return (
      <SkeletonRows
        count={4}
        label={t('正在查看断开的影响…', 'Checking what disconnecting affects…')}
        testId="disconnect-system-loading"
      />
    );
  }
  if (state.status === 'error') {
    return (
      <ErrorBanner
        error={state.error}
        title={t('没能读取断开的影响', 'Could not read what disconnecting affects')}
        onRetry={() => void reload()}
        testId="disconnect-system-load-error"
      />
    );
  }

  const preview = state.data;
  // A read that is not of now is not what gets confirmed: it is being read again, or that failed.
  const current = !state.refreshing && state.refreshError === null;
  // As `detach_gatekeeper` compares them: a name may begin or end in spaces nobody sees.
  const named = typed.trim() === preview.name.trim();

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!named || !current || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onDisconnected(
        await http.call<GatekeeperDetachResultWire>('detach_gatekeeper', {
          gatekeeperId,
          confirmName: preview.name,
          previewDigest: preview.previewDigest,
        }),
      );
    } catch (err) {
      setError(err);
      if (err instanceof HttpError && err.code === 'gatekeeper_detach_preview_changed') {
        // What was confirmed is not what is there: shown again, and confirmed again.
        setTyped('');
        void reload();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="stack system-disconnect-form" onSubmit={(event) => void submit(event)}>
      {state.refreshError !== null ? (
        <ErrorBanner
          error={state.refreshError}
          title={t('没能重新读取断开的影响', 'Could not read the impact again')}
          onRetry={() => void reload()}
          testId="disconnect-system-stale"
        />
      ) : null}
      <DisconnectImpact preview={preview} />
      <div className="overlay-actions system-disconnect-actions">
        {error !== null ? (
          <div ref={errorRef} tabIndex={-1}>
            <ErrorBanner
              error={error}
              title={t('没有断开', 'Not disconnected')}
              testId="disconnect-system-error"
            />
          </div>
        ) : null}
        <Field
          id="disconnect-system-name"
          label={t(`键入「${preview.name}」以确认`, `Type “${preview.name}” to confirm`)}
        >
          <input
            id="disconnect-system-name"
            className="input"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            data-testid="disconnect-system-name"
          />
        </Field>
        <div className="system-disconnect-buttons">
          <Button
            type="submit"
            variant="danger"
            disabled={!named || !current || busy}
            aria-busy={busy || undefined}
            data-testid="disconnect-system-confirm"
          >
            {busy ? t('正在断开…', 'Disconnecting…') : t('断开', 'Disconnect')}
          </Button>
          <Button
            variant="ghost"
            onClick={onCancel}
            disabled={busy}
            data-testid="disconnect-system-cancel"
          >
            {t('取消', 'Cancel')}
          </Button>
          <StillNeeded
            items={named ? [] : [t('键入系统的名称', 'type the system’s name')]}
            reason={current ? null : t('先读到最新的影响', 'the current impact read')}
            hidden={busy}
          />
        </div>
      </div>
    </form>
  );
}

/** What ends at once, then what goes on naming the system and fails on it, then what stays. */
function DisconnectImpact({ preview }: { readonly preview: GatekeeperDetachPreviewWire }) {
  const t = useT();
  const { actionRequests: requests } = preview;
  const unlisted = requests.pendingCount - requests.pending.length;
  const ends: ReactNode[] = [];
  if (preview.grants.length > 0) {
    ends.push(
      <ImpactGroup
        key="grants"
        testId="disconnect-impact-grants"
        title={t(
          `撤销 ${preview.grants.length} 个成员的授权`,
          `Revokes ${plural(preview.grants.length, 'grant')}`,
        )}
        items={preview.grants.map((grant) => ({ key: grant.principalId, text: grant.name }))}
      />,
    );
  }
  if (preview.autoApprovedOperations.length > 0) {
    ends.push(
      <ImpactGroup
        key="auto"
        testId="disconnect-impact-auto-approvals"
        title={t(
          `关闭 ${preview.autoApprovedOperations.length} 条自动批准`,
          `Turns off ${plural(preview.autoApprovedOperations.length, 'automatic approval')}`,
        )}
        items={preview.autoApprovedOperations.map((name) => ({
          key: name,
          text: actionKindTagText(name),
        }))}
      />,
    );
  }
  if (requests.pendingCount > 0) {
    ends.push(
      <ImpactGroup
        key="pending"
        testId="disconnect-impact-pending"
        title={t(
          `拒绝 ${requests.pendingCount} 个等待审批的请求`,
          `Rejects ${plural(requests.pendingCount, 'request')} awaiting approval`,
        )}
        items={requests.pending.map((request) => ({
          key: request.id,
          text: t(
            `${actionKindTagText(request.operationName)}（${request.requestedByName}）`,
            `${actionKindTagText(request.operationName)} (${request.requestedByName})`,
          ),
          href: hrefs.approval(request.id),
        }))}
        more={unlisted}
      />,
    );
  }
  if (requests.approvedCount > 0) {
    ends.push(
      <p key="approved" data-testid="disconnect-impact-approved">
        {t(
          `${requests.approvedCount} 个已批准、还没开始的请求不会执行`,
          `${plural(requests.approvedCount, 'request')} approved and not started will not run`,
        )}
      </p>,
    );
  }
  if (preview.addressChangePending) {
    ends.push(
      <p key="move" data-testid="disconnect-impact-move">
        {t('撤回等待批准的换地址申请', 'Withdraws the proposal to move it, still undecided')}
      </p>,
    );
  }

  const users: { readonly key: string; readonly title: string; readonly items: ImpactItem[] }[] = [
    {
      key: 'workers',
      title: 'Worker',
      items: preview.workers.map((row) => ({
        key: workerItemId(row),
        text: row.name,
        href: hrefs.catalog('workers', workerItemId(row)),
      })),
    },
    {
      key: 'skills',
      title: t('Skill', 'Skills'),
      items: preview.skills.map((row) => ({
        key: row.id,
        text:
          row.relation === 'text'
            ? t(
                `${row.name}（文字里提到同名动作，可能在用）`,
                `${row.name} (its text names an action of that name; it may use it)`,
              )
            : row.name,
        href: hrefs.catalog('skills', row.id),
      })),
    },
    {
      key: 'procedures',
      title: t('流程', 'Procedures'),
      items: preview.procedures.map((row) => ({
        key: row.id,
        text: row.name,
        href: hrefs.catalog('procedures', row.id),
      })),
    },
    {
      key: 'scheduled-tasks',
      title: t('定时任务', 'Scheduled tasks'),
      items: preview.scheduledTasks.map((row) => ({
        key: row.id,
        text:
          row.status === 'paused' ? t(`${row.name}（已暂停）`, `${row.name} (paused)`) : row.name,
        href: hrefs.trigger(row.id),
      })),
    },
    {
      key: 'goals',
      title: t('进行中的目标', 'Goals under way'),
      items: preview.goals.map((row) => ({
        key: row.id,
        text: row.statement,
        href: hrefs.goal(row.id),
      })),
    },
  ].filter((group) => group.items.length > 0);

  return (
    <div className="system-disconnect-impact" data-testid="disconnect-impact">
      <section>
        <h3>
          {t('马上结束，接回后也不会恢复', 'Ends now, and reconnecting does not bring it back')}
        </h3>
        {ends.length > 0 ? (
          ends
        ) : (
          <p className="text-3" data-testid="disconnect-impact-ends-nothing">
            {t(
              '现在没有授权、自动批准或等待审批的请求。',
              'No grant, automatic approval or pending request right now.',
            )}
          </p>
        )}
      </section>
      <section>
        <h3>
          {t('还在用它，用到它的那一步会失败', 'Still uses it, and fails at the step that does')}
        </h3>
        {users.length > 0 ? (
          users.map((group) => (
            <ImpactGroup
              key={group.key}
              testId={`disconnect-impact-${group.key}`}
              title={`${group.title} · ${group.items.length}`}
              items={group.items}
            />
          ))
        ) : (
          <p className="text-3" data-testid="disconnect-impact-used-by-nothing">
            {t(
              '没有 Worker、Skill、流程、定时任务或目标在用它。',
              'No Worker, Skill, procedure, scheduled task or goal uses it.',
            )}
          </p>
        )}
      </section>
      <section>
        <h3>{t('不变', 'Stays')}</h3>
        <p>
          {requests.executingCount > 0
            ? t(
                `${requests.executingCount} 个正在执行的请求照常跑完。`,
                `${plural(requests.executingCount, 'request')} already running will finish. `,
              )
            : null}
          {t(
            `${preview.operations.length} 个已发布的动作、历史和审计都保留。系统的凭证存在门里，平台不动它；要清除，请找管这个门的人。`,
            `Its ${plural(preview.operations.length, 'published action')}, history and audit are kept. The system’s credentials live in the gate and are not touched; ask whoever runs the gate to clear them.`,
          )}
        </p>
      </section>
    </div>
  );
}

interface ImpactItem {
  readonly key: string;
  readonly text: string;
  readonly href?: string;
}

/** How many names a group shows before 「全部显示」. */
const SHOWN = 6;

function ImpactGroup({
  title,
  items,
  more = 0,
  testId,
}: {
  readonly title: string;
  readonly items: readonly ImpactItem[];
  /** How many more there are than the read listed. */
  readonly more?: number;
  readonly testId: string;
}) {
  const t = useT();
  const [all, setAll] = useState(false);
  // The button goes once the rest is shown: focus goes to the first of what it brought.
  const firstMore = useFocusWhenLost<HTMLLIElement>(all ? 'all' : null);
  const shown = all ? items : items.slice(0, SHOWN);
  const rest = more > 0 ? t(`还有 ${more} 个`, `and ${more} more`) : null;
  return (
    <div data-testid={testId}>
      <h4>{title}</h4>
      <ul>
        {shown.map((item, index) => (
          <li key={item.key} {...(all && index === SHOWN ? { ref: firstMore, tabIndex: -1 } : {})}>
            {item.href !== undefined ? (
              <RouteLink href={item.href}>{item.text}</RouteLink>
            ) : (
              item.text
            )}
          </li>
        ))}
        {shown.length === items.length && rest !== null ? <li className="text-3">{rest}</li> : null}
      </ul>
      {shown.length < items.length ? (
        <Button variant="ghost" size="s" onClick={() => setAll(true)}>
          {t(`显示全部 ${items.length} 个`, `Show all ${items.length}`)}
        </Button>
      ) : null}
    </div>
  );
}

/** A disconnected system says so first: since when, by whom, what that means, and how it comes
 *  back. `ended` is what disconnecting it just now ended, for the owner who did it. */
export function DisconnectedNotice({
  detachment,
  ended,
  children,
}: {
  /** Absent while the read that says since when has not come back. */
  readonly detachment: GatekeeperDetail['detachment'];
  readonly ended?: GatekeeperDetachResultWire | null;
  /** 「重新接回」, for a reader who may. */
  readonly children?: ReactNode;
}) {
  const t = useT();
  const endedText = ended ? detachEndedText(ended, t) : null;
  return (
    <Notice tone="warn" testId="system-disconnected">
      <strong>
        {t('工作区已断开这个系统', 'This workspace disconnected this system')}
        {detachment !== undefined ? (
          <>
            {' · '}
            <time title={formatDateTime(detachment.detachedAt)} data-volatile="">
              {formatRelative(detachment.detachedAt, t)}
            </time>
            {' · '}
            {detachment.detachedByName}
          </>
        ) : null}
      </strong>
      {endedText !== null ? (
        <p className="text-small" data-testid="system-disconnected-ended">
          {endedText}
        </p>
      ) : null}
      <p className="text-small">
        {t(
          '对它的每次调用都会被拒绝，平台也不再连它。它的动作、用到它的 Worker 和历史都保留。',
          'Every call to it is refused, and the platform no longer contacts it. Its actions, the Workers that use it and its history are kept.',
        )}
      </p>
      {children ?? (
        <p className="text-small" data-testid="system-disconnected-ask">
          {t(
            '工作区所有者重新接回后才能再用。',
            'It can be used again once a workspace owner reconnects it.',
          )}
        </p>
      )}
    </Notice>
  );
}

export function ReconnectSystem({
  http,
  gatekeeperId,
  gateName,
  onReconnected,
}: {
  readonly http: CapabilityCaller;
  readonly gatekeeperId: string;
  readonly gateName: string;
  /** Resolves once the page reads the system as connected again. */
  readonly onReconnected: () => Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="row system-reconnect">
      <Confirm
        tier="medium"
        align="start"
        open={open}
        onOpenChange={setOpen}
        anchor={
          <Button
            variant="secondary"
            size="s"
            onClick={() => setOpen(true)}
            data-testid="system-reconnect"
          >
            {t('重新接回…', 'Reconnect…')}
          </Button>
        }
        title={t('重新接回', 'Reconnect')}
        target={gateName}
        impact={[
          t(
            '成员的智能体马上又能用它已发布的只读动作',
            'Members’ agents can use its published reads again at once',
          ),
          t(
            '授权和自动批准不会恢复，接回后重新给',
            'Grants and automatic approvals do not come back; give them again afterwards',
          ),
        ]}
        confirmLabel={t('接回', 'Reconnect')}
        errorOverrides={reattachErrors(t)}
        onConfirm={async () => {
          await http.call<GatekeeperReattachResultWire>('reattach_gatekeeper', { gatekeeperId });
          await onReconnected();
        }}
        testId="system-reconnect-confirm"
      />
    </div>
  );
}
