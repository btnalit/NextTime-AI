import {
  type AvailableGateInstanceWire,
  WORKER_DEFINITION_KIND_VALUES,
  WORKER_DEFINITION_NAME_MAX_LENGTH,
  type WorkerDefinitionKind,
} from '@nexttime/shared';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { firstProblem, useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import { useFocusWhenLost } from '../../hooks/useFocusWhenLost.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { type EgressDenyNormalization, normalizeEgressDenyText } from '../../lib/catalog-input.js';
import { egressHostSuggestions } from '../../lib/catalog-pickers.js';
import {
  EMPTY_WORKER_DEFINITION_FORM,
  type FieldErrors,
  WORKER_TOKEN_BUDGET_PRESETS,
  type WorkerDefinitionForm,
  cappedTokenBudget,
  errorsUnder,
  joinList,
  splitList,
  validateWorkerDefinition,
  workerDefinitionContentFromForm,
  workerDefinitionFormFromWire,
  workerItemId,
} from '../../lib/catalog.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import {
  DEFINITION_REFERENCE_FIELDS,
  type DefinitionReferenceField,
  type DefinitionReferenceRefusal,
  definitionReferenceFieldLabel,
  definitionReferenceFieldText,
} from '../../lib/definition-reference.js';
import { describeError, isForbiddenError } from '../../lib/errors.js';
import type {
  CapabilityNameRow,
  GatekeeperListRow,
  ModelRow,
  SkillRow,
} from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { workerDefinitionKindLabel } from '../../lib/labels.js';
import { nameOverflow, nameTooLongText } from '../../lib/name-input.js';
import { hrefs } from '../../lib/router.js';
import { sameNameIds } from '../../lib/same-name.js';
import { type SchemaDraft, emptySchemaDraft } from '../../lib/schema-fields.js';
import type { WorkerDefinitionSummary } from '../../lib/tasks.js';
import { definitionName, unnamedDefinitionLabel } from '../../lib/tasks.js';
import {
  workerDefinitionGoneText,
  workerDraftChangedOf,
  workerDraftChangedText,
  workerDraftPendingOf,
  workerDraftPendingText,
} from '../../lib/worker-draft-pending.js';
import { Button as KitButton } from '../kit/button.js';
import { useGuardedClose } from '../kit/discard-guard.js';
import { ModelHealthNote, ModelOption, withModelHealthNote } from '../kit/model-health.js';
import { SameNameId } from '../kit/same-name-id.js';
import { Button } from '../ui/Button.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { Field, Input, Select, Textarea, describedBy } from '../ui/Field.js';
import { Notice } from '../ui/Notice.js';
import { Tabs } from '../ui/Tabs.js';
import { CapabilityPickerField, CheckboxListField, toggleListItem } from './DirectoryPickers.js';
import { DraftProposed, type ProposedDraft } from './DraftProposed.js';
import { JsonEditor } from './JsonEditor.js';
import { SchemaFieldsEditor } from './SchemaFieldsEditor.js';

export interface WorkerDefinitionEditorProps {
  readonly http: CapabilityCaller;
  /** "编辑（生成新草稿版本）": `propose_worker_definition{definitionId}` proposes the next version
   *  under this family — `kind` is immutable per family and locked here. A draft here is the
   *  caller's own (only its proposer sees it), and the save replaces it (legacy 680:
   *  `replacesDraft`, a family holds one pending draft of each proposer). */
  readonly newVersionOf?: WorkerDefinitionSummary;
  /** Legacy 302: opened from a publish the kernel refused for naming what is not there — each
   *  field it named starts marked with what to change (`definitionReferenceFieldText`), and a
   *  notice above the form says why. */
  readonly unresolved?: DefinitionReferenceRefusal;
  /** J7/CW1 "从模板创建（ops-runner）": prefills a brand-new draft (`lib/catalog.ts`'s
   *  `opsRunnerTemplateForm()`) instead of starting blank. Ignored when `newVersionOf` is given —
   *  editing an existing family always prefills from that row, never from a template. */
  readonly initialForm?: WorkerDefinitionForm;
  /** With `newVersionOf` (legacy 680): when the kernel refuses because the caller's own draft of
   *  the family is still pending (409 `draft_pending`), the error offers to show that draft — and,
   *  in any case, to replace it with this form. */
  readonly onShowPendingDraft?: (draft: { readonly id: string; readonly version: number }) => void;
  /** `list_models` rows for the model dropdown (optional — still loading, or unavailable). */
  readonly models?: readonly ModelRow[];
  /** `list_capability_names` rows for the capabilities picker (optional). */
  readonly capabilityNames?: readonly CapabilityNameRow[];
  /** `list_gatekeepers` rows for the gates picker (optional). */
  readonly gatekeepers?: readonly GatekeeperListRow[];
  /** Legacy 1141 (#1834 UX): the workspace's cap on a declared budget (`task.max_token_budget`),
   *  as `list_worker_definitions` gives it beside its rows (`declaredBudgetCapOf`) — so a builder,
   *  who may not read the quotas, sees it too. A number is the cap, `null` no cap; absent: not
   *  known, and nothing is said. */
  readonly budgetCap?: number | null;
  /** `list_skills` rows for the skills picker (optional) — filtered to `status === 'published'`
   *  here (a draft Skill is private to its own proposer, not a usable reference for anyone else's
   *  WorkerDefinition). */
  readonly skills?: readonly SkillRow[];
  readonly onProposed: (draft: ProposedDraft) => void;
  readonly onDone: () => void;
  /** After a publish from the success screen (`DraftProposed`'s `onPublished`). */
  readonly onPublished?: () => void;
  /** Legacy 542: the success screen's publish was refused for naming what is not there — the host
   *  opens the editor again on this draft, the named fields marked. Absent: no 「按这份草稿改一版」. */
  readonly onFixReferences?: (draft: ProposedDraft, refusal: DefinitionReferenceRefusal) => void;
}

type View = 'form' | 'json';

/** Legacy 302: a refused publish's fields as the form's field errors (same keys as the form). */
function unresolvedFieldErrors(unresolved: DefinitionReferenceRefusal, t: Translate): FieldErrors {
  const errors: Record<string, string> = {};
  for (const field of DEFINITION_REFERENCE_FIELDS) {
    const values = unresolved[field];
    if (values && values.length > 0) errors[field] = definitionReferenceFieldText(field, values, t);
  }
  return errors;
}

/**
 * S11 GO13: a Worker's contract — the input it expects and what it reports — in the field list
 * (or JSON) a step's output contract is written in. A declaration only: a step is held to an
 * output only by its own outputSchema (the plan editor can copy this one), and a step's input that
 * does not match is a hint on the confirmation card, never a refusal.
 */
function ContractFields({
  form,
  errors,
  busy,
  onChange,
}: {
  readonly form: WorkerDefinitionForm;
  readonly errors: FieldErrors;
  readonly busy: boolean;
  readonly onChange: (key: 'inputSchema' | 'outputSchema', value: SchemaDraft | null) => void;
}) {
  const t = useT();
  // Adding a contract hands focus to its 添加字段; dropping one, to the button that adds it back.
  const root = useRef<HTMLDivElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const focus = (testId: string) =>
    focusAfterRender(() => root.current?.querySelector<HTMLElement>(`[data-testid="${testId}"]`));
  const parts = [
    {
      key: 'inputSchema' as const,
      legend: t('输入约定', 'Input contract'),
      explanation: t(
        '这个 Worker 期望收到的输入。计划里没有输入绑定的步骤，输入对不上时确认卡片会提示；不会拒绝。',
        'The input this Worker expects. A plan step without input bindings whose input does not match is flagged on the confirmation card; it is never refused.',
      ),
      add: t('添加输入约定', 'Add an input contract'),
      remove: t('去掉输入约定', 'Drop the input contract'),
      placeholder: t('这个输入是做什么的（可空）', 'What this input is for (optional)'),
    },
    {
      key: 'outputSchema' as const,
      legend: t('输出约定', 'Output contract'),
      explanation: t(
        '这个 Worker 报告的结果。只有计划步骤自己设置了输出约定，它的输出才会被检查、后面的步骤才能绑定；计划编辑器里可以一键沿用这里的约定。',
        'What this Worker reports. A plan step’s output is checked, and later steps can bind to it, only when the step sets an output contract itself; the plan editor can copy this one in one click.',
      ),
      add: t('添加输出约定', 'Add an output contract'),
      remove: t('去掉输出约定', 'Drop the output contract'),
      placeholder: t('这个字段报告什么（可空）', 'What this field reports (optional)'),
    },
  ];
  return (
    <div ref={root} className="stack-m" data-testid="wd-contracts">
      {parts.map((part) => {
        const draft = form[part.key];
        return draft ? (
          <SchemaFieldsEditor
            key={part.key}
            id={`wd-${part.key}`}
            legend={part.legend}
            explanation={part.explanation}
            draft={draft}
            errors={errorsUnder(errors, part.key)}
            busy={busy}
            descriptionPlaceholder={part.placeholder}
            onChange={(next) => onChange(part.key, next)}
            onRemove={() => {
              focus(`wd-add-${part.key}`);
              onChange(part.key, null);
            }}
            removeLabel={part.remove}
            testId={`wd-${part.key}`}
          />
        ) : (
          <div key={part.key} className="stack-s">
            <span className="text-small">{part.legend}</span>
            <span className="text-small text-3">{part.explanation}</span>
            <div>
              <Button
                variant="secondary"
                size="s"
                icon="plus"
                disabled={busy}
                onClick={() => {
                  focus(`wd-${part.key}-add-field`);
                  onChange(part.key, emptySchemaDraft());
                }}
                data-testid={`wd-add-${part.key}`}
              >
                {part.add}
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * components/catalog/WorkerDefinitionEditor (S6-A A2 — docs/console-completion-plan.md §5.3;
 * S8 W2 U2, audit J7/R6/CW1): `kind` (entry / worker) plus the kind-specific `definition` record
 * (packages/shared/src/worker-definition.ts — systemPrompt, model, name, description,
 * capabilities, gates / skills for a worker, egressDeny) as a form with a JSON view. Capabilities /
 * gates / skills are pickers over `list_capability_names` / `list_gatekeepers` / `list_skills`
 * (never free text — J7); the underlying form fields stay the same newline-joined strings
 * `lib/catalog.ts` already validates/serializes (`splitList`/`joinList` convert at the picker
 * boundary only), so the JSON view and `propose_worker_definition{definition}` payload are
 * unchanged by this. `model` is a dropdown over `list_models` with an explicit "留空 = 使用工作区
 * 默认" option (the schema field is optional — `workerDefinitionContentFromForm` already omits it
 * when blank). A brand-new draft (`newVersionOf` absent) may only be `kind='worker'` — the
 * `WORKER_DEFINITION_KIND_VALUES` `entry` option is only offered when editing an existing family
 * (`newVersionOf.kind === 'entry'`), matching the audit's "owner 视角隐藏 kind=entry" (new entry
 * definitions are not a console-reachable action; an existing entry family's next version still
 * is, same as today). Submit validates with `workerDefinitionContentSchemaFor(kind)` and calls
 * `propose_worker_definition{definitionId?, kind, definition}`; the success state offers
 * `publish_worker_definition{definitionId, version}` with a "在「我的草稿」等你发布" reminder (R6 —
 * `CatalogPage.tsx`'s Workers tab now lists the caller's own drafts under "我的草稿", but this
 * editor's own success screen is still the fastest path to publish, so it keeps the focus-on-
 * "发布" nudge) and starts with keyboard focus on "发布".
 */
export function WorkerDefinitionEditor({
  http,
  newVersionOf,
  unresolved,
  initialForm,
  onShowPendingDraft,
  models,
  capabilityNames,
  gatekeepers,
  skills,
  budgetCap,
  onProposed,
  onDone,
  onPublished,
  onFixReferences,
}: WorkerDefinitionEditorProps) {
  // Legacy 497: in a drawer whose form was edited, 取消 asks before discarding it.
  const guardedClose = useGuardedClose();
  const t = useT();
  const gateSame = useMemo(
    () =>
      sameNameIds(
        gatekeepers,
        (g) => g.id,
        (g) => g.name,
      ),
    [gatekeepers],
  );
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const [form, setForm] = useState<WorkerDefinitionForm>(() =>
    newVersionOf
      ? workerDefinitionFormFromWire(
          newVersionOf.kind as WorkerDefinitionKind,
          newVersionOf.definition,
        )
      : (initialForm ?? EMPTY_WORKER_DEFINITION_FORM),
  );
  const [view, setView] = useState<View>('form');
  // Legacy 302: the fields a refused publish named start marked.
  const [errors, setErrors] = useState<FieldErrors>(() =>
    unresolved ? unresolvedFieldErrors(unresolved, t) : {},
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  // Legacy 500: the submit button is disabled while it runs, so a refusal left focus on <body>
  // and its banner, above the pinned action row, below the fold — focus goes to the banner.
  const submitErrorRef = useFocusWhenLost<HTMLDivElement>(error);
  const [proposed, setProposed] = useState<ProposedDraft | null>(null);
  /** Legacy 967 stage 4: 「自定义…」 was picked for the token budget — the number field stays open
   *  even while what is typed matches a preset. A budget that matches none opens it anyway. */
  const [budgetCustom, setBudgetCustom] = useState(false);
  /** The last egress-deny normalization's rewrites, shown under the field until the next edit. */
  const [egressChanges, setEgressChanges] = useState<EgressDenyNormalization['changes']>([]);
  const content = useMemo(() => workerDefinitionContentFromForm(form), [form]);
  // console-ux-3: the hosts of the systems this workspace has enabled are offered as one-click
  // egress-deny entries (`list_available_gate_instances` rows with a `gatekeeperId`, member-visible)
  // — a Worker that must reach them only through its gates can be fenced off from them directly.
  const gateInstances = useCapabilityList<AvailableGateInstanceWire>(
    http,
    'list_available_gate_instances',
    {},
    { autoLoadAll: true },
  );

  /** console-ux-2: the proxy matches a deny entry against the request's bare hostname
   *  (`matchesSuffix`, `@nexttime/shared` net-address.ts), so a pasted URL, a port or a leading
   *  "*." / "." never matched anything. Reduce every entry to its host, on blur and on submit. */
  function normalizeEgressDeny(current: WorkerDefinitionForm): WorkerDefinitionForm {
    const normalized = normalizeEgressDenyText(current.egressDeny);
    setEgressChanges(normalized.changes);
    return normalized.text === current.egressDeny
      ? current
      : { ...current, egressDeny: normalized.text };
  }

  /** #1476 follow-up: how far the name is past its cap. A new version may keep the name its
   *  definition already has, which the kernel does not check again; a new definition may not. */
  function nameOverFor(asNewDefinition: boolean): number {
    const kept =
      newVersionOf && !asNewDefinition
        ? definitionName([newVersionOf], newVersionOf.id, newVersionOf.version)
        : undefined;
    return form.name.trim() === kept
      ? 0
      : nameOverflow(form.name, WORKER_DEFINITION_NAME_MAX_LENGTH);
  }
  const nameOver = nameOverFor(false);
  const focusName = useFocusAfterRender();
  const focusAfterRender = useFocusAfterRender();
  const formRef = useRef<HTMLFormElement>(null);
  const unresolvedRef = useRef<HTMLDivElement>(null);
  const unresolvedFields: readonly DefinitionReferenceField[] = unresolved
    ? DEFINITION_REFERENCE_FIELDS.filter((field) => (unresolved[field]?.length ?? 0) > 0)
    : [];
  // Legacy 542 UX P3: opened on a refused publish, the reader starts at why — not at the page top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the editor opens.
  useEffect(() => {
    if (unresolved) unresolvedRef.current?.focus();
  }, []);
  /** The named field's control (or its error, made focusable) — focused, so it scrolls into view. */
  function goToUnresolvedField(field: DefinitionReferenceField): void {
    const find = () => {
      const container =
        field === 'model'
          ? document.getElementById('wd-model')?.closest<HTMLElement>('.field')
          : formRef.current?.querySelector<HTMLElement>(`[data-testid="wd-${field}"]`);
      return firstProblem(container) ?? container?.querySelector<HTMLElement>('input, select');
    };
    if (view === 'form') {
      find()?.focus();
      return;
    }
    // The JSON view has no fields: back to the form first, then to the field once it shows.
    setView('form');
    focusAfterRender(find);
  }

  function update<K extends keyof WorkerDefinitionForm>(key: K, value: WorkerDefinitionForm[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (errors[key]) setErrors((prev) => ({ ...prev, [key]: '' }));
  }

  /** S11 GO13: a contract's draft changed (or was added / removed) — its errors go with it. */
  function updateContract(key: 'inputSchema' | 'outputSchema', value: SchemaDraft | null): void {
    setForm((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) =>
      Object.fromEntries(
        Object.entries(prev).filter(([path]) => path !== key && !path.startsWith(`${key}.`)),
      ),
    );
  }

  function applyJson(value: Record<string, unknown>): void {
    setForm(workerDefinitionFormFromWire(form.kind, value));
    setBudgetCustom(false);
    setErrors({});
    setView('form');
  }

  // Legacy 680: editing the caller's own draft replaces it (one pending draft per proposer).
  const replacing = newVersionOf?.status === 'draft' ? newVersionOf.version : undefined;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await submit(replacing);
  }

  /** `replacesDraft`: the caller's own pending draft this version replaces — the one being edited,
   *  or the one a `draft_pending` refusal named, on 「用这次的内容替换」. `asNewDefinition`
   *  (legacy 747): propose what was written as a new definition, naming no family. */
  async function submit(replacesDraft: number | undefined, asNewDefinition = false): Promise<void> {
    if (busy) return;
    const normalizedForm = normalizeEgressDeny(form);
    if (normalizedForm !== form) setForm(normalizedForm);
    const validated = validateWorkerDefinition(normalizedForm, t);
    const nameTooLong = nameOverFor(asNewDefinition) > 0;
    if (!validated.ok || nameTooLong) {
      setErrors(validated.ok ? {} : validated.errors);
      setView('form');
      if (nameTooLong) focusName(() => document.getElementById('wd-name'));
      return;
    }
    setErrors({});
    setBusy(true);
    setError(null);
    try {
      const result = await http.call<ProposedDraft>('propose_worker_definition', {
        ...(newVersionOf && !asNewDefinition ? { definitionId: newVersionOf.id } : {}),
        ...(newVersionOf && !asNewDefinition && replacesDraft !== undefined
          ? { replacesDraft }
          : {}),
        kind: normalizedForm.kind,
        definition: validated.value,
      });
      setProposed({ ...result, name: normalizedForm.name.trim() || undefined });
      onProposed(result);
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('propose_worker_definition');
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const pendingDraft = workerDraftPendingOf(error);
  // Legacy 744: the draft being edited went (published, discarded or expired) — what was written
  // can still be proposed, as the family's next version with nothing to replace.
  const changedDraft = newVersionOf ? workerDraftChangedOf(error) : null;
  // Legacy 747: saving the draft being edited found no version of its definition at all — the
  // draft was discarded or expired and nothing of it was ever published. What was written can
  // start a new definition (a `worker` one: an entry definition is never started here, J7).
  const definitionGone =
    replacing !== undefined && error !== null && describeError(error).code === 'not_found';

  if (proposed) {
    return (
      <DraftProposed
        kindLabel={t('Worker 定义', 'Worker definition')}
        draft={proposed}
        detailHref={hrefs.catalog('workers', workerItemId(proposed))}
        onPublish={
          can('publish_worker_definition') === false
            ? undefined
            : (review) =>
                http.call<{ status: string }>('publish_worker_definition', {
                  definitionId: proposed.id,
                  version: proposed.version,
                  ...review,
                })
        }
        onDone={onDone}
        onPublished={onPublished}
        onFixReferences={
          onFixReferences ? (refusal) => onFixReferences(proposed, refusal) : undefined
        }
        unpublishedConsequence={t(
          '不发布的话，这份草稿只会留在 Worker 目录的「我的草稿」里，工作区其他成员都看不到、也无法委派给它，且 30 天未更新会被自动清理（也可以随时手动丢弃）——确认无误就现在点击「发布」。',
          'Left unpublished, this draft only sits under “My drafts” on the Workers tab — no one ' +
            'else in the workspace can see or delegate to it, and it is automatically cleaned up ' +
            'after 30 days with no update (or discarded manually at any time). Publish now if it ' +
            'is ready.',
        )}
      />
    );
  }

  const isWorker = form.kind === 'worker';
  const fieldError = (name: string) => errors[name] || null;
  // J7 "owner 视角隐藏 kind=entry": a brand-new draft may only start a `worker` family — an
  // `entry` WorkerDefinition is never created from scratch here, only carried forward as the next
  // version of an existing entry family (`newVersionOf.kind === 'entry'`, the select stays locked
  // below same as before).
  const kindOptions = newVersionOf
    ? WORKER_DEFINITION_KIND_VALUES
    : WORKER_DEFINITION_KIND_VALUES.filter((kind) => kind !== 'entry');
  const modelOptions = models ?? [];
  const modelValueKnown = form.model === '' || modelOptions.some((m) => m.id === form.model);
  const publishedSkills = (skills ?? []).filter((skill) => skill.status === 'published');
  const egressSuggestions =
    gateInstances.state.status === 'ready'
      ? egressHostSuggestions(gateInstances.state.data.items, splitList(form.egressDeny))
      : [];
  const gateInstancesRefused =
    gateInstances.state.status === 'error' && isForbiddenError(gateInstances.state.error);
  const enabledInstanceCount =
    gateInstances.state.status === 'ready'
      ? gateInstances.state.data.items.filter((row) => row.gatekeeperId !== null).length
      : 0;

  function addEgressHost(host: string): void {
    update('egressDeny', joinList([...splitList(form.egressDeny), host]));
    setEgressChanges([]);
  }

  const newVersionName = newVersionOf
    ? (definitionName([newVersionOf], newVersionOf.id, newVersionOf.version) ??
      unnamedDefinitionLabel(newVersionOf.kind, t))
    : null;

  return (
    <form
      ref={formRef}
      className="stack"
      onSubmit={(event) => void handleSubmit(event)}
      data-testid="worker-definition-editor"
    >
      {newVersionOf && replacing !== undefined ? (
        <Notice testId="worker-edit-draft-notice">
          {t(
            <>
              修改 <strong>{newVersionName}</strong> 的草稿 v{replacing}
              ：保存后生成一份新的草稿版本替换它（v{replacing}{' '}
              随之丢弃），类型不可更改；发布前只有你可见。
            </>,
            <>
              Editing draft v{replacing} of <strong>{newVersionName}</strong>: saving makes a new
              draft version that replaces it (v{replacing} is discarded), the kind cannot change;
              private to you until published.
            </>,
          )}
        </Notice>
      ) : newVersionOf ? (
        <Notice testId="worker-new-version-notice">
          {t(
            <>
              为 <strong>{newVersionName}</strong> 提议下一个版本（当前 v{newVersionOf.version}
              ）：沿用同一个定义，类型不可更改；发布前只有你可见。
            </>,
            <>
              Proposing the next version of <strong>{newVersionName}</strong> (current v
              {newVersionOf.version}): same definition, the kind cannot change; private to you until
              published.
            </>,
          )}
        </Notice>
      ) : (
        <Notice testId="worker-private-notice">
          {initialForm
            ? t(
                '已用 ops-runner 模板预填——检查/按需调整后再保存草稿，然后发布。草稿只有你（提议者）可见，发布后所有成员可见。',
                'Prefilled from the ops-runner template — review or adjust before saving the draft, then publish. The draft is private to you until published.',
              )
            : t(
                '新建一个 WorkerDefinition 族（v1）。草稿只有你（提议者）可见，发布后所有成员可见。',
                'Starts a new WorkerDefinition family (v1). The draft is private to you until published.',
              )}
        </Notice>
      )}
      {unresolved ? (
        // Legacy 542 UX P3: opened on a refused publish, focus starts here (not at the top of the
        // page), and each field it names is a button to that field — the gates may sit below a
        // long list.
        <div ref={unresolvedRef} tabIndex={-1}>
          <Notice tone="warn" testId="worker-unresolved-notice">
            <span className="stack-s">
              <span>
                {t(
                  `v${newVersionOf?.version ?? ''} 引用了不存在的东西，没能发布。改好下面标出的字段后保存，新草稿替换 v${newVersionOf?.version ?? ''}，再发布。`,
                  `v${newVersionOf?.version ?? ''} names what is not there and was not published. Fix the fields marked below and save (the new draft replaces v${newVersionOf?.version ?? ''}), then publish it.`,
                )}
              </span>
              <span className="row-wrap">
                {t('要改的字段：', 'Fields to change:')}
                {unresolvedFields.map((field) => (
                  <KitButton
                    key={field}
                    variant="secondary"
                    size="s"
                    onClick={() => goToUnresolvedField(field)}
                    data-testid={`worker-unresolved-go-${field}`}
                  >
                    {definitionReferenceFieldLabel(field, t)}
                  </KitButton>
                ))}
              </span>
            </span>
          </Notice>
        </div>
      ) : null}

      <Tabs<View>
        ariaLabel={t('Worker 定义视图', 'Worker definition view')}
        value={view}
        onChange={setView}
        options={[
          { value: 'form', label: t('表单', 'Form'), testId: 'worker-view-form' },
          { value: 'json', label: 'JSON', testId: 'worker-view-json' },
        ]}
      />

      {view === 'json' ? (
        <JsonEditor
          label={t('Worker 定义（JSON）', 'Worker definition (JSON)')}
          value={content}
          onApply={applyJson}
          disabled={busy}
          testId="worker-json"
        />
      ) : (
        <>
          <div className="row-wrap">
            <Field
              id="wd-kind"
              label={t('类型', 'Kind')}
              hint={t(
                '入口定义 = 用户的智能体（能力有上限）；Worker 定义 = 被委派执行任务的 Worker。新建只能是 Worker 定义，入口定义只能由已有的入口定义续写下一版本。',
                "Entry definition = the user's agent (capability ceiling); Worker definition = a Worker tasks are delegated to. A new draft can only be a Worker definition — an entry definition only continues as the next version of an existing one.",
              )}
            >
              <Select
                id="wd-kind"
                value={form.kind}
                onChange={(event) => update('kind', event.target.value as WorkerDefinitionKind)}
                disabled={busy || newVersionOf !== undefined || kindOptions.length <= 1}
                data-testid="wd-kind"
              >
                {kindOptions.map((kind) => (
                  <option key={kind} value={kind}>
                    {workerDefinitionKindLabel(kind, t)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              id="wd-name"
              label={t('名称', 'Name')}
              error={
                fieldError('name') ??
                nameTooLongText(nameOver, WORKER_DEFINITION_NAME_MAX_LENGTH, t)
              }
            >
              <Input
                id="wd-name"
                value={form.name}
                onChange={(event) => update('name', event.target.value)}
                disabled={busy}
                invalid={!!errors.name || nameOver > 0}
              />
            </Field>
            <Field
              id="wd-model"
              label={t('模型', 'Model')}
              hint={t(
                '可选模型来自工作区的模型清单。',
                "Options come from the workspace's model list.",
              )}
              error={fieldError('model')}
            >
              <Select
                id="wd-model"
                value={form.model}
                onChange={(event) => update('model', event.target.value)}
                disabled={busy}
                invalid={!!errors.model}
                aria-describedby={withModelHealthNote(
                  describedBy('wd-model', true, !!fieldError('model')),
                  'wd-model-health',
                  modelOptions,
                  form.model,
                )}
              >
                <option value="">
                  {t('留空 = 使用工作区默认', 'Blank = use the workspace default')}
                </option>
                {!modelValueKnown ? <option value={form.model}>{form.model}</option> : null}
                {modelOptions.map((model) => (
                  <ModelOption key={model.id} model={model} selected={model.id === form.model} />
                ))}
              </Select>
              <ModelHealthNote
                models={modelOptions}
                selectedId={form.model}
                canFix={false}
                testId="wd-model-health"
                id="wd-model-health"
              />
            </Field>
          </div>
          <Field
            id="wd-description"
            label={t('描述', 'Description')}
            error={fieldError('description')}
          >
            <Input
              id="wd-description"
              value={form.description}
              onChange={(event) => update('description', event.target.value)}
              disabled={busy}
              invalid={!!errors.description}
            />
          </Field>
          <Field
            id="wd-system-prompt"
            label={t('系统提示词', 'System prompt')}
            required
            error={fieldError('systemPrompt')}
          >
            <Textarea
              id="wd-system-prompt"
              value={form.systemPrompt}
              onChange={(event) => update('systemPrompt', event.target.value)}
              rows={8}
              disabled={busy}
              invalid={!!errors.systemPrompt}
              aria-describedby={describedBy('wd-system-prompt', false, !!errors.systemPrompt)}
            />
          </Field>
          <div className="row-wrap">
            <CapabilityPickerField
              required={!isWorker}
              hint={
                isWorker
                  ? t(
                      '未勾选 = 平台默认：Worker 上限去掉执行类能力和「查找 Worker 定义」「委派 Worker 任务」，它不会委派其他 Worker。勾了任何一项，就只用勾上的这些；要它委派，就把它要用的能力连同这两项一起勾上（从模板创建会预填其余能力）；没勾「断言事实」，它报告的事实就不写进图谱。执行类动作仍需审批（按策略自动批准或人工审批）。',
                      'None checked = the platform default: the worker ceiling minus ' +
                        'execute-class capabilities and “Find Worker definitions” / “Invoke ' +
                        'Worker”, so it delegates to no other Worker. Once any box is checked, ' +
                        'only the checked ones are used; to let it delegate, check those two ' +
                        'together with every capability it needs (creating from the template ' +
                        'prefills the rest); without “Assert fact” checked, the facts it ' +
                        'reports are not written. Execute-class actions still require approval either ' +
                        'way (auto-approved by policy, or by a person).',
                    )
                  : t(
                      '不能超出平台给智能体定的上限（由内核检查）。',
                      'Must stay within what the platform lets an agent do (checked by the kernel).',
                    )
              }
              error={fieldError('capabilities')}
              rows={capabilityNames ?? []}
              selected={splitList(form.capabilities)}
              onChange={(next) => update('capabilities', joinList(next))}
              disabled={busy}
              emptyHint={t(
                '暂无可选能力（能力目录尚未加载或为空）。',
                'No capabilities available yet (the capability directory has not loaded, or is empty).',
              )}
            />
            <Field
              id="wd-egress-deny"
              label={t('出网拒绝', 'Egress deny list')}
              hint={
                <>
                  {t(
                    '每行一个主机名，例如 internal.example——同时拒绝它的所有子域名；命中的出网请求会被拒绝，叠加在平台的固定拒绝清单之上；可留空（不额外收紧）。粘贴的网址会自动只保留主机名（去掉 https://、路径和端口）。',
                    'One hostname per line, e.g. internal.example — every subdomain is denied too; a matching egress request is denied on top of the platform’s own fixed deny list; optional (blank tightens nothing further). A pasted URL is reduced to its hostname (scheme, path and port removed).',
                  )}
                  {egressChanges.length > 0 ? (
                    <span className="block" data-testid="wd-egress-deny-normalized">
                      {t('已转换：', 'Converted: ')}
                      {egressChanges
                        .map((change) =>
                          change.to === ''
                            ? t(
                                `${change.from}（无主机名，已去掉）`,
                                `${change.from} (no hostname, removed)`,
                              )
                            : `${change.from} → ${change.to}`,
                        )
                        .join(t('；', '; '))}
                    </span>
                  ) : null}
                </>
              }
              error={fieldError('egressDeny')}
            >
              <Textarea
                id="wd-egress-deny"
                value={form.egressDeny}
                onChange={(event) => {
                  update('egressDeny', event.target.value);
                  setEgressChanges([]);
                }}
                onBlur={() => setForm((prev) => normalizeEgressDeny(prev))}
                rows={4}
                mono
                disabled={busy}
                invalid={!!errors.egressDeny}
                placeholder="internal.example"
              />
              {egressSuggestions.length > 0 ? (
                <div className="row-wrap" data-testid="wd-egress-suggestions">
                  <span className="text-3 text-small">
                    {t('工作区系统的主机：', 'Hosts of this workspace’s systems:')}
                  </span>
                  {egressSuggestions.map((suggestion) => (
                    <Button
                      key={suggestion.host}
                      variant="ghost"
                      size="s"
                      onClick={() => addEgressHost(suggestion.host)}
                      disabled={busy}
                      title={suggestion.systems.join(', ')}
                      data-testid="wd-egress-suggestion"
                    >
                      + {suggestion.host}
                    </Button>
                  ))}
                </div>
              ) : gateInstances.state.status === 'loading' ? (
                <span className="text-3 text-small" data-testid="wd-egress-suggestions-loading">
                  {t('正在读取工作区系统的主机…', 'Reading the hosts of this workspace’s systems…')}
                </span>
              ) : gateInstancesRefused ? (
                <span className="text-3 text-small" data-testid="wd-egress-suggestions-refused">
                  {t(
                    '无权读取工作区的系统列表，请手动输入主机名。',
                    'Not allowed to read this workspace’s systems — type the hostnames instead.',
                  )}
                </span>
              ) : gateInstances.state.status === 'ready' ? (
                <span className="text-3 text-small" data-testid="wd-egress-suggestions-empty">
                  {enabledInstanceCount === 0
                    ? t(
                        '工作区还没有启用平台门实例，没有可推荐的主机。',
                        'No platform gate instance is enabled in this workspace — no host to suggest.',
                      )
                    : t(
                        '工作区系统的主机都已在列表中。',
                        'Every host of this workspace’s systems is already listed.',
                      )}
                </span>
              ) : null}
              {gateInstances.state.status === 'error' && !gateInstancesRefused ? (
                <ErrorBanner
                  error={gateInstances.state.error}
                  title={t('无法读取工作区的系统列表', 'Could not read this workspace’s systems')}
                  onRetry={() => void gateInstances.reload()}
                  testId="wd-egress-suggestions-error"
                />
              ) : null}
            </Field>
          </div>
          {isWorker ? (
            <TokenBudgetField
              value={form.tokenBudget}
              custom={budgetCustom}
              error={fieldError('tokenBudget')}
              cap={budgetCap}
              busy={busy}
              onChange={(value, custom) => {
                update('tokenBudget', value);
                setBudgetCustom(custom);
              }}
            />
          ) : null}
          {isWorker ? (
            <div className="row-wrap">
              <CheckboxListField
                legend={t('可作用的门', 'Gates')}
                hint={t(
                  '工作区已注册的系统；未勾选 = 不授予任何门。',
                  "The workspace's registered systems; none checked = no gates granted.",
                )}
                error={fieldError('gates')}
                options={(gatekeepers ?? []).map((g) => ({
                  id: g.id,
                  label: (
                    <>
                      {g.name}
                      <SameNameId id={g.id} same={gateSame} />
                    </>
                  ),
                }))}
                selected={splitList(form.gates)}
                onToggle={(id) =>
                  update('gates', joinList(toggleListItem(splitList(form.gates), id)))
                }
                disabled={busy}
                testId="wd-gates"
                emptyHint={t(
                  '工作区还没有注册系统。',
                  'No systems registered in this workspace yet.',
                )}
              />
              {/* Audit P1-7: an empty gate list is legal but almost never meant — say what it
               *  means before the draft is proposed, not after the Worker fails to reach anything. */}
              {(gatekeepers ?? []).length > 0 && splitList(form.gates).length === 0 ? (
                <Notice tone="warn" testId="wd-gates-none-warning">
                  {t(
                    '没有勾选门：这个 Worker 碰不到任何系统，委派给它的任务只能做不需要系统的事。',
                    'No gate ticked: this Worker reaches no system, so delegated tasks can only do work that needs none.',
                  )}
                </Notice>
              ) : null}
              <CheckboxListField
                legend={t('使用的 Skill', 'Skills')}
                hint={t(
                  '已发布的 Skill；未勾选 = 不装载任何 Skill。',
                  'Published Skills; none checked = no Skill mounted.',
                )}
                error={fieldError('skills')}
                options={publishedSkills.map((skill) => ({ id: skill.name, label: skill.name }))}
                selected={splitList(form.skills)}
                onToggle={(name) =>
                  update('skills', joinList(toggleListItem(splitList(form.skills), name)))
                }
                disabled={busy}
                testId="wd-skills"
                emptyHint={t('还没有已发布的 Skill。', 'No published Skills yet.')}
              />
            </div>
          ) : null}
          {isWorker ? (
            <ContractFields form={form} errors={errors} busy={busy} onChange={updateContract} />
          ) : null}
        </>
      )}

      {error !== null ? (
        <div ref={submitErrorRef} tabIndex={-1}>
          <ErrorBanner
            error={error}
            title={
              replacing !== undefined
                ? t('无法保存草稿', 'Could not save the draft')
                : t('无法创建草稿', 'Could not propose the draft')
            }
            overrides={{
              draft_pending: workerDraftPendingText(error, t),
              draft_changed: workerDraftChangedText(error, t),
              ...(definitionGone ? { not_found: workerDefinitionGoneText(form.kind, t) } : {}),
            }}
            action={
              newVersionOf && pendingDraft ? (
                <span className="row-wrap">
                  {onShowPendingDraft ? (
                    <Button
                      variant="secondary"
                      size="s"
                      onClick={() => onShowPendingDraft(pendingDraft)}
                      disabled={busy}
                      data-testid="worker-show-pending-draft"
                    >
                      {t('查看那份草稿', 'Show that draft')}
                    </Button>
                  ) : null}
                  <Button
                    variant="secondary"
                    size="s"
                    loading={busy}
                    onClick={() => void submit(pendingDraft.version)}
                    data-testid="worker-replace-pending-draft"
                  >
                    {t(
                      `用这次的内容替换草稿 v${pendingDraft.version}`,
                      `Replace draft v${pendingDraft.version} with this`,
                    )}
                  </Button>
                </span>
              ) : changedDraft ? (
                <Button
                  variant="secondary"
                  size="s"
                  loading={busy}
                  onClick={() => void submit(undefined)}
                  data-testid="worker-propose-after-changed"
                >
                  {t('用这次的内容新建草稿', 'Save this as a new draft')}
                </Button>
              ) : definitionGone && form.kind === 'worker' ? (
                <Button
                  variant="secondary"
                  size="s"
                  loading={busy}
                  onClick={() => void submit(undefined, true)}
                  data-testid="worker-propose-as-new-definition"
                >
                  {t('用这次的内容新建一个定义', 'Start a new definition with this')}
                </Button>
              ) : undefined
            }
            testId="worker-editor-error"
          />
        </div>
      ) : null}

      <div className="row overlay-actions">
        {/* UX acceptance of #1220 (P3): after `draft_changed` a save would replace the same gone
         *  draft and be refused again — the banner's 「用这次的内容新建草稿」 is the way on. The
         *  same after legacy 747's not-found, whose way on is 「用这次的内容新建一个定义」. */}
        {/* ux-lint-allow-disabled: the refusal banner above says why and offers the way on. */}
        <Button
          type="submit"
          variant="primary"
          loading={busy}
          disabled={changedDraft !== null || definitionGone}
          data-testid="worker-submit"
        >
          {t('保存草稿', 'Save draft')}
        </Button>
        <Button variant="ghost" onClick={() => guardedClose(onDone)} disabled={busy}>
          {t('取消', 'Cancel')}
        </Button>
      </div>
    </form>
  );
}

/** Legacy 967 stage 4 (design `docs/tool-result-and-budget-design-2026-11-27.md` §4.5): the token
 *  budget a Worker definition's Tasks start with — three presets and a number of one's own, never
 *  a bare number field. 「不声明」 leaves the workspace's per-Task budget in force. */
function TokenBudgetField({
  value,
  custom,
  error,
  cap,
  busy,
  onChange,
}: {
  readonly value: string;
  readonly custom: boolean;
  readonly error: string | null;
  /** The workspace's cap on a declared budget (the editor's `budgetCap`), legacy 1123. */
  readonly cap: number | null | undefined;
  readonly busy: boolean;
  /** The budget's text, and whether the number field is open. */
  readonly onChange: (value: string, custom: boolean) => void;
}) {
  const t = useT();
  const presets = WORKER_TOKEN_BUDGET_PRESETS.map(String);
  const choice = custom || (value !== '' && !presets.includes(value)) ? 'custom' : value;
  // Legacy 1123 (#1809 UX): a budget above the workspace's cap, preset or custom, is held to it.
  const capped = error === null ? cappedTokenBudget(value, cap) : null;
  return (
    <Field
      id="wd-token-budget"
      label={t('Token 预算', 'Token budget')}
      hint={t(
        '委派给这个 Worker 的任务按这里的预算开跑，取代工作区的每 Task 预算；不超过工作区的声明预算上限，在目标里也不超过目标剩下的。',
        'Tasks delegated to this Worker start with this budget instead of the workspace’s per-Task budget — never above the workspace’s cap on declared budgets, nor, inside a goal, what is left of the goal’s.',
      )}
      error={error}
    >
      <div className="row-wrap">
        <Select
          id="wd-token-budget"
          value={choice}
          onChange={(event) => {
            const next = event.target.value;
            if (next === 'custom') onChange(value, true);
            else onChange(next, false);
          }}
          disabled={busy}
          invalid={!!error && choice !== 'custom'}
          data-testid="wd-token-budget"
        >
          <option value="">
            {t(
              '不声明（按工作区的每 Task 预算）',
              'Not declared (the workspace’s per-Task budget)',
            )}
          </option>
          {WORKER_TOKEN_BUDGET_PRESETS.map((budget) => (
            <option key={budget} value={String(budget)}>
              {`${budget.toLocaleString('en-US')} tokens`}
            </option>
          ))}
          <option value="custom">{t('自定义…', 'Custom…')}</option>
        </Select>
        {choice === 'custom' ? (
          <Input
            id="wd-token-budget-custom"
            value={value}
            onChange={(event) => onChange(event.target.value, true)}
            inputMode="numeric"
            placeholder={t('例如 1,000,000', 'e.g. 1,000,000')}
            aria-label={t('自定义 Token 预算', 'Custom token budget')}
            aria-describedby={describedBy('wd-token-budget', true, !!error)}
            disabled={busy}
            invalid={!!error}
            data-testid="wd-token-budget-custom"
          />
        ) : null}
      </div>
      {capped !== null ? (
        <p className="field-hint text-warn" data-testid="wd-token-budget-capped">
          {t(
            `超过本工作区的声明预算上限 ${capped.toLocaleString('en-US')}：委派给它的任务实际按 ${capped.toLocaleString('en-US')} 开跑。`,
            `Above this workspace’s cap on declared budgets (${capped.toLocaleString('en-US')}): tasks delegated to it start with ${capped.toLocaleString('en-US')}.`,
          )}
        </p>
      ) : null}
    </Field>
  );
}
