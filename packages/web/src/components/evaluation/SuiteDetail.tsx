import type {
  EvalCaseSummaryWire,
  EvalFixtureGateWire,
  EvalSuiteWire,
  GatekeeperSummaryWire,
  OperationSummaryWire,
} from '@nexttime/shared';
import { useCallback, useState } from 'react';
import { useResource } from '../../hooks/useResource.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { workerItemId } from '../../lib/catalog.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { isVersionChangedError } from '../../lib/errors.js';
import {
  liveStateNotice,
  operationDiffParts,
  pinnedWorkerName,
  shownName,
  suiteChangeText,
  suiteVersionStep,
  syncPreview,
  writeErrors,
} from '../../lib/evaluation.js';
import { actionKindTagText, formatDateTime, formatRelative } from '../../lib/format.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import type { WorkerDefinitionSummary } from '../../lib/tasks.js';
import { Button } from '../kit/button.js';
import { Confirm } from '../kit/confirm.js';
import { CopyButton } from '../kit/copy-button.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Field, describedBy } from '../kit/field.js';
import { InlineError } from '../kit/inline-error.js';
import { KeyValue, type KeyValueItem } from '../kit/key-value.js';
import { Notice } from '../kit/notice.js';
import { RefChip } from '../kit/ref-chip.js';
import { Select } from '../kit/select.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StatusChip } from '../kit/status-chip.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Textarea } from '../kit/textarea.js';
import { type OpenedCase, SuiteCases } from './SuiteCases.js';
import { useFocusAfterChange, useLoadWhen } from './hooks.js';

export interface SuiteDetailProps {
  readonly http: CapabilityCaller;
  readonly suiteId: string;
  /** `list_worker_definitions{kind:'worker'}` (published rows) — names the pinned Worker and offers
   *  the versions a repin can pick; `undefined` while it loads. */
  readonly definitions: readonly WorkerDefinitionSummary[] | undefined;
  readonly principalNames: ReadonlyMap<string, string>;
  /** The suite as a change (or a re-read after one) left it, for the list beside it. */
  readonly onChanged: (suite: EvalSuiteWire) => void;
}

const REASON_MAX = 500;

/**
 * components/evaluation/SuiteDetail (S10 E3-1a): one evaluation suite — the Worker version it pins
 * (换版本), its canary (shown to people only; an agent never reads a suite), its fixture gates (the
 * real gates' published operations frozen into it, with whether each still matches its gate, 同步
 * and 移除), and every version's change. Each write moves the suite one version on; the console
 * names the version it showed, so a change somebody else made in between is never overwritten.
 */
export function SuiteDetail({
  http,
  suiteId,
  definitions,
  principalNames,
  onChanged,
}: SuiteDetailProps) {
  const t = useT();
  const can = useRoleCan(http);
  const load = useCallback(
    () => http.call<EvalSuiteWire>('get_eval_suite', { suiteId }),
    [http, suiteId],
  );
  const suite = useResource(load);
  const mutate = suite.mutate;
  // A removed gate takes its card, and the 移除 that had focus, with it.
  const [gatesSection, focusGatesSection] = useFocusAfterChange<HTMLElement>();
  // The case sheet, held here so a fixture gate card can open the cases that use its gate.
  const [openedCase, setOpenedCase] = useState<OpenedCase | null>(null);

  const reread = useCallback(async () => {
    const fresh = await http.call<EvalSuiteWire>('get_eval_suite', { suiteId });
    mutate(() => fresh);
    onChanged(fresh);
  }, [http, suiteId, mutate, onChanged]);

  if (suite.state.status === 'loading') {
    return (
      <SkeletonRows
        count={4}
        label={t('正在加载用例集', 'Loading evaluation suite')}
        testId="eval-suite-loading"
      />
    );
  }
  if (suite.state.status === 'error') {
    return (
      <ErrorBanner
        error={suite.state.error}
        title={t('无法加载用例集', 'Could not load the evaluation suite')}
        onRetry={() => void suite.reload()}
        testId="eval-suite-error"
      />
    );
  }
  const data = suite.state.data;

  /** The fields every change carries: the suite, and the version the reader saw. */
  const at = { suiteId: data.id, suiteVersion: data.version };

  /** One governed change at the version shown; the result replaces the suite. A stale version
   *  re-reads the suite and rethrows, so the confirm says what happened and stays open. */
  async function changeTo(write: () => Promise<EvalSuiteWire>): Promise<EvalSuiteWire> {
    try {
      const next = await write();
      mutate(() => next);
      onChanged(next);
      return next;
    } catch (err) {
      if (isVersionChangedError(err)) await reread().catch(() => undefined);
      throw err;
    }
  }
  async function change(write: () => Promise<EvalSuiteWire>): Promise<void> {
    await changeTo(write);
  }

  const workerName = pinnedWorkerName(definitions, data.workerDefinition);
  const pinDeprecated = data.workerDefinition.status !== 'published';
  const liveGateIds = new Set(data.fixtureGates.map((gate) => gate.gatekeeperId));

  const overview: KeyValueItem[] = [
    {
      key: 'worker',
      label: t('钉住的 Worker', 'Pinned Worker'),
      value: (
        <span className="row-wrap">
          <RefChip
            kind="workerDefinition"
            id={data.workerDefinition.id}
            name={workerName ? `${workerName} v${data.workerDefinition.version}` : null}
            href={hrefs.catalog(
              'workers',
              workerItemId({
                id: data.workerDefinition.id,
                version: data.workerDefinition.version,
              }),
            )}
            http={http}
            size="s"
            testId="eval-suite-worker"
          />
          {workerName === undefined ? (
            <span className="text-3 text-small">v{data.workerDefinition.version}</span>
          ) : null}
          {pinDeprecated ? (
            <StatusChip
              machine="publishable"
              status={data.workerDefinition.status}
              size="s"
              testId="eval-suite-worker-status"
            />
          ) : null}
          {can('repin_eval_suite') !== false ? (
            <RepinConfirm
              suite={data}
              definitions={definitions}
              onRepin={(version, reason) =>
                change(() =>
                  http.call<EvalSuiteWire>('repin_eval_suite', {
                    ...at,
                    workerDefinitionVersion: version,
                    ...(reason !== '' ? { reason } : {}),
                  }),
                )
              }
            />
          ) : null}
        </span>
      ),
    },
    {
      key: 'version',
      label: t('用例集版本', 'Suite version'),
      value: <span className="tabular">v{data.version}</span>,
    },
    {
      key: 'canary',
      label: 'canary',
      value: (
        <span className="stack-s">
          <span className="row-wrap">
            <span className="mono wrap-anywhere" data-testid="eval-suite-canary">
              {data.canary}
            </span>
            <CopyButton value={data.canary} label={t('复制 canary', 'Copy canary')} />
          </span>
          <span className="text-3 text-small">
            {t(
              '这串标记只出现在用例集里。它若出现在智能体可读的地方（对话、图谱、Skill），说明评测内容泄露了。',
              'This marker exists only in the suite. If it ever shows up where an agent can read (a chat, the graph, a Skill), evaluation content has leaked.',
            )}
          </span>
        </span>
      ),
    },
    {
      key: 'created',
      label: t('创建', 'Created'),
      value: (
        <span className="row-wrap">
          <RefChip
            kind="principal"
            id={data.createdBy}
            name={principalNames.get(data.createdBy) ?? null}
            http={http}
            size="s"
          />
          <time className="text-3" title={formatDateTime(data.createdAt)}>
            {formatRelative(data.createdAt, t)}
          </time>
        </span>
      ),
    },
  ];

  return (
    <div className="stack" data-testid="eval-suite-detail" data-suite-id={data.id}>
      <header className="stack-s">
        <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
          <h2 className="catalog-detail-title wrap-anywhere" data-testid="eval-suite-title">
            {data.name}
          </h2>
          <span className="text-3 tabular">
            {t(`用例集 v${data.version}`, `Suite v${data.version}`)}
          </span>
        </div>
        {data.description !== '' ? (
          <p className="pre-wrap text-2" data-testid="eval-suite-description">
            {data.description}
          </p>
        ) : null}
        <p className="text-3 text-small">
          {t(
            '用例集只给人看：智能体的搜索、图谱和工具都读不到它。',
            'A suite is shown to people only: no agent search, graph read or tool reaches it.',
          )}
        </p>
      </header>

      <section className="stack-s">
        <span className="section-title">{t('概览', 'Overview')}</span>
        <KeyValue items={overview} testId="eval-suite-overview" />
        {pinDeprecated ? (
          <Notice tone="warn" testId="eval-suite-worker-deprecated">
            {t(
              `钉住的 Worker v${data.workerDefinition.version} 已经弃用。用例集照旧按这个版本记录；需要时用「换版本」改钉一个已发布的版本。`,
              `The pinned Worker v${data.workerDefinition.version} is deprecated. The suite still records this version; repin a published one with “Change version” when needed.`,
            )}
          </Notice>
        ) : null}
      </section>

      <section
        ref={gatesSection}
        tabIndex={-1}
        aria-label={t('模拟系统', 'Simulated systems')}
        className="stack-s"
        data-testid="eval-suite-fixture-gates"
      >
        <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
          <span className="section-title">{t('模拟系统', 'Simulated systems')}</span>
          {can('add_eval_fixture_gate') !== false ? (
            <AddFixtureGateConfirm
              http={http}
              liveGateIds={liveGateIds}
              suiteVersion={data.version}
              onAdd={(gatekeeperId) =>
                change(() =>
                  http.call<EvalSuiteWire>('add_eval_fixture_gate', { ...at, gatekeeperId }),
                )
              }
            />
          ) : null}
        </div>
        <p className="text-3 text-small">
          {t(
            '模拟系统冻结一个门的名字和已发布动作：评测时 Worker 看到同样的工具，由模拟规则作答，不会调用真实系统。',
            'A simulated system freezes a gate’s name and published actions: under evaluation the Worker sees the same tools, answered by its simulation rules, and no real system is called.',
          )}
        </p>
        {data.fixtureGates.length === 0 ? (
          <p className="text-3" data-testid="eval-suite-fixture-gates-empty">
            {t('还没有模拟系统。', 'No simulated system yet.')}
          </p>
        ) : (
          data.fixtureGates.map((gate) => (
            <FixtureGateCard
              key={gate.gatekeeperId}
              http={http}
              gate={gate}
              suiteVersion={data.version}
              principalNames={principalNames}
              usedBy={data.cases.filter((item) =>
                item.fixtureOperations.some((pair) => pair.gatekeeperId === gate.gatekeeperId),
              )}
              onOpenCase={(caseId) => setOpenedCase({ mode: 'case', caseId })}
              onSync={
                can('sync_eval_fixture_gate') !== false
                  ? () =>
                      change(() =>
                        http.call<EvalSuiteWire>('sync_eval_fixture_gate', {
                          ...at,
                          gatekeeperId: gate.gatekeeperId,
                        }),
                      )
                  : undefined
              }
              onRemove={
                can('remove_eval_fixture_gate') !== false
                  ? async (reason) => {
                      await change(() =>
                        http.call<EvalSuiteWire>('remove_eval_fixture_gate', {
                          ...at,
                          gatekeeperId: gate.gatekeeperId,
                          reason,
                        }),
                      );
                      focusGatesSection();
                    }
                  : undefined
              }
            />
          ))
        )}
      </section>

      <SuiteCases
        http={http}
        suite={data}
        principalNames={principalNames}
        change={changeTo}
        opened={openedCase}
        onOpenedChange={setOpenedCase}
      />

      <section className="stack-s" data-testid="eval-suite-history">
        <span className="section-title">{t('变更记录', 'History')}</span>
        <ol className="eval-suite-history">
          {[...data.history]
            .sort((a, b) => b.version - a.version)
            .map((entry) => (
              <li
                key={entry.version}
                data-testid="eval-suite-history-entry"
                data-version={entry.version}
              >
                <span className="row-wrap">
                  <span className="tag tabular">v{entry.version}</span>
                  <span>{suiteChangeText(entry, t)}</span>
                </span>
                <span className="row-wrap text-3 text-small">
                  <RefChip
                    kind="principal"
                    id={entry.actorId}
                    name={principalNames.get(entry.actorId) ?? null}
                    http={http}
                    size="s"
                    testId="eval-suite-history-actor"
                  />
                  <span className="meta-sep" />
                  <time title={formatDateTime(entry.createdAt)}>
                    {formatRelative(entry.createdAt, t)}
                  </time>
                </span>
                {entry.reason !== null ? (
                  <span
                    className="pre-wrap text-2 text-small"
                    data-testid="eval-suite-history-reason"
                  >
                    {t('原因：', 'Reason: ')}
                    {entry.reason}
                  </span>
                ) : null}
              </li>
            ))}
        </ol>
      </section>
    </div>
  );
}

/** The gate's published Operations as `list_operations` shows the reader now (by name). */
async function publishedOperations(
  http: CapabilityCaller,
  gatekeeperId: string,
): Promise<readonly OperationSummaryWire[]> {
  const page = await http.call<{ items: readonly OperationSummaryWire[] }>('list_operations', {
    gatekeeperId,
  });
  return page.items
    .filter((op) => op.status === 'published')
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function RepinConfirm({
  suite,
  definitions,
  onRepin,
}: {
  readonly suite: EvalSuiteWire;
  readonly definitions: readonly WorkerDefinitionSummary[] | undefined;
  readonly onRepin: (version: number, reason: string) => Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState('');
  const [reason, setReason] = useState('');
  const pinned = suite.workerDefinition;
  const versions = (definitions ?? [])
    .filter(
      (row) =>
        row.id === pinned.id &&
        row.kind === 'worker' &&
        row.status === 'published' &&
        row.version !== pinned.version,
    )
    .map((row) => row.version)
    .sort((a, b) => b - a);
  const noOther = definitions !== undefined && versions.length === 0;
  const reasonId = 'eval-suite-repin-reason';
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setReason('');
      }}
      anchor={
        <span className="row-wrap">
          <Button
            variant="ghost"
            size="s"
            disabled={noOther || definitions === undefined}
            onClick={() => {
              // The newest other published version is the usual pick.
              setVersion(versions[0] !== undefined ? String(versions[0]) : '');
              setOpen(true);
            }}
            data-testid="eval-suite-repin-trigger"
          >
            {t('换版本', 'Change version')}
          </Button>
          <StillNeeded
            reason={
              noOther
                ? t(
                    '这个 Worker 没有别的已发布版本可换。',
                    'This Worker has no other published version to pin.',
                  )
                : null
            }
            testId="eval-suite-repin-none"
          />
        </span>
      }
      title={t('换钉住的 Worker 版本', 'Change the pinned Worker version')}
      description={t(
        '用例集改钉同一个 Worker 的另一个已发布版本；之前的用例集版本仍记着原来的版本。',
        'The suite pins another published version of the same Worker; earlier suite versions still record the old one.',
      )}
      target={suite.name}
      impact={[
        `Worker v${pinned.version} → v${version === '' ? '?' : version}`,
        suiteVersionStep(suite.version, t),
      ]}
      confirmLabel={t('换版本', 'Change version')}
      confirmDisabled={version === ''}
      onConfirm={() => onRepin(Number(version), reason.trim())}
      errorOverrides={writeErrors(t)}
      testId="eval-suite-repin"
    >
      <Field id="eval-suite-repin-version" label={t('改钉的版本', 'Version to pin')} required>
        <Select
          id="eval-suite-repin-version"
          aria-label={t('改钉的版本', 'Version to pin')}
          value={version}
          onChange={(event) => setVersion(event.target.value)}
          data-testid="eval-suite-repin-version"
        >
          {versions.map((v) => (
            <option key={v} value={String(v)}>
              v{v}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        id={reasonId}
        label={t('原因', 'Reason')}
        hint={t('可选，记入变更记录。', 'Optional; kept in the history.')}
      >
        <Textarea
          id={reasonId}
          aria-label={t('原因', 'Reason')}
          value={reason}
          maxLength={REASON_MAX}
          onChange={(event) => setReason(event.target.value)}
          aria-describedby={describedBy(reasonId, true, false)}
          data-testid={reasonId}
        />
      </Field>
    </Confirm>
  );
}

function AddFixtureGateConfirm({
  http,
  liveGateIds,
  suiteVersion,
  onAdd,
}: {
  readonly http: CapabilityCaller;
  readonly liveGateIds: ReadonlySet<string>;
  readonly suiteVersion: number;
  readonly onAdd: (gatekeeperId: string) => Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [gateId, setGateId] = useState('');
  const gates = useLoadWhen(open ? 'gates' : null, async () => {
    const page = await http.call<{ items: readonly GatekeeperSummaryWire[] }>(
      'list_gatekeepers',
      {},
    );
    return page.items;
  });
  const operations = useLoadWhen(open && gateId !== '' ? gateId : null, () =>
    publishedOperations(http, gateId),
  );
  const choices = (gates.data ?? [])
    .filter((gate) => !liveGateIds.has(gate.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const chosen = choices.find((gate) => gate.id === gateId);
  const nothingPublished = operations.status === 'ready' && (operations.data ?? []).length === 0;
  const missing = [
    gateId === '' ? t('选择一个门', 'choose a gate') : null,
    nothingPublished ? t('选一个有已发布动作的门', 'choose a gate with a published action') : null,
  ].filter((item): item is string => item !== null);

  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setGateId('');
      }}
      anchor={
        <Button
          variant="secondary"
          size="s"
          onClick={() => setOpen(true)}
          data-testid="eval-suite-add-gate-trigger"
        >
          {t('添加模拟系统', 'Add simulated system')}
        </Button>
      }
      title={t('添加模拟系统', 'Add simulated system')}
      description={t(
        '把这个门的名字和它现在已发布的动作冻结进用例集。之后门再变，模拟系统不跟着变，需要时再同步。',
        'Freezes the gate’s name and the actions it publishes now into the suite. Later changes to the gate do not follow; sync it when needed.',
      )}
      target={chosen === undefined ? undefined : shownName(chosen.name)}
      impact={[suiteVersionStep(suiteVersion, t)]}
      confirmLabel={t('添加', 'Add')}
      confirmDisabled={missing.length > 0 || operations.status !== 'ready'}
      onConfirm={() => onAdd(gateId)}
      errorOverrides={writeErrors(t)}
      testId="eval-suite-add-gate"
    >
      {gates.status === 'error' ? (
        <InlineError error={gates.error} testId="eval-suite-add-gate-gates-error" />
      ) : gates.status === 'ready' && choices.length === 0 ? (
        <p className="text-3" data-testid="eval-suite-add-gate-none">
          {t(
            '工作区的门都已经在这个用例集里了。',
            'Every gate in the workspace is already in this suite.',
          )}
        </p>
      ) : (
        <Field id="eval-suite-add-gate-select" label={t('门', 'Gate')} required>
          <Select
            id="eval-suite-add-gate-select"
            aria-label={t('门', 'Gate')}
            value={gateId}
            disabled={gates.status !== 'ready'}
            onChange={(event) => setGateId(event.target.value)}
            data-testid="eval-suite-add-gate-select"
          >
            <option value="">
              {gates.status === 'ready'
                ? t('选择一个门', 'Choose a gate')
                : t('加载中…', 'Loading…')}
            </option>
            {choices.map((gate) => (
              <option key={gate.id} value={gate.id}>
                {shownName(gate.name)}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {operations.status === 'error' ? (
        <InlineError error={operations.error} testId="eval-suite-add-gate-ops-error" />
      ) : null}
      {operations.status === 'ready' ? (
        nothingPublished ? (
          <Notice tone="warn" testId="eval-suite-add-gate-unpublished">
            {t(
              '这个门还没有已发布的动作，没有可冻结的内容。先在「系统与授权」发布它的动作。',
              'This gate publishes no action yet, so there is nothing to freeze. Publish its actions under Systems & access first.',
            )}
          </Notice>
        ) : (
          <div className="stack-s" data-testid="eval-suite-add-gate-preview">
            <span className="text-small text-2">
              {t('将冻结这些已发布的动作：', 'These published actions will be frozen:')}
            </span>
            <OperationList operations={operations.data ?? []} />
          </div>
        )
      ) : null}
      <StillNeeded items={missing} testId="eval-suite-add-gate-missing" />
    </Confirm>
  );
}

function OperationList({
  operations,
}: {
  readonly operations: readonly {
    readonly name: string;
    readonly version: number;
    readonly mode: string;
    readonly description?: string | null;
  }[];
}) {
  return (
    <ul className="stack-s eval-fixture-operations" data-testid="eval-fixture-operations">
      {operations.map((op) => (
        <li key={op.name} className="stack-s" data-testid="eval-fixture-operation">
          <span className="row-wrap">
            <span className="mono wrap-anywhere" data-testid="eval-fixture-operation-name">
              {actionKindTagText(op.name)}
            </span>
            <span className="text-3 text-small tabular">v{op.version}</span>
            <StatusChip machine="operationMode" status={op.mode} size="s" />
          </span>
          {op.description ? <span className="text-3 text-small">{op.description}</span> : null}
        </li>
      ))}
    </ul>
  );
}

function FixtureGateCard({
  http,
  gate,
  suiteVersion,
  principalNames,
  usedBy,
  onOpenCase,
  onSync,
  onRemove,
}: {
  readonly http: CapabilityCaller;
  readonly gate: EvalFixtureGateWire;
  readonly suiteVersion: number;
  readonly principalNames: ReadonlyMap<string, string>;
  /** The cases the suite holds whose fixture rules answer through this gate. */
  readonly usedBy: readonly EvalCaseSummaryWire[];
  readonly onOpenCase: (caseId: string) => void;
  /** Absent when the reader's role may not sync (or remove): no button then. */
  readonly onSync?: () => Promise<void>;
  readonly onRemove?: (reason: string) => Promise<void>;
}) {
  const t = useT();
  const notice = liveStateNotice(gate.liveState, t);
  const gateName = shownName(gate.gateName);
  // A sync that brings the gate back in line takes its 同步 button away.
  const [card, focusCard] = useFocusAfterChange<HTMLDivElement>();
  return (
    <div
      ref={card}
      tabIndex={-1}
      aria-label={t(`模拟系统 ${gateName}`, `Simulated system ${gateName}`)}
      className="stack-s rounded-m border border-border p-3"
      data-testid="eval-fixture-gate"
      data-gate-id={gate.gatekeeperId}
      data-live-state={gate.liveState}
    >
      <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
        <span className="row-wrap">
          <RefChip
            kind="gatekeeper"
            id={gate.gatekeeperId}
            name={gateName}
            href={hrefs.gatekeeper(gate.gatekeeperId)}
            size="s"
          />
          <span className="text-3 text-small">
            {t(`用例集 v${gate.addedInVersion} 时冻结`, `frozen at suite v${gate.addedInVersion}`)}
          </span>
          <RefChip
            kind="principal"
            id={gate.addedBy}
            name={principalNames.get(gate.addedBy) ?? null}
            http={http}
            size="s"
            testId="eval-fixture-gate-added-by"
          />
        </span>
        <span className="row-wrap">
          {onSync !== undefined && gate.liveState === 'changed' ? (
            <SyncFixtureGateConfirm
              http={http}
              gate={gate}
              suiteVersion={suiteVersion}
              usedBy={usedBy}
              onSync={async () => {
                await onSync();
                focusCard();
              }}
            />
          ) : null}
          {onRemove !== undefined ? (
            <RemoveFixtureGateConfirm
              gate={gate}
              suiteVersion={suiteVersion}
              usedBy={usedBy.length}
              onRemove={onRemove}
            />
          ) : null}
        </span>
      </div>
      {notice !== null ? (
        <Notice tone="warn" testId="eval-fixture-gate-notice">
          {notice}
        </Notice>
      ) : null}
      {usedBy.length > 0 ? (
        <div className="row-wrap text-small" data-testid="eval-fixture-gate-used-by">
          <span className="text-3">
            {t(`${usedBy.length} 条用例用到它：`, `Used by ${usedBy.length} case(s):`)}
          </span>
          {usedBy.map((item) => (
            <Button
              key={item.id}
              variant="ghost"
              size="s"
              className="wrap-anywhere"
              onClick={() => onOpenCase(item.id)}
              data-testid="eval-fixture-gate-used-by-case"
            >
              {item.title}
            </Button>
          ))}
        </div>
      ) : null}
      <OperationList operations={gate.operations} />
    </div>
  );
}

function SyncFixtureGateConfirm({
  http,
  gate,
  suiteVersion,
  usedBy,
  onSync,
}: {
  readonly http: CapabilityCaller;
  readonly gate: EvalFixtureGateWire;
  readonly suiteVersion: number;
  readonly usedBy: readonly EvalCaseSummaryWire[];
  readonly onSync: () => Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const now = useLoadWhen(open ? gate.gatekeeperId : null, () =>
    publishedOperations(http, gate.gatekeeperId),
  );
  const preview = now.status === 'ready' ? syncPreview(gate.operations, now.data ?? []) : null;
  const gateName = shownName(gate.gateName);
  const parts = preview === null ? [] : operationDiffParts(preview, t);
  // Cases whose rules answer an operation the sync drops: they stop matching (#810 UX P3-4).
  const stranded =
    preview === null
      ? 0
      : usedBy.filter((item) =>
          item.fixtureOperations.some(
            (pair) =>
              pair.gatekeeperId === gate.gatekeeperId &&
              preview.removedOperations.includes(pair.operation),
          ),
        ).length;
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={setOpen}
      anchor={
        <Button
          variant="secondary"
          size="s"
          onClick={() => setOpen(true)}
          data-testid="eval-fixture-gate-sync-trigger"
        >
          {t('同步', 'Sync')}
        </Button>
      }
      title={t(`同步模拟系统 ${gateName}`, `Sync simulated system ${gateName}`)}
      description={t(
        '按门现在已发布的动作重新冻结。之前的用例集版本仍保留原来冻结的定义。',
        'Freezes the gate again from the actions it publishes now. Earlier suite versions keep the definitions frozen before.',
      )}
      target={gateName}
      impact={[
        ...parts,
        ...(stranded > 0
          ? [
              t(
                `${stranded} 条用例的规则用到要移除的动作，同步后会对不上`,
                `${stranded} case(s) have rules on an action the sync removes; they will no longer match`,
              ),
            ]
          : []),
        suiteVersionStep(suiteVersion, t),
      ]}
      confirmLabel={t('同步', 'Sync')}
      onConfirm={onSync}
      errorOverrides={writeErrors(t)}
      testId="eval-fixture-gate-sync"
    >
      {now.status === 'error' ? (
        <InlineError error={now.error} testId="eval-fixture-gate-sync-preview-error" />
      ) : now.status === 'ready' && parts.length === 0 ? (
        <p className="text-3 text-small" data-testid="eval-fixture-gate-sync-same-names">
          {t(
            '动作的名字和版本都没有变，变的是门本身（比如门改了名字）；同步后以门现在的样子为准。',
            'No action name or version changed; the gate itself did (it was renamed, for instance). After syncing, the gate as it is now applies.',
          )}
        </p>
      ) : null}
    </Confirm>
  );
}

function RemoveFixtureGateConfirm({
  gate,
  suiteVersion,
  usedBy,
  onRemove,
}: {
  readonly gate: EvalFixtureGateWire;
  readonly suiteVersion: number;
  /** How many cases the suite holds answer through the gate: none may, for it to go. */
  readonly usedBy: number;
  readonly onRemove: (reason: string) => Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const trimmed = reason.trim();
  const reasonId = `eval-fixture-gate-remove-reason-${gate.gatekeeperId}`;
  const gateName = shownName(gate.gateName);
  return (
    <Confirm
      tier="medium"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setReason('');
      }}
      anchor={
        <span className="row-wrap">
          <Button
            variant="ghost"
            size="s"
            disabled={usedBy > 0}
            onClick={() => setOpen(true)}
            data-testid="eval-fixture-gate-remove-trigger"
          >
            {t('移除', 'Remove')}
          </Button>
          <StillNeeded
            items={
              usedBy > 0
                ? [
                    t(
                      `先编辑或退役用到它的 ${usedBy} 条用例`,
                      `edit or retire the ${usedBy} case(s) that use it`,
                    ),
                  ]
                : []
            }
            testId="eval-fixture-gate-remove-in-use"
          />
        </span>
      }
      title={t(`移除模拟系统 ${gateName}`, `Remove simulated system ${gateName}`)}
      description={t(
        '之后的评测不再有这个门的工具；之前的用例集版本仍保留它。原因记入变更记录。',
        'Later evaluation has none of this gate’s tools; earlier suite versions still hold it. The reason is kept in the history.',
      )}
      target={gateName}
      impact={[suiteVersionStep(suiteVersion, t)]}
      confirmLabel={t('移除', 'Remove')}
      danger
      confirmDisabled={trimmed === ''}
      onConfirm={() => onRemove(trimmed)}
      errorOverrides={{
        ...writeErrors(t),
        // A case took the gate up after this page was read.
        fixture_gate_in_use: t(
          '用例集里还有用例在用这个门，什么也没有改。先在「用例」一节编辑或退役它们，再移除这个门。',
          'Cases the suite holds still use this gate, and nothing changed. Edit or retire them under Cases first, then remove the gate.',
        ),
      }}
      testId="eval-fixture-gate-remove"
    >
      <Field
        id={reasonId}
        label={t('移除原因', 'Reason')}
        hint={t('必填，记入变更记录。', 'Required; kept in the history.')}
        required
      >
        <Textarea
          id={reasonId}
          aria-label={t('移除原因', 'Removal reason')}
          aria-required
          value={reason}
          maxLength={REASON_MAX}
          onChange={(event) => setReason(event.target.value)}
          aria-describedby={describedBy(reasonId, true, false)}
          data-testid="eval-fixture-gate-remove-reason"
        />
      </Field>
    </Confirm>
  );
}
