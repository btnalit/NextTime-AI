import {
  NAME_MAX_LENGTH,
  type OperationParamSummaryWire,
  type OutputSchema,
} from '@nexttime/shared';
import { type FormEvent, useMemo, useRef, useState } from 'react';
import { byData, firstProblem, useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import { useFocusWhenLost } from '../../hooks/useFocusWhenLost.js';
import { useFormDraft } from '../../hooks/useFormDraft.js';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import { useWorkspaceIdentity } from '../../hooks/useWorkspaceIdentity.js';
import {
  EMPTY_PROCEDURE_FORM,
  EMPTY_STEP,
  type FieldErrors,
  PROCEDURE_STEP_KINDS,
  type ProcedureForm,
  type ProcedureStepForm,
  type ProcedureStepKind,
  errorsUnder,
  newProcedureStep,
  procedureContentFromForm,
  procedureFormFrom,
  procedureStepToWire,
  validateProcedure,
  withPlanKeyRenamed,
  withPlanKeysKept,
  workerContractOf,
} from '../../lib/catalog.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { reviewFieldNames } from '../../lib/credential-review.js';
import { describeError, isForbiddenError } from '../../lib/errors.js';
import { actionParams } from '../../lib/goal-action-draft.js';
import type { GatekeeperListRow, ProcedureRow } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { nameOverflow, nameTooLongText } from '../../lib/name-input.js';
import { type ParamProblem, paramProblemText } from '../../lib/operation-params.js';
import {
  parsedProcedureParameters,
  parsedProcedureSteps,
  procedureHoldsOnlyText,
  procedurePlanPlaces,
  procedureUnheldSteps,
  unheldStepsText,
} from '../../lib/procedure-template.js';
import { hrefs } from '../../lib/router.js';
import { emptySchemaDraft } from '../../lib/schema-fields.js';
import {
  type StepReferenceRefusal,
  stepReferenceReasonText,
  stepReferenceRefusalOf,
} from '../../lib/step-reference.js';
import type { WorkerDefinitionSummary } from '../../lib/tasks.js';
import {
  definitionVersions,
  latestPerDefinition,
  unnamedDefinitionLabel,
  versionOptionText,
  workerDefinitionChoices,
} from '../../lib/tasks.js';
import { CheckpointDeciderFields } from '../goals/CheckpointFields.js';
import { useGuardedClose } from '../kit/discard-guard.js';
import { RestoredDraftNotice } from '../kit/restored-draft-notice.js';
import { Button } from '../ui/Button.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { Field, Input, Select, Textarea, describedBy } from '../ui/Field.js';
import { Notice } from '../ui/Notice.js';
import { Tabs } from '../ui/Tabs.js';
import { DraftProposed, type ProposedDraft } from './DraftProposed.js';
import { JsonEditor } from './JsonEditor.js';
import { OperationParamsField } from './OperationParamsField.js';
import { OperationStepFields } from './OperationStepFields.js';
import {
  PLAN_STEP_FIELDS,
  PlanStepFields,
  type ProcedurePlanContext,
  VerifyCheckFields,
} from './ProcedurePlanFields.js';
import { SchemaFieldsEditor } from './SchemaFieldsEditor.js';
import { catalogEditorDraftTarget } from './useEditorReopen.js';

export interface ProcedureEditorProps {
  readonly http: CapabilityCaller;
  /** 「另存为新的流程」: pre-filled from the row and proposed without `procedureId`, so the result is
   *  a *new* Procedure (new id, v1). */
  readonly copyOf?: ProcedureRow;
  /** 「编辑（新版本草稿）」 (S11 W1a E2-0, legacy 48 ②): the published row whose family gets the next
   *  version — `propose_procedure{procedure, procedureId}`, pre-filled the same way. A Procedure
   *  is addressed by id, so the name may change. Takes precedence over `copyOf`. */
  readonly nextVersionOf?: ProcedureRow;
  /** With `nextVersionOf`: when the kernel refuses because the family's latest version is still a
   *  draft (409 `draft_pending`), the error offers to show that draft. */
  readonly onShowPendingDraft?: () => void;
  /** Directories for the operation / worker step pickers (optional — ids typed otherwise). */
  readonly gatekeepers?: readonly GatekeeperListRow[];
  readonly workerDefinitions?: readonly WorkerDefinitionSummary[];
  readonly onProposed: (draft: ProposedDraft) => void;
  readonly onDone: () => void;
  /** After a publish from the success screen (`DraftProposed`'s `onPublished`). */
  readonly onPublished?: () => void;
}

type View = 'form' | 'json';

const STEP_KIND_LABEL: Readonly<
  Record<ProcedureStepKind, { readonly zh: string; readonly en: string }>
> = {
  operation: { zh: '动作', en: 'Action' },
  worker: { zh: 'Worker', en: 'Worker' },
  approval: { zh: '检查点', en: 'Checkpoint' },
  verify: { zh: '验证', en: 'Verify' },
};

/**
 * components/catalog/ProcedureEditor (S6-A A2 — docs/console-completion-plan.md §5.3): name,
 * description and the ordered steps (`operation` / `worker` / `approval` / `verify`,
 * packages/shared/src/procedure.ts) as a form plus a JSON view of the wire content. Submit
 * validates against `ProposeProcedureContentSchema` (the handler's own parse) and calls
 * `propose_procedure{procedure}`; the success state offers `publish_procedure`.
 */
export function ProcedureEditor({
  http,
  copyOf,
  nextVersionOf,
  onShowPendingDraft,
  gatekeepers,
  workerDefinitions,
  onProposed,
  onDone,
  onPublished,
}: ProcedureEditorProps) {
  // Legacy 497: in a drawer whose form was edited, 取消 asks before discarding it.
  const guardedClose = useGuardedClose();
  const t = useT();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  /** The row the form is prefilled from — the family's current version or the copied one. */
  const source = nextVersionOf ?? copyOf;
  // S11 GO5d-2: a copy keeps what its steps say of a goal's plan, and its parameters.
  const [form, setForm] = useState<ProcedureForm>(() =>
    source ? procedureFormFrom(source) : EMPTY_PROCEDURE_FORM,
  );
  const [view, setView] = useState<View>('form');
  const [errors, setErrors] = useState<FieldErrors>({});
  // #1476 follow-up: a new version may keep the name its Procedure already has (the kernel does
  // not check it again); any other name, and a copy's, is held to the cap.
  const nameOver =
    nextVersionOf && form.name.trim() === nextVersionOf.name
      ? 0
      : nameOverflow(form.name, NAME_MAX_LENGTH);
  const nameTooLong = nameTooLongText(nameOver, NAME_MAX_LENGTH, t);
  // #1296 UX P2-1 (legacy 775): by step key, its check's or its action's params fields that cannot be
  // sent as they are — not form data (nothing to keep or send), but the form refuses to submit over
  // them.
  const [paramProblems, setParamProblems] = useState<
    Readonly<Record<string, Readonly<Record<string, ParamProblem>>>>
  >({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  // Legacy 500: the submit button is disabled while it runs, so a refusal left focus on <body>
  // and its banner, above the pinned action row, below the fold — focus goes to the banner.
  const submitErrorRef = useFocusWhenLost<HTMLDivElement>(error);
  const [proposed, setProposed] = useState<ProposedDraft | null>(null);
  const content = useMemo(() => procedureContentFromForm(form), [form]);

  // Legacy 662: kept in this tab once edited, back for the same caller and the same target after
  // a session that expired under it.
  const { principalId } = useWorkspaceIdentity(http);
  const [opened] = useState(() => JSON.stringify(form));
  const edited = useMemo(() => JSON.stringify(form) !== opened, [form, opened]);
  const draft = useFormDraft<ProcedureForm>({
    principalId,
    target: catalogEditorDraftTarget(
      'procedure',
      nextVersionOf
        ? { kind: 'version', row: nextVersionOf }
        : copyOf
          ? { kind: 'copy', row: copyOf }
          : { kind: 'new' },
    ),
    value: form,
    edited,
    parse: parseProcedureForm,
    restore: setForm,
  });
  // Legacy 485: a step can only run a `kind='worker'` definition (the kernel's `invoke.ts` and
  // `step-attempt.ts` refuse an entry one), so only Workers are offered; the entry definitions
  // stay in `workerDefinitions` so a step that already names one says what it is.
  const workerRows = useMemo(
    () => workerDefinitions?.filter((row) => row.kind === 'worker'),
    [workerDefinitions],
  );
  const kindOf = (definitionId: string) =>
    workerDefinitions?.find((row) => row.id === definitionId)?.kind;
  // Legacy 453: the Procedure as the plan it would make — what a binding can already be told.
  const context = useMemo<ProcedurePlanContext>(() => {
    const parsed = parsedProcedureSteps(content.steps as readonly unknown[]);
    return {
      parsed,
      places: procedurePlanPlaces(parsed),
      parameters: parsedProcedureParameters(content.parameters),
    };
  }, [content]);
  const holdsOnly = procedureHoldsOnlyText(context.parsed, t);
  const unheld = procedureUnheldSteps(context.parsed, context.places);

  function updateStep(index: number, patch: Partial<ProcedureStepForm>): void {
    setForm((prev) => ({
      ...prev,
      steps: prev.steps.map((step, i) => (i === index ? { ...step, ...patch } : step)),
    }));
  }

  // UX P3-5 on #738: a control its own change takes away (a removed step's 移除, 添加启动参数, an
  // 上移 now at the top) hands focus on, not to <body>.
  const formRef = useRef<HTMLFormElement>(null);
  const stepsRef = useRef<HTMLDivElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const stepCard = (key: string | undefined) =>
    key === undefined ? undefined : byData(stepsRef.current, '[data-step-uid]', 'stepUid', key);

  function moveStep(index: number, delta: -1 | 1): void {
    const moved = form.steps[index]?.key;
    const at = index + delta;
    // The same button on the step moved, or the other one when it is now at that end.
    const atEnd = delta === -1 ? at === 0 : at === form.steps.length - 1;
    const want = delta === -1 ? (atEnd ? 'down' : 'up') : atEnd ? 'up' : 'down';
    focusAfterRender(() => stepCard(moved)?.querySelector<HTMLElement>(`[data-move="${want}"]`));
    setForm((prev) => {
      const steps = [...prev.steps];
      const target = index + delta;
      const current = steps[index];
      const other = steps[target];
      if (current === undefined || other === undefined) return prev;
      steps[index] = other;
      steps[target] = current;
      return { ...prev, steps: withPlanKeysKept(prev.steps, steps) };
    });
  }

  /** A step's errors no field of it shows (legacy 453) — listed on the step, so none is lost. */
  function leftover(index: number, kind: ProcedureStepKind) {
    const shown = [
      'kind',
      'gatekeeperId',
      'operationName',
      'definitionId',
      'version',
      'description',
      ...(kind === 'verify' ? ['check'] : PLAN_STEP_FIELDS[kind]),
      ...(kind === 'operation' ? ['params'] : []),
      ...(kind === 'approval' ? ['approver', 'timeoutSeconds'] : []),
    ];
    return errorsUnder(errors, `steps.${index}`).filter(
      (problem) =>
        problem.path !== '' &&
        !shown.some((field) => problem.path === field || problem.path.startsWith(`${field}.`)),
    );
  }

  function applyJson(value: Record<string, unknown>): void {
    setForm(procedureFormFrom(value));
    setErrors({});
    setView('form');
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const validated = validateProcedure(form, t);
    const fieldProblems: Record<string, string> = {};
    for (const [index, step] of form.steps.entries()) {
      const observes =
        step.kind === 'verify' &&
        (step.checkKind === 'observe_predicate' || step.checkKind === 'observe_absent');
      if (!observes && step.kind !== 'operation') continue;
      const at = observes ? 'check.check.params' : 'params';
      for (const [name, problem] of Object.entries(paramProblems[step.key] ?? {})) {
        fieldProblems[`steps.${index}.${at}.${name}`] = paramProblemText(problem, t);
      }
    }
    const blocked = Object.keys(fieldProblems).length > 0;
    // Legacy 485: a step naming an entry definition is refused here, not when it runs; its field
    // already says why (live, so it clears once another definition is picked).
    const entryStep = form.steps.findIndex(
      (step) => step.kind === 'worker' && kindOf(step.definitionId) === 'entry',
    );
    if (!validated.ok || entryStep !== -1 || blocked || nameOver > 0) {
      setErrors({ ...(validated.ok ? {} : validated.errors), ...fieldProblems });
      setView('form');
      // Legacy 776: focus (and so the view) moves to the first problem said, not left on 保存
      // with the field it is about out of sight. Legacy 485's entry step is one of them.
      focusAfterRender(() => firstProblem(formRef.current));
      return;
    }
    setErrors({});
    setBusy(true);
    setError(null);
    try {
      const result = await http.call<ProposedDraft>('propose_procedure', {
        procedure: validated.value,
        ...(nextVersionOf ? { procedureId: nextVersionOf.id } : {}),
      });
      draft.forget();
      setProposed(result);
      onProposed(result);
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('propose_procedure');
      // Legacy 493: a step whose Operation or Worker does not resolve is said on that step's
      // field, focused, rather than as one sentence above the form.
      const refusal = stepReferenceRefusalOf(err);
      const field = refusal ? stepReferenceField(refusal) : null;
      if (refusal !== null && field !== null) {
        setErrors({ [field.error]: stepReferenceReasonText(refusal, t) });
        focusAfterRender(() =>
          formRef.current?.querySelector<HTMLElement>(`[id="${field.control}"]`),
        );
        return;
      }
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  if (proposed) {
    return (
      <DraftProposed
        kindLabel="Procedure"
        draft={proposed}
        detailHref={hrefs.catalog('procedures', proposed.id)}
        fieldNames={reviewFieldNames('procedure', t)}
        onPublish={
          can('publish_procedure') === false
            ? undefined
            : (review) =>
                // Legacy 300 and review #493 on #764 (F1): publishes exactly the version and
                // content this screen proposed.
                http.call<{ status: string }>('publish_procedure', {
                  procedureId: proposed.id,
                  version: proposed.version,
                  draftDigest: proposed.draftDigest,
                  ...review,
                })
        }
        onDone={onDone}
        onPublished={onPublished}
        reviewersSeeDraft
      />
    );
  }

  return (
    <form
      ref={formRef}
      className="stack"
      onSubmit={(event) => void handleSubmit(event)}
      data-testid="procedure-editor"
    >
      {draft.restored ? <RestoredDraftNotice discard="cancel" /> : null}
      {nextVersionOf ? (
        <Notice testId="procedure-new-version-notice">
          {t(
            <>
              为 <strong>{nextVersionOf.name}</strong> 提议新版本（当前 v{nextVersionOf.version}
              ，已预填它的内容）：仍是同一个流程（同一个
              ID），名称可以改；发布后，从这个流程发起的目标默认用新版本。发布前草稿只有你、工作区所有者和构建者可见；发布时每个
              动作 / Worker 步骤引用的对象必须已发布。
            </>,
            <>
              Proposing a new version of <strong>{nextVersionOf.name}</strong> (current v
              {nextVersionOf.version}, its content pre-filled): the same Procedure (same id), the
              name may change; once published, goals started from it use the new version by default.
              Until then the draft is visible only to you, the workspace owner and builders;
              publishing resolves every action / Worker step against published objects.
            </>,
          )}
        </Notice>
      ) : copyOf ? (
        <Notice tone="warn" testId="procedure-copy-notice">
          {t(
            <>
              从 <strong>{copyOf.name}</strong> v{copyOf.version} 复制：保存后是一个
              <strong>新的</strong>流程（新 ID、v1），原来的流程不变。
            </>,
            <>
              Copied from <strong>{copyOf.name}</strong> v{copyOf.version}: saving creates a{' '}
              <strong>new</strong> Procedure (new id, v1); the original stays as it is.
            </>,
          )}
        </Notice>
      ) : (
        <Notice testId="procedure-private-notice">
          {t(
            '草稿只有你（提议者）、工作区所有者和构建者可见，发布后所有成员可见；发布时每个动作 / Worker 步骤引用的对象必须已发布。',
            'Until published, the draft is visible only to you, the workspace owner and builders; publishing resolves every action / Worker step against published objects.',
          )}
        </Notice>
      )}

      <Tabs<View>
        ariaLabel={t('流程视图', 'Procedure view')}
        value={view}
        onChange={setView}
        options={[
          { value: 'form', label: t('表单', 'Form'), testId: 'procedure-view-form' },
          { value: 'json', label: 'JSON', testId: 'procedure-view-json' },
        ]}
      />

      {view === 'json' ? (
        <JsonEditor
          label={t('流程定义（JSON）', 'Procedure definition (JSON)')}
          value={content}
          onApply={applyJson}
          disabled={busy}
          testId="procedure-json"
        />
      ) : (
        <>
          <Field
            id="procedure-name"
            label={t('名称', 'Name')}
            required
            error={errors.name || nameTooLong}
          >
            <Input
              id="procedure-name"
              value={form.name}
              onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
              disabled={busy}
              invalid={!!errors.name || nameOver > 0}
              aria-describedby={describedBy('procedure-name', false, !!errors.name || nameOver > 0)}
            />
          </Field>
          <Field
            id="procedure-description"
            label={t('描述', 'Description')}
            required
            error={errors.description || null}
          >
            <Textarea
              id="procedure-description"
              value={form.description}
              onChange={(event) =>
                setForm((prev) => ({ ...prev, description: event.target.value }))
              }
              rows={2}
              disabled={busy}
              invalid={!!errors.description}
              aria-describedby={describedBy('procedure-description', false, !!errors.description)}
            />
          </Field>

          <div className="stack-s" ref={stepsRef}>
            <div className="row">
              <span className="section-title grow">
                {t('步骤', 'Steps')} ({form.steps.length})
              </span>
              <Button
                variant="secondary"
                size="s"
                icon="plus"
                disabled={busy}
                onClick={() =>
                  setForm((prev) => ({ ...prev, steps: [...prev.steps, newProcedureStep()] }))
                }
                data-testid="procedure-add-step"
              >
                {t('添加步骤', 'Add step')}
              </Button>
            </div>
            {errors.steps ? (
              <p className="field-error" role="alert">
                {errors.steps}
              </p>
            ) : null}
            {form.steps.length === 0 ? (
              <span className="text-3 text-small">
                {t('还没有步骤；一个流程至少描述一个有序动作。', 'No steps yet.')}
              </span>
            ) : null}
            {form.steps.map((step, index) => {
              const prefix = `steps.${index}`;
              const fieldError = (name: string) => errors[`${prefix}.${name}`] || null;
              // Legacy 485: the entry-step message is live, so it clears once a Worker is picked.
              const definitionError =
                fieldError('definitionId') ??
                (step.kind === 'worker' && kindOf(step.definitionId) === 'entry'
                  ? entryStepText(t)
                  : null);
              const versionError = fieldError('version');
              const onParamProblems = (problems: Readonly<Record<string, ParamProblem>>) =>
                setParamProblems((prev) =>
                  JSON.stringify(prev[step.key] ?? {}) === JSON.stringify(problems)
                    ? prev
                    : { ...prev, [step.key]: problems },
                );
              const planFields = (operationParams?: readonly OperationParamSummaryWire[]) =>
                step.kind === 'verify' ? null : (
                  <PlanStepFields
                    // Of another kind it is another step: what was open or focused is not kept.
                    key={step.kind}
                    index={index}
                    kind={step.kind}
                    step={step}
                    steps={form.steps}
                    parameters={form.parameters ?? null}
                    context={context}
                    workerOutputSchema={workerOutputSchemaOf(
                      workerDefinitions,
                      step.definitionId,
                      step.version,
                    )}
                    operationParams={operationParams}
                    errors={errors}
                    busy={busy}
                    onChange={(patch) => updateStep(index, patch)}
                    onKeyRenamed={(from, to) =>
                      setForm((prev) => ({
                        ...prev,
                        steps: withPlanKeyRenamed(prev.steps, from, to),
                      }))
                    }
                  />
                );
              return (
                <div
                  className="card card-padded stack-s"
                  key={step.key}
                  data-testid="procedure-step"
                  data-step-uid={step.key}
                >
                  <div className="row-wrap">
                    <span className="tag">{index + 1}</span>
                    <Field id={`${prefix}-kind`} label={t('类型', 'Kind')}>
                      <Select
                        id={`${prefix}-kind`}
                        value={step.kind}
                        onChange={(event) =>
                          updateStep(index, { kind: event.target.value as ProcedureStepKind })
                        }
                        disabled={busy}
                        data-testid="procedure-step-kind"
                      >
                        {PROCEDURE_STEP_KINDS.map((kind) => (
                          <option key={kind} value={kind}>
                            {t(STEP_KIND_LABEL[kind].zh, STEP_KIND_LABEL[kind].en)}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <span className="grow" />
                    {/* ux-lint-allow-disabled: the first step cannot move up. */}
                    <Button
                      variant="ghost"
                      size="s"
                      disabled={busy || index === 0}
                      onClick={() => moveStep(index, -1)}
                      data-move="up"
                      aria-label={t(`上移第 ${index + 1} 步`, `Move step ${index + 1} up`)}
                    >
                      {t('上移', 'Up')}
                    </Button>
                    {/* ux-lint-allow-disabled: the last step cannot move down. */}
                    <Button
                      variant="ghost"
                      size="s"
                      disabled={busy || index === form.steps.length - 1}
                      onClick={() => moveStep(index, 1)}
                      data-move="down"
                      aria-label={t(`下移第 ${index + 1} 步`, `Move step ${index + 1} down`)}
                    >
                      {t('下移', 'Down')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="s"
                      icon="close"
                      disabled={busy}
                      onClick={() => {
                        // The next step's kind, or 添加步骤 when it was the last.
                        const next = form.steps[index + 1]?.key;
                        focusAfterRender(() =>
                          next !== undefined
                            ? stepCard(next)?.querySelector('select')
                            : stepsRef.current?.querySelector<HTMLElement>(
                                '[data-testid="procedure-add-step"]',
                              ),
                        );
                        setForm((prev) => ({
                          ...prev,
                          steps: withPlanKeysKept(
                            prev.steps,
                            prev.steps.filter((_, i) => i !== index),
                          ),
                        }));
                      }}
                      aria-label={t(`移除第 ${index + 1} 步`, `Remove step ${index + 1}`)}
                    >
                      {t('移除', 'Remove')}
                    </Button>
                  </div>
                  {step.kind === 'operation' ? (
                    <OperationStepFields
                      http={http}
                      prefix={prefix}
                      gatekeeperId={step.gatekeeperId}
                      operationName={step.operationName}
                      gatekeepers={gatekeepers}
                      busy={busy}
                      gateError={fieldError('gatekeeperId')}
                      operationError={fieldError('operationName')}
                      marksLooks
                      renderParams={(params, looks) => (
                        <>
                          <ActionParams
                            step={step}
                            params={params}
                            looks={looks}
                            errors={errorsUnder(errors, `${prefix}.params`)}
                            busy={busy}
                            onChange={(paramsText) => updateStep(index, { paramsText })}
                            onProblems={onParamProblems}
                          />
                          {planFields(params)}
                        </>
                      )}
                      onChange={(patch) => updateStep(index, patch)}
                    />
                  ) : step.kind === 'worker' ? (
                    <div className="row-wrap">
                      <Field
                        id={`${prefix}-definition`}
                        label={t('Worker 定义', 'Worker definition')}
                        required
                        error={definitionError}
                      >
                        {workerDefinitions && workerDefinitions.length > 0 ? (
                          <Select
                            id={`${prefix}-definition`}
                            invalid={definitionError !== null}
                            aria-describedby={describedBy(
                              `${prefix}-definition`,
                              false,
                              definitionError !== null,
                            )}
                            value={step.definitionId}
                            onChange={(event) => {
                              const picked = definitionVersions(
                                workerDefinitions,
                                event.target.value,
                              )[0];
                              updateStep(index, {
                                definitionId: event.target.value,
                                ...(picked ? { version: String(picked.version) } : {}),
                              });
                            }}
                            disabled={busy}
                          >
                            <option value="">
                              {t('选择一个 Worker 定义…', 'Choose a Worker definition…')}
                            </option>
                            {step.definitionId !== '' &&
                            !workerRows?.some((row) => row.id === step.definitionId) ? (
                              <option value={step.definitionId}>
                                {kindOf(step.definitionId) === 'entry'
                                  ? t(
                                      `${unnamedDefinitionLabel('entry', t)}（不能作为流程步骤）`,
                                      `${unnamedDefinitionLabel('entry', t)} (cannot be a step)`,
                                    )
                                  : t(
                                      '当前的 Worker 定义（不在已发布列表里）',
                                      'The current Worker definition (not among the published)',
                                    )}
                              </option>
                            ) : null}
                            {workerDefinitionChoices(latestPerDefinition(workerRows ?? []), t).map(
                              (choice) => (
                                <option key={choice.id} value={choice.id}>
                                  {[choice.label, choice.distinguisher]
                                    .filter((part) => part !== undefined)
                                    .join(' · ')}
                                </option>
                              ),
                            )}
                          </Select>
                        ) : (
                          <Input
                            id={`${prefix}-definition`}
                            invalid={definitionError !== null}
                            aria-describedby={describedBy(
                              `${prefix}-definition`,
                              false,
                              definitionError !== null,
                            )}
                            value={step.definitionId}
                            onChange={(event) =>
                              updateStep(index, { definitionId: event.target.value })
                            }
                            disabled={busy}
                            mono
                          />
                        )}
                      </Field>
                      <Field
                        id={`${prefix}-version`}
                        label={t('版本', 'Version')}
                        required
                        error={versionError}
                      >
                        {/* field-inventory #26: the published versions of the picked definition
                         *  are already loaded, so the version is chosen, not typed. A typed
                         *  number remains only when the definition list could not be read. */}
                        {workerDefinitions && workerDefinitions.length > 0 ? (
                          <Select
                            id={`${prefix}-version`}
                            invalid={versionError !== null}
                            aria-describedby={describedBy(
                              `${prefix}-version`,
                              false,
                              versionError !== null,
                            )}
                            value={step.version}
                            onChange={(event) => updateStep(index, { version: event.target.value })}
                            disabled={busy}
                            data-testid={`${prefix}-version`}
                          >
                            {step.definitionId === '' ? (
                              <option value="">
                                {t('先选 Worker 定义', 'Pick a definition first')}
                              </option>
                            ) : null}
                            {step.definitionId !== '' &&
                            step.version !== '' &&
                            !definitionVersions(workerDefinitions, step.definitionId).some(
                              (row) => String(row.version) === step.version,
                            ) ? (
                              <option value={step.version}>
                                {t(
                                  `v${step.version}（不在列表里）`,
                                  `v${step.version} (not listed)`,
                                )}
                              </option>
                            ) : null}
                            {definitionVersions(workerDefinitions, step.definitionId).map(
                              (row, _index, versions) => (
                                <option key={row.version} value={String(row.version)}>
                                  {versionOptionText(row, versions, t)}
                                </option>
                              ),
                            )}
                          </Select>
                        ) : (
                          <Input
                            id={`${prefix}-version`}
                            invalid={versionError !== null}
                            aria-describedby={describedBy(
                              `${prefix}-version`,
                              false,
                              versionError !== null,
                            )}
                            type="number"
                            min={1}
                            value={step.version}
                            onChange={(event) => updateStep(index, { version: event.target.value })}
                            disabled={busy}
                          />
                        )}
                      </Field>
                    </div>
                  ) : null}
                  {step.kind === 'worker' ? planFields() : null}
                  {step.kind === 'approval' ? (
                    <>
                      <Field
                        id={`${prefix}-description`}
                        label={t('要问什么', 'What is asked')}
                        required
                        hint={t(
                          '原样显示给决定的人。对方不一定看得到前面步骤的结果，要判断的内容请写进问题里。不要写凭据的值。',
                          'Shown as it is to whoever decides, who may not see what the steps before it reported: write what they have to judge into the question. Never a credential’s value.',
                        )}
                        error={fieldError('description')}
                      >
                        <Textarea
                          id={`${prefix}-description`}
                          value={step.description}
                          onChange={(event) =>
                            updateStep(index, { description: event.target.value })
                          }
                          rows={2}
                          disabled={busy}
                          invalid={fieldError('description') !== null}
                          aria-describedby={describedBy(
                            `${prefix}-description`,
                            true,
                            fieldError('description') !== null,
                          )}
                        />
                      </Field>
                      <CheckpointDeciderFields
                        id={prefix}
                        testPrefix="procedure-step-checkpoint"
                        decider={step.decider}
                        gates={gatekeepers ?? []}
                        error={
                          errorsUnder(errors, `${prefix}.approver`)
                            .map((problem) => problem.message)
                            .join(t('；', '; ')) || null
                        }
                        template
                        busy={busy}
                        onChange={(patch) =>
                          updateStep(index, { decider: { ...step.decider, ...patch } })
                        }
                      />
                      {planFields()}
                    </>
                  ) : (
                    <Field
                      id={`${prefix}-description`}
                      label={t('说明', 'Description')}
                      required={step.kind === 'verify'}
                      error={fieldError('description')}
                    >
                      <Input
                        id={`${prefix}-description`}
                        value={step.description}
                        onChange={(event) => updateStep(index, { description: event.target.value })}
                        disabled={busy}
                      />
                    </Field>
                  )}
                  {step.kind === 'verify' ? (
                    <VerifyCheckFields
                      http={http}
                      index={index}
                      step={step}
                      wire={procedureStepToWire(step)}
                      gatekeepers={gatekeepers}
                      errors={errors}
                      busy={busy}
                      onChange={(patch) => updateStep(index, patch)}
                      onParamProblems={onParamProblems}
                    />
                  ) : null}
                  {leftover(index, step.kind).length > 0 ? (
                    <div
                      className="field-error stack-s"
                      role="alert"
                      data-testid="procedure-step-errors"
                    >
                      <ul className="stack-s">
                        {leftover(index, step.kind).map((problem) => (
                          <li key={problem.path}>
                            <span className="mono">{problem.path}</span>：{problem.message}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          {unheld.length > 0 ? (
            <Notice tone="warn" testId="procedure-unheld-steps">
              <div className="stack-s">
                {unheld.map((found) => (
                  <span key={found.checkpoint}>{unheldStepsText(found, t)}</span>
                ))}
              </div>
              {t(
                '要让检查点把关，在那一步的「什么时候开始」里选上它。',
                'To have a checkpoint hold a step back, tick it under “When it starts” of that step.',
              )}
            </Notice>
          ) : null}
          {holdsOnly !== null ? (
            <Notice tone="warn" testId="procedure-holds-only">
              {holdsOnly}
            </Notice>
          ) : null}
          {form.parameters ? (
            <SchemaFieldsEditor
              id="procedure-parameters"
              legend={t('启动参数', 'Parameters')}
              explanation={t(
                '用这个流程生成目标时要填写这些参数；Worker 步骤的输入和动作的参数可以从中取值。',
                'A goal made from this Procedure is proposed with these parameters; the input of a Worker step and the params of an action can take values from them.',
              )}
              draft={form.parameters}
              errors={errorsUnder(errors, 'parameters')}
              busy={busy}
              descriptionPlaceholder={t(
                '填写的人看到的说明（可空）',
                'What the person filling it in sees (optional)',
              )}
              onChange={(parameters) => setForm((prev) => ({ ...prev, parameters }))}
              onRemove={() => {
                focusAfterRender(() =>
                  formRef.current?.querySelector<HTMLElement>(
                    '[data-testid="procedure-add-parameters"]',
                  ),
                );
                setForm((prev) => ({ ...prev, parameters: null }));
              }}
              removeLabel={t('去掉启动参数', 'Drop the parameters')}
              testId="procedure-parameters"
            />
          ) : (
            <div>
              <Button
                variant="secondary"
                size="s"
                icon="plus"
                disabled={busy}
                onClick={() => {
                  focusAfterRender(() =>
                    formRef.current?.querySelector<HTMLElement>(
                      '[data-testid="procedure-parameters-add-field"]',
                    ),
                  );
                  setForm((prev) => ({ ...prev, parameters: emptySchemaDraft() }));
                }}
                data-testid="procedure-add-parameters"
              >
                {t('添加启动参数', 'Add parameters')}
              </Button>
            </div>
          )}
        </>
      )}

      {error !== null ? (
        <div ref={submitErrorRef} tabIndex={-1}>
          <ErrorBanner
            error={error}
            title={t('无法创建草稿', 'Could not propose the draft')}
            action={
              nextVersionOf &&
              onShowPendingDraft &&
              describeError(error).code === 'draft_pending' ? (
                <Button
                  variant="secondary"
                  size="s"
                  onClick={onShowPendingDraft}
                  data-testid="procedure-show-pending-draft"
                >
                  {t('查看那份草稿', 'Show that draft')}
                </Button>
              ) : undefined
            }
            testId="procedure-editor-error"
          />
        </div>
      ) : null}

      <div className="row overlay-actions">
        <Button type="submit" variant="primary" loading={busy} data-testid="procedure-submit">
          {t('保存草稿', 'Save draft')}
        </Button>
        <Button
          variant="ghost"
          onClick={() =>
            guardedClose(() => {
              draft.forget();
              onDone();
            })
          }
          disabled={busy}
        >
          {t('取消', 'Cancel')}
        </Button>
      </div>
    </form>
  );
}

/** GO19b: what an action step calls its action with. A Procedure can also be followed by hand, so a
 *  required param left out does not stop it from being saved: it is said, with what comes of it. An
 *  action that only looks is no step of a goal, and has no params to fill in here — unless the step
 *  has some already. */
function ActionParams({
  step,
  params,
  looks,
  errors,
  busy,
  onChange,
  onProblems,
}: {
  readonly step: ProcedureStepForm;
  readonly params: readonly OperationParamSummaryWire[] | undefined;
  readonly looks: boolean;
  readonly errors: readonly { readonly path: string; readonly message: string }[];
  readonly busy: boolean;
  readonly onChange: (text: string) => void;
  readonly onProblems: (problems: Readonly<Record<string, ParamProblem>>) => void;
}) {
  const t = useT();
  if (step.operationName.trim() === '' || (looks && step.paramsText.trim() === '')) return null;
  const written = paramsWritten(step);
  const missing = looks || written === null ? [] : requiredParamsLeftOut(step, written, params);
  // A param bound below has no field to fill in — but one that says a value already keeps it, or
  // there would be nowhere to take that value out.
  const bound = step.bindings
    .map((binding) => binding.to.trim())
    .filter((to, at, all) => all.indexOf(to) === at && params?.some(({ name }) => name === to));
  const both = bound.filter((name) => written !== null && Object.hasOwn(written, name));
  return (
    <>
      <OperationParamsField
        // The fields start from the JSON once: again for another action, and once its params are known.
        key={`${step.gatekeeperId}\u0000${step.operationName}\u0000${params !== undefined}`}
        id={`procedure-step-${step.key}-params`}
        testPrefix="procedure-step-params"
        params={params?.map((param) => ({ ...param, required: false }))}
        text={step.paramsText}
        hint={t(
          '写定的参数。要在提目标时才定，或取自前面步骤的，在下面「用流程生成目标时」里绑定。不要写凭据的值：门用它自己配置的凭证。',
          'The params that are fixed. Those decided when a goal is proposed, or taken from a step before, are bound below, under “In a goal made from the Procedure”. Never a credential’s value: the gate uses the credentials configured on it.',
        )}
        errors={errors}
        busy={busy}
        taken={bound
          .filter((name) => !both.includes(name))
          .map((to) => ({
            to,
            said: (
              <span className="text-small">
                {t(
                  '下面绑定了它的取值，这里不用填。',
                  'Its value is bound below; nothing to fill in here.',
                )}
              </span>
            ),
          }))}
        onChange={onChange}
        onProblems={onProblems}
      />
      {both.length > 0 ? (
        <span className="text-small text-warn" data-testid="procedure-step-params-both">
          {t(
            `${both.join('、')} 这里写定了值，下面又绑定了取值：清空这里的值，或者去掉那条绑定。`,
            `${both.join(', ')}: a value is fixed here and another bound below. Empty the one here, or remove that binding.`,
          )}
        </span>
      ) : null}
      {missing.length > 0 ? (
        <span className="text-small text-warn" data-testid="procedure-step-params-missing">
          {t(
            `这个动作必须有 ${missing.join('、')}，这里没有写定，也没有绑定：照着手工走时当场填就行，用流程生成的目标会停在这一步。`,
            `The action requires ${missing.join(', ')}, neither fixed nor bound here. Followed by hand, they are filled in on the spot; a goal made from the Procedure stops at this step.`,
          )}
        </span>
      ) : null}
    </>
  );
}

/** The params the step fixes, by name; `null` while its JSON is no object (that is said already). */
function paramsWritten(step: ProcedureStepForm): Readonly<Record<string, unknown>> | null {
  const parsed = actionParams(step.paramsText);
  return parsed === null ? null : (parsed.params ?? {});
}

/** The params the action requires that the step neither fixes nor binds. */
function requiredParamsLeftOut(
  step: ProcedureStepForm,
  written: Readonly<Record<string, unknown>>,
  params: readonly OperationParamSummaryWire[] = [],
): readonly string[] {
  const given = new Set([
    ...Object.keys(written),
    ...step.bindings.map((binding) => binding.to.trim().split('.')[0]),
  ]);
  return params
    .filter((param) => param.required && param.gateOwned !== true && !given.has(param.name))
    .map((param) => param.name);
}

/** S11 GO13: the output contract a step's picked Worker version declares — `undefined` when the
 *  version is not among those read, or declares none. */
function workerOutputSchemaOf(
  definitions: readonly WorkerDefinitionSummary[] | undefined,
  definitionId: string,
  version: string,
): OutputSchema | undefined {
  const row = definitions?.find(
    (definition) =>
      definition.kind === 'worker' &&
      definition.id === definitionId &&
      String(definition.version) === version,
  );
  return row ? workerContractOf(row.definition).outputSchema : undefined;
}

/** Legacy 485: why a step cannot name an entry definition. */
function entryStepText(t: Translate): string {
  return t(
    '入口定义不能作为流程步骤：流程的步骤只能交给 Worker 执行，请换一个 Worker 定义。',
    'An entry definition cannot be a step: a Procedure step runs on a Worker. Choose a Worker definition.',
  );
}

/** Legacy 493: the field a step-reference refusal is about — its error path and its control's id —
 *  or `null` when the refusal names no step this form shows a field for. */
function stepReferenceField(
  refusal: StepReferenceRefusal,
): { readonly error: string; readonly control: string } | null {
  if (refusal.stepIndex === null || refusal.reason === 'unresolved') return null;
  const prefix = `steps.${refusal.stepIndex}`;
  const field =
    refusal.reason === 'operation_not_published'
      ? { name: 'operationName', control: 'operation' }
      : refusal.reason === 'worker_not_published'
        ? { name: 'version', control: 'version' }
        : { name: 'definitionId', control: 'definition' };
  return { error: `${prefix}.${field.name}`, control: `${prefix}-${field.control}` };
}

/** A kept `ProcedureForm` (legacy 662), or `null` when what was kept is not one this console can
 *  render — it must survive the same derivation the editor runs on every render. */
function parseProcedureForm(raw: unknown): ProcedureForm | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.name !== 'string' || typeof value.description !== 'string') return null;
  if (!Array.isArray(value.steps)) return null;
  if (
    !value.steps.every((step) => step && typeof step === 'object' && typeof step.key === 'string')
  )
    return null;
  // One kept by a console that knew fewer fields of a step still opens.
  const form: ProcedureForm = {
    ...(raw as ProcedureForm),
    steps: (raw as ProcedureForm).steps.map((step) => ({ ...EMPTY_STEP, ...step })),
  };
  try {
    procedureContentFromForm(form);
  } catch {
    return null;
  }
  return form;
}
