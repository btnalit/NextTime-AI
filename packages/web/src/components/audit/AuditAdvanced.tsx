import { type FormEvent, useMemo, useState } from 'react';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { AuditIdPicker } from '../../lib/audit-id-picker.js';
import {
  type ProvenanceNodeKind,
  objectSource,
  provenanceNodeSource,
} from '../../lib/audit-pickers.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { useT } from '../../lib/i18n.js';
import { capabilityHolders } from '../../lib/role-holders.js';
import { Button } from '../kit/button.js';
import { Icon } from '../kit/icon.js';
import { Select } from '../kit/select.js';
import { ProvenanceToolsSection } from './ProvenanceToolsSection.js';

export interface AuditAdvancedProps {
  readonly http: CapabilityCaller;
  /** Opens 溯源 on a node. */
  readonly onExplain: (nodeId: string) => void;
  /** Opens an object's history. */
  readonly onHistory: (objectId: string) => void;
}

/**
 * components/audit/AuditAdvanced (console redesign batch 9d): 「高级」, closed until asked for: the
 * same tools for who holds an id and has no row to start from. Provenance and history open the
 * drawers a row opens; the reasoning chain and the precedents answer in place.
 */
export function AuditAdvanced({ http, onExplain, onHistory }: AuditAdvancedProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="audit-advanced"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      data-testid="audit-advanced"
    >
      <summary>
        <Icon name="chevron-right" size="s" className="audit-advanced-icon" />
        <span>{t('高级', 'Advanced')}</span>
        <span className="text-3 text-small">
          {t(
            '拿着编号查溯源和历史、追因果、找先例',
            'Provenance and history by id, causal chains, precedents',
          )}
        </span>
      </summary>
      {/* Nothing in here asks the kernel before it is opened. */}
      {open ? (
        <div className="audit-advanced-body">
          <ExplainForm http={http} onExplain={onExplain} />
          <HistoryForm http={http} onHistory={onHistory} />
          <ProvenanceToolsSection http={http} />
        </div>
      ) : null}
    </details>
  );
}

function ExplainForm({ http, onExplain }: Pick<AuditAdvancedProps, 'http' | 'onExplain'>) {
  const t = useT();
  const [nodeId, setNodeId] = useState('');
  // Which recent nodes the picker offers; `explain` itself takes any of the three.
  const [kind, setKind] = useState<ProvenanceNodeKind>('decision');
  const source = useMemo(() => provenanceNodeSource(kind, t), [kind, t]);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (nodeId.trim() !== '') onExplain(nodeId.trim());
  }

  return (
    <div className="stack-s">
      <h3 className="section-title">{t('溯源', 'Provenance')}</h3>
      <form className="inline-form" onSubmit={handleSubmit} data-testid="explain-form">
        <Select
          id="explain-node-kind"
          label={t('查哪种记录', 'Kind of record')}
          value={kind}
          onChange={(event) => setKind(event.target.value as ProvenanceNodeKind)}
          data-testid="explain-node-kind"
        >
          <option value="decision">{t('最近的决定', 'Recent decisions')}</option>
          <option value="fact">{t('审计中的事实', 'Facts in the audit log')}</option>
          <option value="activity">{t('审计中的活动', 'Activities in the audit log')}</option>
        </Select>
        <AuditIdPicker
          http={http}
          id="explain-node-id"
          label={t('哪一条', 'Which one')}
          hint={t(
            '从候选里选，或粘贴事实、决定、活动的编号。',
            'Pick one, or paste the id of a fact, a decision or an activity.',
          )}
          value={nodeId}
          onChange={setNodeId}
          source={source}
          refusedNote={t(
            `事实与活动的候选来自审计记录（只有${capabilityHolders('audit_query', t)}能读）；请粘贴编号，或改为从最近的决定中选择。`,
            `Fact and activity suggestions come from the audit log (only ${capabilityHolders('audit_query', t)} can read it) — paste an id, or suggest from recent decisions.`,
          )}
          testId="explain-node-id"
        />
        {/* ux-lint-allow-disabled: one field — nothing typed or picked yet. */}
        <Button type="submit" variant="secondary" disabled={!nodeId.trim()}>
          {t('看溯源', 'Show provenance')}
        </Button>
      </form>
    </div>
  );
}

function HistoryForm({ http, onHistory }: Pick<AuditAdvancedProps, 'http' | 'onHistory'>) {
  const t = useT();
  const canRebuild = useRoleCan(http)('reconstruct');
  const [objectId, setObjectId] = useState('');
  // Graph Objects to pick from (`search`, member + auditor): the most recently updated ones, or
  // the ones matching what the reader types.
  const source = useMemo(() => objectSource(t), [t]);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (objectId.trim() !== '') onHistory(objectId.trim());
  }

  return (
    <div className="stack-s">
      <h3 className="section-title">{t('对象的历史', 'Object history')}</h3>
      {canRebuild === false ? (
        <p className="text-3 text-small" data-testid="audit-advanced-role">
          {t(
            `重建历史只有${capabilityHolders('reconstruct', t)}能做。`,
            `Only ${capabilityHolders('reconstruct', t, 'or')} can rebuild a history.`,
          )}
        </p>
      ) : (
        <form className="inline-form" onSubmit={handleSubmit} data-testid="reconstruct-form">
          <AuditIdPicker
            http={http}
            id="reconstruct-entity-id"
            label={t('对象', 'Object')}
            hint={t(
              '从审计记录重建它的历史。输入名称可以搜索。',
              'Its history, rebuilt from the audit records. Type a name to search.',
            )}
            value={objectId}
            onChange={setObjectId}
            source={source}
            placeholder={t('粘贴编号，或输入名称搜索', 'Paste an id or type a name')}
            testId="reconstruct-entity-id"
          />
          {/* ux-lint-allow-disabled: one field — nothing typed or picked yet. */}
          <Button type="submit" variant="secondary" disabled={!objectId.trim()}>
            {t('重建历史', 'Rebuild history')}
          </Button>
        </form>
      )}
    </div>
  );
}
