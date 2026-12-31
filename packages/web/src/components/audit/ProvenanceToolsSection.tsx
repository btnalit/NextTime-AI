import type {
  CausalChainResultWire,
  DecisionImpactResultWire,
  DecisionWire,
} from '@nexttime/shared';
import { type FormEvent, useMemo, useState } from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useFocusWhenLost } from '../../hooks/useFocusWhenLost.js';
import { AuditIdPicker } from '../../lib/audit-id-picker.js';
import {
  SINCE_PRESETS,
  objectSource,
  operationNameSource,
  provenanceNodeSource,
} from '../../lib/audit-pickers.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { decisionNotFoundText, noVisibleDecisionsText } from '../../lib/decision-visibility.js';
import { actionKindTagText, formatDateTime, formatRelative } from '../../lib/format.js';
import { auditHrefForNode } from '../../lib/graph-route.js';
import { isoToLocalInput, localInputToIso } from '../../lib/graph-view.js';
import { useT } from '../../lib/i18n.js';
import { decisionStatusLabel } from '../../lib/labels.js';
import { capabilityHolders } from '../../lib/role-holders.js';
import { hrefs } from '../../lib/router.js';
import { Button } from '../kit/button.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Field, describedBy } from '../kit/field.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { RefChip } from '../kit/ref-chip.js';
import { RouteLink } from '../kit/route-link.js';
import { Select } from '../kit/select.js';
import { StillNeeded } from '../kit/still-needed.js';

export interface ProvenanceToolsSectionProps {
  readonly http: CapabilityCaller;
}

interface CausalState {
  readonly busy: boolean;
  readonly error: unknown | null;
  readonly chain: CausalChainResultWire | null;
  readonly impact: DecisionImpactResultWire | null;
  /** The kind the start node was sent as — the select may have changed since. */
  readonly sentKind: 'fact' | 'decision' | null;
}

const CAUSAL_IDLE: CausalState = {
  busy: false,
  error: null,
  chain: null,
  impact: null,
  sentKind: null,
};

interface DecisionListState {
  readonly busy: boolean;
  readonly error: unknown | null;
  readonly items: readonly DecisionWire[] | null;
  readonly label: string | null;
}

const LIST_IDLE: DecisionListState = { busy: false, error: null, items: null, label: null };

/**
 * components/audit/ProvenanceToolsSection (S8 W4-A, ui-audit convergence-plan-2026-09-25 §2.1
 * "旅程④推理链" — `query_decisions`/`causal_chain`/`decision_impact`/`find_precedents` had a real
 * handler each (S3.2) but no console surface at all; the entry agent's own `find_*` equivalents
 * are Handle-channel and invisible here). Two tools, reusing `explain`'s own "click a chain link
 * to re-run it here" pattern (`auditHrefForNode` — the same href `ExplainResultView`'s own chain
 * links use) rather than inventing a second navigation model:
 *
 *   - **因果链与影响 Causal chain & impact**: one id, tagged Fact or Decision — `causal_chain`
 *     always; `decision_impact` additionally when the id is a Decision (a Fact has no impact of
 *     its own to analyze). Each chain link is a clickable `RefChip`-style link into `explain`
 *     for that node (`#/govern/audit?nodeId=`), so "trace this Fact's own upstream chain" is one
 *     click away from any link in the result.
 *   - **先例与查询 Precedents & query**: `objectId`/`actionKindTag`/`since` feed either
 *     `find_precedents` (recency-ordered prior Decisions on the same Object/ActionType) or
 *     `query_decisions` (plain chronological query) into one shared Decision list.
 */
export function ProvenanceToolsSection({ http }: ProvenanceToolsSectionProps) {
  return (
    <div className="stack" data-testid="provenance-tools-section">
      <CausalChainTool http={http} />
      <PrecedentsTool http={http} />
    </div>
  );
}

function CausalChainTool({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const canOpen = useCanOpen(http);
  const [kind, setKind] = useState<'fact' | 'decision'>('fact');
  const [nodeId, setNodeId] = useState('');
  const [state, setState] = useState<CausalState>(CAUSAL_IDLE);
  const errorRef = useFocusWhenLost<HTMLDivElement>(state.error);
  const resultRef = useFocusWhenLost<HTMLDivElement>(state.chain);
  // Recent nodes of the chosen kind: Decisions from `query_decisions`, Facts from the audit log.
  const source = useMemo(() => provenanceNodeSource(kind, t), [kind, t]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmed = nodeId.trim();
    if (!trimmed || state.busy) return;
    setState({ busy: true, error: null, chain: null, impact: null, sentKind: kind });
    try {
      const chain = await http.call<CausalChainResultWire>('causal_chain', {
        [kind === 'fact' ? 'factId' : 'decisionId']: trimmed,
      });
      const impact =
        kind === 'decision'
          ? await http.call<DecisionImpactResultWire>('decision_impact', { decisionId: trimmed })
          : null;
      setState({ busy: false, error: null, chain, impact, sentKind: kind });
    } catch (err) {
      setState({ busy: false, error: err, chain: null, impact: null, sentKind: kind });
    }
  }

  return (
    <div className="stack-s" data-testid="causal-chain-tool">
      <h3 className="section-title">{t('因果链与影响', 'Causal chain & impact')}</h3>
      <form
        className="inline-form"
        onSubmit={(event) => void handleSubmit(event)}
        data-testid="causal-chain-form"
      >
        <Select
          id="causal-chain-kind"
          label={t('起点是哪种记录', 'Kind of the first record')}
          value={kind}
          onChange={(event) => setKind(event.target.value as 'fact' | 'decision')}
        >
          <option value="fact">{t('事实', 'Fact')}</option>
          <option value="decision">{t('决定', 'Decision')}</option>
        </Select>
        <AuditIdPicker
          http={http}
          id="causal-chain-node-id"
          label={t('从哪一条开始', 'Start at')}
          value={nodeId}
          onChange={setNodeId}
          source={source}
          refusedNote={t(
            `事实的候选来自审计记录（只有${capabilityHolders('audit_query', t)}能读）；请粘贴 ID，或改选“决定”。`,
            `Fact suggestions come from the audit log (only ${capabilityHolders('audit_query', t)} can read it) — paste an id, or switch to Decision.`,
          )}
          disabled={state.busy}
          testId="causal-chain-node-id"
        />
        {/* ux-lint-allow-disabled: one field — nothing typed or picked yet. */}
        <Button type="submit" variant="secondary" disabled={!nodeId.trim() || state.busy}>
          {t('追溯', 'Trace')}
        </Button>
      </form>
      {state.error !== null ? (
        <div ref={errorRef} tabIndex={-1}>
          <ErrorBanner
            error={state.error}
            title={t('无法追溯因果链', 'Could not trace the causal chain')}
            // Legacy 421: a Decision the reader may not see answers exactly like a missing one; the
            // part about Decisions only when the start node is one (legacy 430).
            overrides={{
              not_found: decisionNotFoundText(
                t,
                state.sentKind === 'decision' ? 'decision' : 'other',
              ),
            }}
            testId="causal-chain-error"
          />
        </div>
      ) : null}
      {state.chain ? (
        <div className="stack-s" ref={resultRef} tabIndex={-1} data-testid="causal-chain-result">
          <p className="text-3 text-small">
            {t('根节点', 'Root')}: {state.chain.rootType} ·{' '}
            <RouteLink href={auditHrefForNode(state.chain.rootId)}>
              {t('在此解释', 'Explain here')}
            </RouteLink>
            {state.chain.truncated ? (
              <span className="text-3"> · {t('（链已截断）', '(chain truncated)')}</span>
            ) : null}
          </p>
          <ol className="stack-s" data-testid="causal-chain-links">
            {state.chain.chain.map((link, index) => {
              const linkNodeId = link.fact?.id ?? link.decision?.id ?? link.activity?.id;
              return (
                <li key={`${link.nodeType}-${linkNodeId || index}`} className="row-wrap text-small">
                  <span className="tag mono">{link.nodeType}</span>
                  {linkNodeId ? (
                    <RouteLink href={auditHrefForNode(linkNodeId)} className="mono">
                      {linkNodeId.slice(0, 8)}
                    </RouteLink>
                  ) : (
                    <span className="text-3">—</span>
                  )}
                </li>
              );
            })}
          </ol>
          {state.impact ? (
            <div className="stack-s" data-testid="decision-impact-result">
              <span className="section-title">{t('下游影响', 'Downstream impact')}</span>
              <div className="row-wrap">
                <span className="text-3 text-small">
                  {t('事实', 'Facts')} ({state.impact.facts.length})
                </span>
                {state.impact.facts.map((fact) => (
                  <RefChip key={fact.id} kind="object" id={fact.id} name="Fact" size="s" />
                ))}
              </div>
              <div className="row-wrap">
                <span className="text-3 text-small">
                  {t('动作请求', 'Action requests')} ({state.impact.actionRequests.length})
                </span>
                {state.impact.actionRequests.map((ar) => (
                  <RefChip
                    key={ar.id}
                    kind="actionRequest"
                    id={ar.id}
                    name={actionKindTagText(ar.actionKindTag)}
                    href={
                      canOpen(hrefs.approval(ar.id)) !== false ? hrefs.approval(ar.id) : undefined
                    }
                    size="s"
                  />
                ))}
              </div>
              <div className="row-wrap">
                <span className="text-3 text-small">
                  {t('任务', 'Tasks')} ({state.impact.taskIds.length})
                </span>
                {state.impact.taskIds.map((taskId) => (
                  <RefChip
                    key={taskId}
                    kind="task"
                    id={taskId}
                    name="Task"
                    href={hrefs.task(taskId)}
                    size="s"
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** A typed day, or day and time, as an ISO instant; `undefined` for nothing and for anything else. */
function sinceToIso(text: string): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?$/.exec(text.trim());
  return match ? localInputToIso(`${match[1]}T${match[2] ?? '00:00'}`) : undefined;
}

function PrecedentsTool({ http }: { readonly http: CapabilityCaller }) {
  const t = useT();
  const [objectId, setObjectId] = useState('');
  const [actionKindTag, setActionKindTag] = useState('');
  // `2026-12-01` or `2026-12-01 09:00` in the reader's zone; `query_decisions` gets an ISO instant.
  // A text box: a native date control shows `mm/dd/yyyy` in the browser's language, not the page's.
  const [since, setSince] = useState('');
  const [state, setState] = useState<DecisionListState>(LIST_IDLE);
  const errorRef = useFocusWhenLost<HTMLDivElement>(state.error);
  const resultRef = useFocusWhenLost<HTMLUListElement>(state.items);
  const objects = useMemo(() => objectSource(t), [t]);
  const operations = useMemo(() => operationNameSource(), []);
  const sinceIso = sinceToIso(since);
  const sinceInvalid = since.trim() !== '' && sinceIso === undefined;
  // `find_precedents` answers nothing without an Object or an action kind (kernel
  // `findPrecedents`), so the button waits for one of them.
  const canFindPrecedents = objectId.trim() !== '' || actionKindTag.trim() !== '';

  function applyPreset(ms: number): void {
    setSince(isoToLocalInput(new Date(Date.now() - ms).toISOString()).replace('T', ' '));
  }

  async function run(mode: 'precedents' | 'query'): Promise<void> {
    if (state.busy) return;
    setState({ busy: true, error: null, items: null, label: null });
    try {
      if (mode === 'precedents') {
        const result = await http.call<{ items: readonly DecisionWire[] }>('find_precedents', {
          ...(objectId.trim() ? { objectId: objectId.trim() } : {}),
          ...(actionKindTag.trim() ? { actionKindTag: actionKindTag.trim() } : {}),
        });
        setState({
          busy: false,
          error: null,
          items: result.items,
          label: t('先例', 'Precedents'),
        });
      } else {
        const result = await http.call<{ items: readonly DecisionWire[] }>('query_decisions', {
          ...(objectId.trim() ? { objectId: objectId.trim() } : {}),
          ...(sinceIso ? { since: sinceIso } : {}),
        });
        setState({
          busy: false,
          error: null,
          items: result.items,
          label: t('查询结果', 'Query results'),
        });
      }
    } catch (err) {
      setState({ busy: false, error: err, items: null, label: null });
    }
  }

  return (
    <div className="stack-s" data-testid="precedents-tool">
      <h3 className="section-title">{t('先例与查询', 'Precedents & query')}</h3>
      <form
        className="inline-form row-wrap"
        onSubmit={(event) => {
          event.preventDefault();
          if (canFindPrecedents) void run('precedents');
        }}
        data-testid="precedents-form"
      >
        <AuditIdPicker
          http={http}
          id="precedents-object-id"
          label={t('对象', 'Object')}
          value={objectId}
          onChange={setObjectId}
          source={objects}
          placeholder={t('粘贴对象 ID，或输入名称搜索', 'Paste an Object id or type a name')}
          disabled={state.busy}
          testId="precedents-object-id"
        />
        <AuditIdPicker
          http={http}
          id="precedents-action-kind"
          label={t('动作种类', 'Action kind')}
          value={actionKindTag}
          onChange={setActionKindTag}
          source={operations}
          placeholder={t('输入操作名搜索', 'Type an operation name')}
          disabled={state.busy}
          testId="precedents-action-kind"
        />
        <Field
          id="precedents-since"
          label={t('起始时间', 'Since')}
          hint={t('只用于「查询决定」。', 'Used by “Query decisions” only.')}
          error={
            sinceInvalid
              ? t(
                  '写成 2026-12-01 或 2026-12-01 09:00 的样子',
                  'Write it like 2026-12-01 or 2026-12-01 09:00',
                )
              : undefined
          }
        >
          <input
            id="precedents-since"
            type="text"
            className="input"
            placeholder="2026-12-01 09:00"
            value={since}
            onChange={(event) => setSince(event.target.value)}
            disabled={state.busy}
            aria-describedby={describedBy('precedents-since', true, sinceInvalid)}
            aria-invalid={sinceInvalid || undefined}
            data-testid="precedents-since"
          />
          <div className="row-wrap">
            {SINCE_PRESETS.map((preset) => (
              <Button
                key={preset.key}
                variant="ghost"
                size="s"
                onClick={() => applyPreset(preset.ms)}
                disabled={state.busy}
                data-testid={`precedents-since-${preset.key}`}
              >
                {t(preset.zh, preset.en)}
              </Button>
            ))}
            {since !== '' ? (
              <Button
                variant="ghost"
                size="s"
                onClick={() => setSince('')}
                disabled={state.busy}
                data-testid="precedents-since-clear"
              >
                {t('清除', 'Clear')}
              </Button>
            ) : null}
          </div>
        </Field>
        <Button type="submit" variant="secondary" disabled={state.busy || !canFindPrecedents}>
          {t('查找先例', 'Find precedents')}
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={state.busy}
          onClick={() => {
            if (!sinceInvalid) void run('query');
          }}
        >
          {t('查询决定', 'Query decisions')}
        </Button>
      </form>
      <StillNeeded
        reason={
          canFindPrecedents
            ? null
            : t(
                '查找先例要先选对象或动作种类',
                'To find precedents, choose an Object or an action kind first',
              )
        }
        hidden={state.busy}
        testId="precedents-missing"
      />
      {state.error !== null ? (
        <div ref={errorRef} tabIndex={-1}>
          <ErrorBanner
            error={state.error}
            title={t('查询失败', 'Query failed')}
            testId="precedents-error"
          />
        </div>
      ) : null}
      {state.items !== null ? (
        <ul className="stack-s" ref={resultRef} tabIndex={-1} data-testid="precedents-result">
          {state.items.length === 0 ? (
            // Legacy 421: an empty list may hide Decisions the reader may not see; it says so.
            <li className="text-3 text-small" data-testid="precedents-empty">
              {noVisibleDecisionsText(t)}
            </li>
          ) : (
            state.items.map((decision) => (
              <li key={decision.id} className="data-row" data-testid="precedent-row">
                <div className="data-row-main">
                  <div className="data-row-title row-wrap">
                    <RouteLink href={auditHrefForNode(decision.id)} className="mono">
                      {decision.id.slice(0, 8)}
                    </RouteLink>
                    <span className="tag" data-testid="precedent-status">
                      {decisionStatusLabel(decision.status, t)}
                    </span>
                  </div>
                  <div className="data-row-meta">
                    {decision.summary ? <span>{decision.summary}</span> : null}
                    <span className="meta-sep" title={formatDateTime(decision.createdAt)}>
                      {formatRelative(decision.createdAt, t)}
                    </span>
                  </div>
                </div>
              </li>
            ))
          )}
        </ul>
      ) : null}
      <RedactedNote
        value={state.items?.map((decision) => decision.summary ?? null) ?? null}
        testId="precedents-redacted"
      />
    </div>
  );
}
