import { useCapabilityList } from '../../hooks/useCapability.js';
import type { WorkerDefinitionForm } from '../../lib/catalog.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import type { DefinitionReferenceRefusal } from '../../lib/definition-reference.js';
import type { CapabilityNameRow, ModelRow, SkillRow } from '../../lib/governance.js';
import type { WorkerDefinitionSummary } from '../../lib/tasks.js';
import { useGatekeeperDirectory } from '../approvals/useDirectoryNames.js';
import type { ProposedDraft } from './DraftProposed.js';
import { WorkerDefinitionEditor } from './WorkerDefinitionEditor.js';

/** Loads the picker directories (`list_models`, `list_gatekeepers`, `list_skills`) only while the
 *  Worker editor is open — member-level reads, cached per session by `useCapabilityList`/
 *  `useGatekeeperDirectory`; the editor degrades to raw ids/names without them (same convention
 *  `ProcedureEditorHost` above already established). `list_skills` uses `autoLoadAll` (it is
 *  keyset-paginated, S8 W1-C) so the skills picker never silently hides a published Skill past the
 *  first page — same reasoning as `ProcedureEditorHost`'s own `list_worker_definitions` load.
 *  `capabilityNames` (S8 W3 K2, leftover 84) is a prop, not a hook call here — `WorkersTab` above
 *  already loads it (the "从模板创建" button needs it loaded *before* this host ever mounts), so
 *  this component reuses that same load rather than opening a second one. */
export function WorkerEditorHost({
  http,
  newVersionOf,
  unresolved,
  initialForm,
  onShowPendingDraft,
  capabilityNames,
  budgetCap,
  onProposed,
  onDone,
  onPublished,
  onFixReferences,
}: {
  readonly http: CapabilityCaller;
  readonly newVersionOf?: WorkerDefinitionSummary;
  /** Legacy 302: as `WorkerDefinitionEditor`'s. */
  readonly unresolved?: DefinitionReferenceRefusal;
  readonly initialForm?: WorkerDefinitionForm;
  /** Legacy 680: as `WorkerDefinitionEditor`'s. */
  readonly onShowPendingDraft?: (draft: { readonly id: string; readonly version: number }) => void;
  readonly capabilityNames?: readonly CapabilityNameRow[];
  /** Legacy 1141: as `WorkerDefinitionEditor`'s. */
  readonly budgetCap?: number | null;
  readonly onProposed: (draft: ProposedDraft) => void;
  readonly onDone: () => void;
  readonly onPublished?: () => void;
  /** Legacy 542: as `WorkerDefinitionEditor`'s. */
  readonly onFixReferences?: (draft: ProposedDraft, refusal: DefinitionReferenceRefusal) => void;
}) {
  const models = useCapabilityList<ModelRow>(http, 'list_models');
  // G7 (closing wave C6): the shared directory (`useDirectoryNames.tsx`) — was its own
  // `useCapabilityList<GatekeeperListRow>(http, 'list_gatekeepers')`.
  const gatekeepers = useGatekeeperDirectory(http);
  const skills = useCapabilityList<SkillRow>(http, 'list_skills', {}, { autoLoadAll: true });
  return (
    <WorkerDefinitionEditor
      http={http}
      newVersionOf={newVersionOf}
      unresolved={unresolved}
      initialForm={initialForm}
      onShowPendingDraft={onShowPendingDraft}
      models={models.state.status === 'ready' ? models.state.data.items : undefined}
      capabilityNames={capabilityNames}
      budgetCap={budgetCap}
      gatekeepers={gatekeepers.rows}
      skills={skills.state.status === 'ready' ? skills.state.data.items : undefined}
      onProposed={onProposed}
      onDone={onDone}
      onPublished={onPublished}
      onFixReferences={onFixReferences}
    />
  );
}
