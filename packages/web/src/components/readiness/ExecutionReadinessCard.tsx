import type {
  ExecutionReadinessMissingWire,
  ExecutionReadinessWire,
  GateHealthWire,
} from '@nexttime/shared';
import { type ReactNode, useMemo, useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useLang, useT } from '../../lib/i18n.js';
import { executionReadinessMissingCodeLabel } from '../../lib/labels.js';
import { hrefs } from '../../lib/router.js';
import { sameNameIds } from '../../lib/same-name.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon } from '../kit/icon.js';
import { MoreToggle } from '../kit/more-toggle.js';
import { SameNameId } from '../kit/same-name-id.js';
import { DashboardCard } from '../kit/section.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { FixHint, useReadinessReader } from './FixHint.js';
import {
  type ReadinessReader,
  gateDownText,
  gateReasonAsk,
  gateReasonHref,
  gateReasonLink,
  gateReasonText,
  missingAsk,
  missingCauseText,
  missingKey,
  missingLinkHref,
  missingLinkLabel,
  refusalKind,
  refusalKindsOf,
} from './readiness-copy.js';
import {
  gateHealthDown,
  splitByUsable,
  useExecutionReadiness,
  useReadinessGateHealth,
} from './useExecutionReadiness.js';

/** How many unusable systems the card lists before 「还有 N 个」. */
const UNUSABLE_SHOWN = 3;

export interface ExecutionReadinessCardProps {
  readonly http: CapabilityCaller;
  /** Legacy 624: a platform administrator in a trial workspace (`admin_trial`), where the 管理员智能体
   *  is the one they mostly talk to. The card is still the entry agent's (「新对话」 starts one), so
   *  it says so by name, and an empty trial workspace is told how its systems arrive — through the
   *  admin agent's requests — instead of the entry agent having nothing to act on. */
  readonly trialWorkspace?: boolean;
}

/**
 * components/readiness/ExecutionReadinessCard: 「我的智能体」 on 今天 (batch 14a,
 * docs/console/modules-design-2026-12-24.md §11.5 rule 3, §11.6) — how many of the workspace's
 * systems the reader's entry agent can use, a bar, and under it only the ones it cannot, each with
 * why and where that is fixed or whom to ask. With no system connected at all, the two steps that
 * make the agent able to act. The only place that says all this: a chat has one line, and only when
 * the agent cannot act at all (`chat/CannotActHint`).
 *
 * Reads the caller's own readiness and never another member's (`useExecutionReadiness`). Amber is
 * on the rows' icons alone: a system that cannot be used is not an alarm about the page.
 */
export function ExecutionReadinessCard(props: ExecutionReadinessCardProps) {
  // #541 acceptance must-fix 2: a role that can never read its own readiness (an auditor — not on
  // the kernel's auditor allowlist) gets no card at all, rather than a 「无法加载」 with a 重试 that
  // can only fail again; its read-only role is said on the pages it can use.
  const can = useRoleCan(props.http);
  const allowed = can('execution_readiness');
  return allowed === false ? null : <ReadinessCardBody {...props} roleChecked={allowed === true} />;
}

function CardShell({ children }: { readonly children: ReactNode }) {
  const t = useT();
  return (
    <DashboardCard
      title={t('我的智能体', 'My agent')}
      actions={
        <a href={hrefs.agent()} className="link-inline text-13">
          {t('设置', 'Settings')}
        </a>
      }
      padded={false}
      headRule={false}
      data-testid="today-agent"
    >
      {children}
    </DashboardCard>
  );
}

function ReadinessCardBody({
  http,
  trialWorkspace = false,
  roleChecked,
}: ExecutionReadinessCardProps & { readonly roleChecked: boolean }) {
  const t = useT();
  // Held until the role is known, so a role that may not read it never asks.
  const readiness = useExecutionReadiness(http, { enabled: roleChecked });
  // Legacy 253: whether each gate answers now, from a read of its own that may wait on a probe.
  const health = useReadinessGateHealth(http, { enabled: roleChecked });
  const reader = useReadinessReader(http);

  if (readiness.state.status === 'loading') {
    return (
      <CardShell>
        <div className="px-4 pb-4" data-testid="execution-readiness-loading">
          <SkeletonRows
            count={2}
            label={t('正在检查智能体能用什么…', 'Checking what your agent can use…')}
          />
        </div>
      </CardShell>
    );
  }
  if (readiness.state.status === 'error') {
    return (
      <CardShell>
        <div className="px-4 pb-4">
          <ErrorBanner
            error={readiness.state.error}
            title={t('无法加载执行就绪状态', 'Could not load execution readiness')}
            onRetry={() => void readiness.reload()}
            retryLabel={t('重试', 'Retry')}
            testId="execution-readiness-error"
          />
        </div>
      </CardShell>
    );
  }
  // C-011: a system the owner disconnected is not one this workspace has: it is not counted, and
  // named only where a published Worker still uses it (`missing[]`'s `detached`).
  const read = readiness.state.data;
  const data = { ...read, gates: read.gates.filter((gate) => gate.reason !== 'detached') };
  const known = { ...reader, owners: data.owners };
  return (
    <CardShell>
      <div data-testid="execution-readiness-body" data-ready={data.ready}>
        {data.gates.length === 0 ? (
          <FirstSteps
            data={data}
            reader={known}
            trialWorkspace={trialWorkspace}
            allDisconnected={read.gates.length > 0}
          />
        ) : (
          <Systems
            data={data}
            gateNames={new Map(read.gates.map((gate) => [gate.gateId, gate.name]))}
            health={health}
            reader={known}
            trialWorkspace={trialWorkspace}
          />
        )}
      </div>
    </CardShell>
  );
}

type GateWire = ExecutionReadinessWire['gates'][number];

/** One line of the card: what is wrong, why, and where it is fixed — a link at the end of the
 *  title's line, or under the reason whom to ask. */
function Row({
  mark,
  title,
  text,
  href,
  label,
  ask,
  ...data
}: {
  readonly mark: ReactNode;
  readonly title: ReactNode;
  readonly text: ReactNode;
  readonly href?: string | undefined;
  readonly label?: string | undefined;
  readonly ask?: string | undefined;
  readonly 'data-testid': string;
  readonly 'data-gate-id'?: string;
  readonly 'data-status'?: string;
  readonly 'data-health'?: string | undefined;
}) {
  const { lang } = useLang();
  return (
    <li className="agent-row" {...data}>
      {mark}
      <span className="agent-row-title">{title}</span>
      {href !== undefined ? <FixHint href={href} label={label} ask={undefined} /> : null}
      <span className="agent-row-text">
        {text}
        {href === undefined && ask !== undefined ? (
          <>
            {/* A Chinese full stop carries its own space. */}
            {lang === 'en' ? ' ' : null}
            <FixHint href={undefined} label={undefined} ask={ask} />
          </>
        ) : null}
      </span>
    </li>
  );
}

const WARN_MARK = (
  <span className="agent-row-mark">
    <Icon name="alert" size="s" />
  </span>
);

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/** A workspace with no system connected: what makes the agent able to act, in order. A step that is
 *  done says so and offers nothing. */
function FirstSteps({
  data,
  reader,
  trialWorkspace,
  allDisconnected,
}: {
  readonly data: ExecutionReadinessWire;
  readonly reader: ReadinessReader;
  readonly trialWorkspace: boolean;
  /** C-011: it had systems, and its owner disconnected each. */
  readonly allDisconnected: boolean;
}) {
  const t = useT();
  const connect: ExecutionReadinessMissingWire = { code: 'no_enabled_gate' };
  const worker: ExecutionReadinessMissingWire = { code: 'no_published_worker' };
  const hasWorker = data.workers.length > 0;
  const step = (n: number, done: boolean) => (
    <span className="agent-step" data-done={done || undefined} aria-hidden="true">
      {done ? <Icon name="check" size="s" /> : n}
    </span>
  );
  return (
    <>
      <p className="agent-lead" data-testid="execution-readiness-summary">
        {t('做完这两步，它就能在系统里动手。', 'Two steps, and it can act in your systems.')}
      </p>
      <ol className="agent-rows" data-testid="execution-readiness-missing">
        <Row
          mark={step(1, false)}
          title={t('接入一个系统', 'Connect a system')}
          text={
            allDisconnected
              ? t(
                  '工作区断开了所有系统。重新接回一个，或者接入新的。',
                  'Every system of this workspace was disconnected. Reconnect one, or connect another.',
                )
              : trialWorkspace
                ? t(
                    '这个试验工作区还没有接入系统。管理员智能体会在对话里申请接入，你在「系统与授权」里完成连接后就接上了；也可以自己启用一个门。入口 agent（新对话）同样要等有了系统才能用。',
                    'This trial workspace has no system connected yet. The admin agent asks to connect one in its chat, and it is connected once you complete the connection under Systems & access; you can also enable a gate yourself. The entry agent (New chat) needs a system too before it can act.',
                  )
                : missingCauseText(connect, NO_NAMES, t)
          }
          href={missingLinkHref(connect, reader)}
          label={missingLinkLabel(connect, t, reader)}
          ask={missingAsk(connect, reader, t)}
          data-testid="execution-readiness-missing-item"
        />
        {hasWorker ? (
          <Row
            mark={step(2, true)}
            title={t('安装或发布一个 Worker', 'Install or publish a Worker')}
            text={t('已经有 Worker 了。', 'Done: there is a Worker.')}
            data-testid="execution-readiness-step-done"
          />
        ) : (
          <Row
            mark={step(2, false)}
            title={t('安装或发布一个 Worker', 'Install or publish a Worker')}
            text={missingCauseText(worker, NO_NAMES, t)}
            href={missingLinkHref(worker, reader)}
            label={missingLinkLabel(worker, t, reader)}
            ask={missingAsk(worker, reader, t)}
            data-testid="execution-readiness-missing-item"
          />
        )}
      </ol>
    </>
  );
}

function Systems({
  data,
  gateNames,
  health,
  reader,
  trialWorkspace,
}: {
  readonly data: ExecutionReadinessWire;
  /** Of every gate the read has, a disconnected one's too. */
  readonly gateNames: ReadonlyMap<string, string>;
  /** Legacy 253: gate id → health (`useReadinessGateHealth`); empty while unknown. */
  readonly health: ReadonlyMap<string, GateHealthWire>;
  readonly reader: ReadinessReader;
  readonly trialWorkspace: boolean;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const { gates } = data;
  const { usable, unusable } = splitByUsable(gates, health);
  // Two gates can share a name: each of those carries its short id.
  const same = useMemo(
    () =>
      sameNameIds(
        gates,
        (gate) => gate.gateId,
        (gate) => gate.name,
      ),
    [gates],
  );
  const refusalKinds = refusalKindsOf(gates);
  const viaWorker = usable.filter((gate) => gate.status === 'via_worker').length;
  // Workspace-wide gaps no one system's row can say — a disconnected system a Worker still uses has
  // no row; every other item in `missing[]` restates one gate's own reason, which its row gives.
  const gaps = data.missing.filter(
    (item) =>
      item.code === 'detached' || (item.gateId === undefined && item.code !== 'no_enabled_gate'),
  );
  const shown = expanded ? unusable : unusable.slice(0, UNUSABLE_SHOWN);
  const folded = unusable.length - UNUSABLE_SHOWN;

  return (
    <>
      <div className="agent-count">
        <p data-testid="execution-readiness-summary">
          <strong>
            {usable.length} / {gates.length}
          </strong>{' '}
          {trialWorkspace
            ? t('个系统，入口 agent（新对话）能用', 'systems the entry agent (New chat) can use')
            : t('个系统能用', 'systems it can use')}
        </p>
        <span className="mini-bar" aria-hidden="true">
          <span style={{ width: `${(usable.length / gates.length) * 100}%` }} />
        </span>
        {viaWorker > 0 ? (
          <p className="agent-count-note" data-testid="execution-readiness-via-worker">
            {t(
              `其中 ${viaWorker} 个要委派给 Worker 才能用`,
              `${viaWorker} of them only through a Worker`,
            )}
          </p>
        ) : null}
      </div>
      {gaps.length > 0 ? (
        <ul className="agent-rows" data-testid="execution-readiness-missing">
          {gaps.map((item) => (
            <Row
              key={missingKey(item)}
              mark={WARN_MARK}
              title={executionReadinessMissingCodeLabel(item.code, t)}
              text={missingCauseText(item, gateNames, t, refusalKinds)}
              href={missingLinkHref(item, reader)}
              label={missingLinkLabel(item, t, reader)}
              ask={missingAsk(item, reader, t)}
              data-testid="execution-readiness-missing-item"
            />
          ))}
        </ul>
      ) : null}
      {unusable.length > 0 ? (
        <ul
          className="agent-rows"
          aria-label={t('用不了的系统', 'Systems it cannot use')}
          data-testid="execution-readiness-gates"
        >
          {shown.map((gate) => (
            <GateRow
              key={gate.gateId}
              gate={gate}
              health={health.get(gate.gateId)}
              name={
                <>
                  {gate.name}
                  <SameNameId id={gate.gateId} same={same} />
                </>
              }
              reader={reader}
            />
          ))}
        </ul>
      ) : null}
      {folded > 0 ? (
        <MoreToggle
          expanded={expanded}
          onChange={setExpanded}
          more={t(`还有 ${folded} 个用不了`, `${folded} more it cannot use`)}
          testId="execution-readiness-toggle"
        />
      ) : null}
    </>
  );
}

/** One system the agent cannot use: the first thing in the way, or (legacy 253) a gate it may reach
 *  that does not answer now. That one has nothing to fix in the workspace's settings — the access
 *  is unchanged and works again once the gate does — so it leads to the gate's own details. */
function GateRow({
  gate,
  health,
  name,
  reader,
}: {
  readonly gate: GateWire;
  readonly health: GateHealthWire | undefined;
  readonly name: ReactNode;
  readonly reader: ReadinessReader;
}) {
  const t = useT();
  const row = {
    mark: WARN_MARK,
    title: name,
    'data-testid': 'execution-readiness-gate',
    'data-gate-id': gate.gateId,
    'data-status': gate.status,
    'data-health': health,
  };
  if (gate.status !== 'unreachable') {
    return (
      <Row
        {...row}
        text={gateHealthDown(health) ? gateDownText(health, gate.status, t) : null}
        href={hrefs.gatekeeper(gate.gateId)}
        label={t('看门详情', 'See the gate')}
      />
    );
  }
  const { reason } = gate;
  return (
    <Row
      {...row}
      text={gateReasonText(reason, t, 'me', refusalKind(gate.definitionMismatch))}
      {...(reason !== undefined
        ? {
            href: gateReasonHref(reason, reader, 'me', gate.gateId),
            label: gateReasonLink(reason, t),
            ask: gateReasonAsk(reason, reader, t),
          }
        : {})}
    />
  );
}
