import {
  ACCEPTANCE_CHECK_INTENT_VALUES,
  type AcceptanceCheckIntent,
  GoalPlatformCheckSchema,
  MAX_STEP_ATTEMPTS,
  MAX_STEP_BINDINGS,
  type OperationParamSummaryWire,
  type OutputSchema,
  PROCEDURE_PARAMS_SOURCE,
  type ProcedureStep,
  visibleText,
} from '@nexttime/shared';
import { useRef, useState } from 'react';
import { byData, useFocusAfterRender } from '../../hooks/useFocusAfterRender.js';
import {
  type FieldErrors,
  type PlanStepKind,
  type ProcedureBindingForm,
  type ProcedureCheckKind,
  type ProcedureStepForm,
  errorsUnder,
  newProcedureBinding,
  procedureDefaultWaits,
  procedurePlanKey,
  procedurePlanKeys,
  procedureWaiters,
  stepDeliverableFields,
  stepDeliverableProblem,
} from '../../lib/catalog.js';
import { checkIntentLabel, checkIntentMeaning } from '../../lib/check-baselines.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { DEFAULT_ATTEMPTS } from '../../lib/goal-plan-draft.js';
import { absenceOperationKey, factCheckObjectIds, planCheckSentence } from '../../lib/goals.js';
import type { GatekeeperListRow } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import type { ParamProblem } from '../../lib/operation-params.js';
import {
  type ProcedurePlanPlace,
  defaultWaitText,
  procedureBindingIssue,
  procedureWorkersByKey,
} from '../../lib/procedure-template.js';
import {
  type SchemaDraft,
  emptySchemaDraft,
  schemaDraftFrom,
  schemaDraftMatches,
  schemaFieldNames,
} from '../../lib/schema-fields.js';
import { AbsenceBasis } from '../goals/AbsenceBasis.js';
import { useAbsenceOperations } from '../goals/useAbsenceOperations.js';
import { useObjectLabels } from '../graph/useObjectLabels.js';
import { Button } from '../kit/button.js';
import { Combobox } from '../kit/combobox.js';
import { Field, describedBy } from '../kit/field.js';
import { Select } from '../kit/select.js';
import { Textarea } from '../kit/textarea.js';
import { FactCheckEditor } from './FactCheckEditor.js';
import { OperationParamsField } from './OperationParamsField.js';
import { OperationStepFields } from './OperationStepFields.js';
import { PredicateEditor } from './PredicateEditor.js';
import { SchemaFieldsEditor } from './SchemaFieldsEditor.js';

/**
 * components/catalog/ProcedurePlanFields (legacy 453): what a Procedure step says of the goal plan
 * made from it (`@nexttime/shared` `procedure.ts`, S11 GO5d-2) as form fields, where the editor
 * used to keep them as they came and point to the JSON view. Every step that becomes one of the plan
 * — a `worker`'s, and with GO19b an `operation` or an `approval` — its key there and the steps it
 * waits for, chosen from the Procedure's own. A `worker` or `operation` step: its attempts, and what
 * fills its input or params when the plan gets there (the source chosen from the parameters or the
 * `worker` steps; the path offered from the fields they declare). A `worker` step: its input and
 * output contract. A `verify` step: who checks it — the requester on its
 * description, or the platform (the gate and Operation it observes chosen, the expectation as JSON;
 * for a check that something is not there, only an Operation that can confirm it is offered, with what
 * its "not there" rests on).
 *
 * What is wrong shows on the field it is about: the form's own checks, the schema's, and — for a
 * binding — what `lib/procedure-template` can already tell before publishing does.
 */

/** The steps parsed (`parsedProcedureSteps`), their places in the plan and the parameters — the
 *  Procedure as the plan it would make, for what a binding can already be told. */
export interface ProcedurePlanContext {
  readonly parsed: readonly (ProcedureStep | null)[];
  readonly places: ReadonlyMap<number, ProcedurePlanPlace>;
  readonly parameters: OutputSchema | null;
}

/** What {@link PlanStepFields} shows a field for, by the step's kind. */
export const PLAN_STEP_FIELDS: Readonly<Record<PlanStepKind, readonly string[]>> = {
  worker: ['key', 'dependsOn', 'maxAttempts', 'input', 'bindings', 'outputSchema', 'deliverable'],
  operation: ['key', 'dependsOn', 'maxAttempts', 'bindings'],
  approval: ['key', 'dependsOn'],
};

/** Whether the step says anything of its place in the plan — its section opens on it. */
function saysAnything(step: ProcedureStepForm): boolean {
  return (
    step.stepKey !== '' ||
    step.dependsOn !== null ||
    step.maxAttempts !== '' ||
    step.inputText !== '' ||
    step.bindings.length > 0 ||
    step.outputSchema !== null ||
    Object.keys(step.kept).length > 0
  );
}

function messages(errors: FieldErrors, prefix: string, t: Translate): string | null {
  const list = errorsUnder(errors, prefix);
  return list.length === 0 ? null : list.map((error) => error.message).join(t('；', '; '));
}

export function PlanStepFields({
  index,
  kind,
  step,
  steps,
  parameters,
  context,
  workerOutputSchema,
  operationParams,
  errors,
  busy,
  onChange,
  onKeyRenamed,
}: {
  readonly index: number;
  readonly kind: PlanStepKind;
  readonly step: ProcedureStepForm;
  readonly steps: readonly ProcedureStepForm[];
  readonly parameters: SchemaDraft | null;
  readonly context: ProcedurePlanContext;
  /** S11 GO13: the output contract the step's Worker version declares, when it declares one —
   *  what 「沿用 Worker 的输出约定」 takes onto a step without one. */
  readonly workerOutputSchema?: OutputSchema | undefined;
  /** GO19b: the params the step's Operation declares, when they are known — what a binding may fill. */
  readonly operationParams?: readonly OperationParamSummaryWire[] | undefined;
  readonly errors: FieldErrors;
  readonly busy: boolean;
  readonly onChange: (patch: Partial<ProcedureStepForm>) => void;
  /** The step's key was changed (on leaving the field): what named it should name the new key. */
  readonly onKeyRenamed: (from: string, to: string) => void;
}) {
  const t = useT();
  const prefix = `steps.${index}`;
  const id = `procedure-step-${step.key}`;
  const hasErrors = PLAN_STEP_FIELDS[kind].some(
    (field) => errorsUnder(errors, `${prefix}.${field}`).length,
  );
  const [open, setOpen] = useState(() => saysAnything(step));
  const [keyAtFocus, setKeyAtFocus] = useState<string | null>(null);
  const ownKey = procedurePlanKey(step, index);
  const defaultDeps = procedureDefaultWaits(steps, index);
  const others = procedurePlanKeys(steps).filter((other) => other.index !== index);
  const otherKeys = others.map((other) => other.key);
  // Only a Worker step gives something back to take from.
  const sources = others.filter((other) => other.kind === 'worker').map((other) => other.key);
  // A dependency or a binding source no step has (any more) stays listed, so it can be taken out.
  const staleDeps = (step.dependsOn ?? []).filter((key) => !otherKeys.includes(key));
  const keyError = messages(errors, `${prefix}.key`, t);
  const depsError = messages(errors, `${prefix}.dependsOn`, t);
  const attemptsError = messages(errors, `${prefix}.maxAttempts`, t);
  const inputError = messages(errors, `${prefix}.input`, t);
  const bindingsError = errorsUnder(errors, `${prefix}.bindings`)
    .filter((error) => !/^\d+(\.|$)/.test(error.path))
    .map((error) => error.message)
    .join(t('；', '; '));
  const attemptOptions = Array.from({ length: MAX_STEP_ATTEMPTS }, (_, i) => String(i + 1));
  const place = context.places.get(index);
  const workers = procedureWorkersByKey(context.parsed, context.places);
  // UX P2-2 on #738: the steps that wait for this one (directly or not) — it must not wait for, or
  // take from, any of them. This step among them: it already is in a cycle.
  const waiters = procedureWaiters(steps, ownKey);
  const ownDeps = step.dependsOn ?? defaultDeps;
  const cycleThrough = ownDeps.filter((key) => waiters.has(key));
  // UX P3-5 on #738: a control its own change takes away hands focus on, not to <body>.
  const root = useRef<HTMLDetailsElement>(null);
  const focusAfterRender = useFocusAfterRender();
  const find = (selector: string) => root.current?.querySelector<HTMLElement>(selector);

  function updateBinding(at: number, patch: Partial<ProcedureBindingForm>): void {
    onChange({
      bindings: step.bindings.map((binding, i) => (i === at ? { ...binding, ...patch } : binding)),
    });
  }

  /** The field names `path` may start from: the parameters', or the source step's output's. */
  function pathChoices(from: string): readonly string[] {
    if (from === PROCEDURE_PARAMS_SOURCE) return schemaFieldNames(parameters);
    const source = others.find((other) => other.key === from);
    return source ? schemaFieldNames(steps[source.index]?.outputSchema ?? null) : [];
  }

  const words = bindingWords(kind, t);
  /** What the binding fills: the Operation's own params, when they are known. */
  const targets = (operationParams ?? [])
    .filter((param) => param.gateOwned !== true)
    .map((param) => ({ value: param.name, label: param.name }));

  return (
    <details
      ref={root}
      className="disclosure"
      open={open || hasErrors}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      data-testid="procedure-step-plan"
    >
      <summary>
        {t(
          `用流程生成目标时：这一步是计划里的 ${ownKey}`,
          `In a goal made from the Procedure: this step is ${ownKey} of the plan`,
        )}
      </summary>
      <div className="disclosure-body">
        <div className="row-wrap">
          <Field
            id={`${id}-plan-key`}
            label={t('步骤名', 'Step key')}
            hint={t(
              `留空就是 ${`step-${index + 1}`}（按它在流程里的位置）。别的步骤按这个名字等它${kind === 'worker' ? '、取它的输出' : ''}，改名时它们跟着改。`,
              `Empty: ${`step-${index + 1}`} (its place in the Procedure). Other steps wait for it${kind === 'worker' ? ' and take its output' : ''} by this key, and follow a rename.`,
            )}
            error={keyError}
          >
            <input
              className="input input-mono"
              id={`${id}-plan-key`}
              value={step.stepKey}
              placeholder={`step-${index + 1}`}
              onFocus={() => setKeyAtFocus(ownKey)}
              onChange={(event) => onChange({ stepKey: event.target.value })}
              onBlur={() => {
                const trimmed = step.stepKey.trim();
                if (trimmed !== step.stepKey) onChange({ stepKey: trimmed });
                const now = trimmed || `step-${index + 1}`;
                // Only to a key no other step has: two steps never come to share what named one.
                if (keyAtFocus !== null && keyAtFocus !== now && !otherKeys.includes(now)) {
                  onKeyRenamed(keyAtFocus, now);
                }
                setKeyAtFocus(null);
              }}
              disabled={busy}
              aria-invalid={keyError !== null || undefined}
              aria-describedby={describedBy(`${id}-plan-key`, true, keyError !== null)}
              autoComplete="off"
              spellCheck={false}
              data-testid="procedure-step-plan-key"
            />
          </Field>
          {kind === 'approval' ? null : (
            <Field
              id={`${id}-attempts`}
              label={t('最多尝试次数', 'Attempts at most')}
              error={attemptsError}
            >
              <Select
                id={`${id}-attempts`}
                aria-label={t('最多尝试次数', 'Attempts at most')}
                className="select-fit"
                value={step.maxAttempts}
                onChange={(event) => onChange({ maxAttempts: event.target.value })}
                disabled={busy}
                invalid={attemptsError !== null}
                data-testid="procedure-step-attempts"
              >
                <option value="">
                  {t(`默认（${DEFAULT_ATTEMPTS} 次）`, `Default (${DEFAULT_ATTEMPTS})`)}
                </option>
                {step.maxAttempts !== '' && !attemptOptions.includes(step.maxAttempts) ? (
                  <option value={step.maxAttempts}>
                    {t(`${step.maxAttempts}（不允许）`, `${step.maxAttempts} (not allowed)`)}
                  </option>
                ) : null}
                {attemptOptions.map((n) => (
                  <option key={n} value={n}>
                    {t(`${n} 次`, n)}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>

        <fieldset className="stack-s fieldset-box" data-testid="procedure-step-depends">
          <legend className="text-small">{t('什么时候开始', 'When it starts')}</legend>
          <label className="choice-line text-small">
            <input
              type="radio"
              name={`${id}-depends`}
              checked={step.dependsOn === null}
              onChange={() => onChange({ dependsOn: null })}
              disabled={busy}
              data-testid="procedure-step-depends-default"
            />
            <span>
              {defaultDeps.length === 0
                ? t(
                    '按顺序：它前面没有步骤，最先开始',
                    'In order: no step before it, so it starts first',
                  )
                : t(
                    `按顺序：等${defaultWaitText(defaultDeps, t)}完成`,
                    `In order: once ${defaultWaitText(defaultDeps, t)} done`,
                  )}
            </span>
          </label>
          <label className="choice-line text-small">
            <input
              type="radio"
              name={`${id}-depends`}
              checked={step.dependsOn !== null}
              onChange={() => onChange({ dependsOn: defaultDeps })}
              disabled={busy}
              data-testid="procedure-step-depends-own"
            />
            <span>
              {t(
                '自己选要等的步骤：只等选中的，不再自动等上一步',
                'Choose the steps it waits for: only those, and the step before it is not added',
              )}
            </span>
          </label>
          {step.dependsOn !== null ? (
            <div className="stack-s">
              {otherKeys.length === 0 && staleDeps.length === 0 ? (
                <span className="text-3 text-small">
                  {t(
                    '没有别的步骤可等：目标一开始就轮到它。',
                    'No other step to wait for: its turn comes as the goal starts.',
                  )}
                </span>
              ) : (
                <div className="row-wrap">
                  {[...otherKeys, ...staleDeps].map((key) => {
                    const checked = step.dependsOn?.includes(key) ?? false;
                    // A step that waits for this one cannot be waited for: offered unticked,
                    // never; ticked (a cycle already), it can still be taken out.
                    const loops = waiters.has(key);
                    return (
                      <label key={key} className="choice-line text-small">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(event) => {
                            const current = step.dependsOn ?? [];
                            onChange({
                              dependsOn: event.target.checked
                                ? [...current, key]
                                : current.filter((dep) => dep !== key),
                            });
                          }}
                          disabled={busy || (loops && !checked)}
                          data-testid="procedure-step-depends-on"
                          data-dep-key={key}
                        />
                        <span>
                          <span className="mono">{key}</span>
                          {staleDeps.includes(key) ? (
                            <span className="text-3">
                              {t('（这个流程里没有这一步）', ' (no such step in this Procedure)')}
                            </span>
                          ) : (
                            <span className="text-3">{kindNote(others, key, t)}</span>
                          )}
                          {loops && !staleDeps.includes(key) ? (
                            <span className="text-3" data-testid="procedure-step-depends-loops">
                              {t(
                                '（它在等这一步，不能反过来等它）',
                                ' (it waits for this step, so this step cannot wait for it)',
                              )}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
              {step.dependsOn.length === 0 && otherKeys.length > 0 ? (
                <span className="text-3 text-small">
                  {t(
                    '一个都不选：目标一开始就轮到它。',
                    'None chosen: its turn comes as the goal starts.',
                  )}
                </span>
              ) : null}
            </div>
          ) : null}
          {cycleThrough.length > 0 ? (
            <p className="field-error" role="alert" data-testid="procedure-step-depends-cycle">
              {t(
                `这一步在等 ${cycleThrough.join('、')}，而它们又（直接或间接）在等这一步：互相等待会被发布拒绝。取消其中一个等待。`,
                `This step waits for ${cycleThrough.join(', ')}, which wait (directly or not) for this step: publishing refuses such a cycle. Take one of the waits out.`,
              )}
            </p>
          ) : null}
          {depsError !== null ? (
            <p className="field-error" role="alert">
              {depsError}
            </p>
          ) : null}
        </fieldset>

        {kind === 'worker' ? (
          <Field
            id={`${id}-input`}
            label={t('输入（JSON，可空）', 'Input (JSON, optional)')}
            hint={t(
              '交给 Worker 的参数里写定的部分；有输入绑定时必须是对象，绑定往它的字段里填值。不要写凭据的值：Worker 用的凭证由平台配置。',
              'The fixed part of what the Worker is given; with bindings it must be an object, whose fields they fill. Never a credential’s value: the credentials Workers use are configured on the platform.',
            )}
            error={inputError}
          >
            <Textarea
              className="input-mono"
              id={`${id}-input`}
              aria-label={t('输入', 'Input')}
              value={step.inputText}
              onChange={(event) => onChange({ inputText: event.target.value })}
              minRows={3}
              spellCheck={false}
              disabled={busy}
              invalid={inputError !== null}
              aria-describedby={describedBy(`${id}-input`, true, inputError !== null)}
              data-testid="procedure-step-input"
            />
          </Field>
        ) : null}

        {kind === 'approval' ? null : (
          <fieldset className="stack-s fieldset-box" data-testid="procedure-step-bindings">
            <legend className="text-small">{words.legend}</legend>
            <span className="text-small text-3">{words.explanation}</span>
            {step.bindings.map((binding, at) => {
              const n = at + 1;
              const rowError = messages(errors, `${prefix}.bindings.${at}`, t);
              const source = binding.from;
              const fromStep = source !== '' && source !== PROCEDURE_PARAMS_SOURCE;
              const staleSource = fromStep && !sources.includes(source);
              // It waits for this one only because it stands later and names nothing itself.
              const standsLater = others.some(
                (other) =>
                  other.key === source &&
                  other.index > index &&
                  steps[other.index]?.dependsOn === null,
              );
              // UX P2-2 on #738: a source this step does not wait for is said in the form's own
              // words, with the wait one click away — unless waiting for it would be a cycle.
              const unwaited = fromStep && !staleSource && !ownDeps.includes(source);
              const issue = unwaited
                ? waiters.has(source)
                  ? standsLater
                    ? t(
                        `步骤 ${source} 排在这一步后面，还没有输出可取：把它移到这一步前面，或者换一个来源。`,
                        `${source} comes after this step, so there is no output to take yet: move it before this step, or choose another source.`,
                      )
                    : t(
                        `步骤 ${source} 在等这一步，这一步拿不到它的输出：换一个来源。`,
                        `${source} waits for this step, so this step cannot take its output: choose another source.`,
                      )
                  : t(
                      `这一步不等步骤 ${source} 完成，拿不到它的输出：在「什么时候开始」里也等它。`,
                      `This step does not wait for ${source}, so it cannot take its output: have it wait for ${source} under “When it starts”.`,
                    )
                : place !== undefined && source !== '' && binding.path.trim() !== ''
                  ? procedureBindingIssue(
                      { to: binding.to.trim(), from: source, path: binding.path.trim() },
                      place,
                      workers,
                      context.parameters,
                      t,
                    )
                  : null;
              const fieldId = `${id}-binding-${binding.uid}`;
              return (
                <div
                  className="stack-s procedure-binding"
                  key={binding.uid}
                  data-testid="procedure-step-binding"
                  data-binding={binding.uid}
                >
                  {/* UX P2-1 on #738: each control labelled, read as a sentence — 来源 → 取值 →
                   *  填到输入字段. */}
                  <div className="row-wrap procedure-binding-row">
                    <Field id={`${fieldId}-from`} label={t('来源', 'Source')}>
                      <Select
                        id={`${fieldId}-from`}
                        aria-label={t(`第 ${n} 个绑定的来源`, `Binding ${n}: source`)}
                        className="select-fit"
                        value={source}
                        onChange={(event) => updateBinding(at, { from: event.target.value })}
                        disabled={busy}
                        data-testid="procedure-step-binding-from"
                      >
                        <option value="">{t('选来源…', 'Choose a source…')}</option>
                        <option value={PROCEDURE_PARAMS_SOURCE}>
                          {t('启动参数', 'The parameters')}
                        </option>
                        {sources.map((key) => (
                          <option
                            key={key}
                            value={key}
                            disabled={waiters.has(key) && key !== source}
                          >
                            {waiters.has(key)
                              ? t(
                                  `步骤 ${key} 的输出（它在等这一步）`,
                                  `Output of ${key} (it waits for this step)`,
                                )
                              : t(`步骤 ${key} 的输出`, `Output of ${key}`)}
                          </option>
                        ))}
                        {staleSource ? (
                          <option value={source}>
                            {otherKeys.includes(source)
                              ? t(
                                  `步骤 ${source}（不是 Worker 步骤，没有输出）`,
                                  `${source} (not a Worker step: it has no output)`,
                                )
                              : t(
                                  `步骤 ${source}（这个流程里没有）`,
                                  `${source} (not in this Procedure)`,
                                )}
                          </option>
                        ) : null}
                      </Select>
                    </Field>
                    <Field id={`${fieldId}-path`} label={t('取值', 'Value')}>
                      <Combobox
                        id={`${fieldId}-path`}
                        aria-label={t(`第 ${n} 个绑定取哪个值`, `Binding ${n}: path`)}
                        options={pathChoices(source).map((name) => ({ value: name, label: name }))}
                        value={binding.path}
                        onChange={(path) => updateBinding(at, { path })}
                        allowFreeEntry
                        mono
                        disabled={busy}
                        placeholder={t('取值路径，如 site', 'Path, e.g. site')}
                        emptyText={t(
                          '来源没有声明字段：直接写路径。',
                          'The source declares no fields: type the path.',
                        )}
                        testId="procedure-step-binding-path"
                      />
                    </Field>
                    {/* UX P3-6 on #738: the arrow wraps with the field it points to. */}
                    <div className="procedure-binding-to">
                      <span className="text-3" aria-hidden>
                        →
                      </span>
                      <Field id={`${fieldId}-to`} label={words.into}>
                        {targets.length > 0 ? (
                          <Combobox
                            id={`${fieldId}-to`}
                            aria-label={words.intoNth(n)}
                            options={targets}
                            value={binding.to}
                            onChange={(to) => updateBinding(at, { to })}
                            allowFreeEntry
                            mono
                            disabled={busy}
                            invalid={rowError !== null}
                            placeholder={t('选一个参数', 'Choose a param')}
                            emptyText={t(
                              '动作没有声明这个参数。',
                              'The action declares no such param.',
                            )}
                            testId="procedure-step-binding-to"
                          />
                        ) : (
                          <input
                            id={`${fieldId}-to`}
                            className="input input-mono"
                            aria-label={words.intoNth(n)}
                            placeholder={t('target.host 这样的字段', 'e.g. target.host')}
                            value={binding.to}
                            onChange={(event) => updateBinding(at, { to: event.target.value })}
                            disabled={busy}
                            aria-invalid={rowError !== null || undefined}
                            data-testid="procedure-step-binding-to"
                          />
                        )}
                      </Field>
                    </div>
                    <Button
                      variant="ghost"
                      size="s"
                      disabled={busy}
                      onClick={() => {
                        // The next binding's source, or 添加绑定 when it was the last.
                        const next = step.bindings[at + 1]?.uid;
                        focusAfterRender(() =>
                          next !== undefined
                            ? byData(
                                root.current,
                                '[data-binding]',
                                'binding',
                                next,
                              )?.querySelector('select')
                            : find('[data-testid="procedure-step-add-binding"]'),
                        );
                        onChange({ bindings: step.bindings.filter((_, i) => i !== at) });
                      }}
                      aria-label={t(`移除第 ${n} 个绑定`, `Remove binding ${n}`)}
                    >
                      {t('移除', 'Remove')}
                    </Button>
                  </div>
                  {rowError !== null ? (
                    <p className="field-error" role="alert">
                      {rowError}
                    </p>
                  ) : issue !== null ? (
                    <div className="row-wrap">
                      <span
                        className="text-small text-warn"
                        data-testid="procedure-step-binding-issue"
                      >
                        {issue}
                      </span>
                      {unwaited && !waiters.has(source) ? (
                        <Button
                          variant="secondary"
                          size="s"
                          disabled={busy}
                          onClick={() => {
                            // The button goes once the step waits for it: focus the box now ticked.
                            focusAfterRender(() =>
                              byData(
                                root.current,
                                '[data-testid="procedure-step-depends-on"]',
                                'depKey',
                                source,
                              ),
                            );
                            onChange({ dependsOn: [...ownDeps, source] });
                          }}
                          data-testid="procedure-step-binding-wait"
                        >
                          {t(`也等 ${source}`, `Also wait for ${source}`)}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
            {bindingsError !== '' ? (
              <p className="field-error" role="alert">
                {bindingsError}
              </p>
            ) : null}
            <div>
              {/* ux-lint-allow-disabled: the hint beside it says the step has the most bindings. */}
              <Button
                variant="secondary"
                size="s"
                disabled={busy || step.bindings.length >= MAX_STEP_BINDINGS}
                onClick={() => onChange({ bindings: [...step.bindings, newProcedureBinding()] })}
                data-testid="procedure-step-add-binding"
              >
                {t('添加绑定', 'Add binding')}
              </Button>
              {step.bindings.length >= MAX_STEP_BINDINGS ? (
                <span className="text-small text-3">
                  {t(
                    `一步最多 ${MAX_STEP_BINDINGS} 个绑定。`,
                    `A step has at most ${MAX_STEP_BINDINGS} bindings.`,
                  )}
                </span>
              ) : null}
            </div>
          </fieldset>
        )}

        {kind !== 'worker' ? null : step.outputSchema !== null ? (
          <>
            <SchemaFieldsEditor
              id={`${id}-output`}
              legend={t('输出约定', 'Output contract')}
              explanation={t(
                'Worker 交回结果时要带上符合这份约定的 output；后面的步骤只能绑定声明过的输出。',
                'The Worker’s result carries an output that meets this contract; later steps bind only a declared output.',
              )}
              draft={step.outputSchema}
              errors={errorsUnder(errors, `${prefix}.outputSchema`)}
              busy={busy}
              descriptionPlaceholder={t('这个字段是什么（可空）', 'What this field is (optional)')}
              onChange={(outputSchema) => onChange({ outputSchema })}
              onRemove={() => {
                focusAfterRender(() => find('[data-testid="procedure-step-add-output"]'));
                onChange({ outputSchema: null, deliverable: undefined });
              }}
              removeLabel={t('去掉输出约定', 'Drop the output contract')}
              testId="procedure-step-output"
            />
            <StepDeliverableField
              id={`${id}-deliverable`}
              step={step}
              error={messages(errors, `${prefix}.deliverable`, t)}
              busy={busy}
              onChange={(field) => onChange({ deliverable: field === '' ? undefined : { field } })}
            />
            {workerOutputSchema !== undefined &&
            !schemaDraftMatches(step.outputSchema, workerOutputSchema) ? (
              <div className="row-wrap" data-testid="procedure-step-output-differs">
                <span className="text-small text-3">
                  {t(
                    `这一步的输出约定和所选 Worker 版本 v${step.version} 声明的不同：这一步的输出按这里的约定检查，Worker 照它自己的约定交回的输出可能通不过。`,
                    `This step’s output contract differs from the one Worker version v${step.version} declares: the step’s output is checked against the contract here, so output the Worker returns under its own contract may not pass.`,
                  )}
                </span>
                <Button
                  variant="secondary"
                  size="s"
                  disabled={busy}
                  onClick={() => {
                    focusAfterRender(() => find('[data-testid="procedure-step-output-add-field"]'));
                    onChange({ outputSchema: schemaDraftFrom(workerOutputSchema) });
                  }}
                  data-testid="procedure-step-use-worker-output"
                >
                  {t(`改用 v${step.version} 的约定`, `Use v${step.version}’s contract`)}
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <div className="row-wrap">
            <Button
              variant="secondary"
              size="s"
              disabled={busy}
              onClick={() => {
                focusAfterRender(() => find('[data-testid="procedure-step-output-add-field"]'));
                onChange({ outputSchema: emptySchemaDraft() });
              }}
              data-testid="procedure-step-add-output"
            >
              {t('添加输出约定', 'Add an output contract')}
            </Button>
            {workerOutputSchema !== undefined ? (
              <>
                <Button
                  variant="secondary"
                  size="s"
                  disabled={busy}
                  onClick={() => {
                    focusAfterRender(() => find('[data-testid="procedure-step-output-add-field"]'));
                    onChange({ outputSchema: schemaDraftFrom(workerOutputSchema) });
                  }}
                  data-testid="procedure-step-adopt-output"
                >
                  {t('沿用 Worker 的输出约定', 'Adopt the Worker’s output contract')}
                </Button>
                <span className="text-small text-3">
                  {t(
                    '这个 Worker 声明了输出约定：沿用后这一步的输出按它检查，后面的步骤可以绑定它的输出。',
                    'This Worker declares an output contract: adopted, the step’s output is checked against it and later steps can bind to it.',
                  )}
                </span>
              </>
            ) : null}
          </div>
        )}
        {Object.keys(step.kept).length > 0 ? (
          <p className="text-small text-3" data-testid="procedure-step-kept">
            {t(
              `这一步还写了 ${Object.keys(step.kept).join('、')}，表单不能改，会原样保留；要改到 JSON 视图里改。`,
              `The step also says ${Object.keys(step.kept).join(', ')}, which the form cannot change and keeps as it is; edit it in the JSON view.`,
            )}
          </p>
        ) : null}
      </div>
    </details>
  );
}

/** What a step's bindings are called: they fill a Worker's input, or an action's params. */
function bindingWords(kind: PlanStepKind, t: Translate) {
  return kind === 'operation'
    ? {
        legend: t('从别处取的参数', 'Params taken from elsewhere'),
        explanation: t(
          '不写定的参数：取自启动参数，提目标时就填好；或取自一个要等的 Worker 步骤交回的输出，轮到这一步时才填。',
          'Params that are not fixed: from the parameters, filled when the goal is proposed; or from the output of a Worker step it waits for, filled when this step’s turn comes.',
        ),
        into: t('填到参数', 'Into param'),
        intoNth: (n: number) =>
          t(`第 ${n} 个绑定填到动作的哪个参数`, `Binding ${n}: param of the action`),
      }
    : {
        legend: t('输入绑定', 'Input bindings'),
        explanation: t(
          '运行时往输入的某个字段填值：取自启动参数，或取自一个要等的步骤交回的输出。',
          'Fill a field of the input when it runs: from the parameters, or from the output of a step it waits for.',
        ),
        into: t('填到输入字段', 'Into input field'),
        intoNth: (n: number) => t(`第 ${n} 个绑定填到输入的哪个字段`, `Binding ${n}: input field`),
      };
}

/** 「（检查点）」 beside the key of a step that is not a Worker's, in the list of what to wait for. */
function kindNote(
  steps: readonly { readonly key: string; readonly kind: PlanStepKind }[],
  key: string,
  t: Translate,
): string | null {
  switch (steps.find((step) => step.key === key)?.kind) {
    case 'operation':
      return t('（动作）', ' (action)');
    case 'approval':
      return t('（检查点）', ' (checkpoint)');
    default:
      return null;
  }
}

/** A3: which field of the step's output is the text the goal hands its requester — one the output
 *  contract above declares as a required text. Nothing to say while it declares none. */
function StepDeliverableField({
  id,
  step,
  error,
  busy,
  onChange,
}: {
  readonly id: string;
  readonly step: ProcedureStepForm;
  readonly error: string | null;
  readonly busy: boolean;
  readonly onChange: (field: string) => void;
}) {
  const t = useT();
  const named = step.deliverable as { readonly field?: unknown } | undefined;
  const chosen = typeof named?.field === 'string' ? named.field : '';
  const allowed = stepDeliverableFields(step);
  const fields = chosen === '' || allowed.includes(chosen) ? allowed : [...allowed, chosen];
  if (fields.length === 0 && error === null) return null;
  const problem = error ?? stepDeliverableProblem(step, t);
  const tip = infoTip('goalDeliverable', t);
  return (
    <Field
      id={id}
      label={t('交付物', 'Deliverable')}
      info={tip.text}
      infoTopic={tip.topic}
      hint={t(
        '选了的话，用这个流程做的目标把这个字段显示在目标页顶部。一个流程只能有一步选。',
        'When picked, a goal made from this Procedure shows this field at the top of its page. One step of a Procedure may name it.',
      )}
      error={problem}
    >
      <Select
        id={id}
        aria-label={t('交付物', 'Deliverable')}
        className="select-fit"
        value={chosen}
        disabled={busy}
        aria-invalid={problem !== null ? true : undefined}
        aria-describedby={describedBy(id, true, problem !== null)}
        onChange={(event) => onChange(event.target.value)}
        data-testid="procedure-step-deliverable"
      >
        <option value="">{t('这一步没有', 'Not this step')}</option>
        {fields.map((field) => (
          <option key={field} value={field}>
            {visibleText(field)}
          </option>
        ))}
      </Select>
    </Field>
  );
}

const CHECK_KIND_LABEL: Readonly<Record<ProcedureCheckKind, readonly [string, string]>> = {
  none: ['请求人看着上面的说明确认', 'The requester confirms the description above'],
  observe_predicate: ['平台观察一个门动作的结果', 'The platform observes a gate’s action'],
  observe_absent: [
    '平台在门上确认要查的东西不存在',
    'The platform confirms on a gate that the thing is not there',
  ],
  fact_predicate: ['平台判定图里的一条事实', 'The platform judges a Fact of the graph'],
  json: ['表单认不出的检查（JSON）', 'A check the form cannot read (JSON)'],
};

export function VerifyCheckFields({
  http,
  index,
  step,
  wire,
  gatekeepers,
  errors,
  busy,
  onChange,
  onParamProblems,
}: {
  readonly http: CapabilityCaller;
  readonly index: number;
  readonly step: ProcedureStepForm;
  /** The step as it is sent — its `check`, when it parses, is said as a sentence. */
  readonly wire: Record<string, unknown>;
  readonly gatekeepers?: readonly GatekeeperListRow[];
  readonly errors: FieldErrors;
  readonly busy: boolean;
  readonly onChange: (patch: Partial<ProcedureStepForm>) => void;
  /** #1296 UX P2-1: the check's params fields that cannot be sent as they are (legacy 775) — the
   *  form refuses to submit while there is any. */
  readonly onParamProblems?: (problems: Readonly<Record<string, ParamProblem>>) => void;
}) {
  const t = useT();
  const prefix = `steps.${index}.check`;
  const id = `procedure-step-${step.key}-check`;
  const kinds: readonly ProcedureCheckKind[] =
    step.checkKind === 'json'
      ? ['none', 'observe_predicate', 'observe_absent', 'fact_predicate', 'json']
      : ['none', 'observe_predicate', 'observe_absent', 'fact_predicate'];
  const parsed = GoalPlatformCheckSchema.safeParse(wire.check);
  const gateNames = new Map((gatekeepers ?? []).map((row) => [row.id, row.name]));
  const objectNames = useObjectLabels(
    http,
    parsed.success && parsed.data.kind === 'fact_predicate'
      ? factCheckObjectIds(parsed.data.fact)
      : [],
  );
  // S11 「门确认不存在」 B: what the chosen Operation's "not there" rests on — its declared
  // answers and who confirmed them. Only for a gate from the directory: a half-typed id would be a
  // 400 per keystroke.
  const absenceCheck =
    step.checkKind === 'observe_absent' &&
    gateNames.has(step.checkGatekeeperId.trim()) &&
    step.checkOperation.trim() !== ''
      ? { gatekeeperId: step.checkGatekeeperId.trim(), operation: step.checkOperation.trim() }
      : null;
  const absenceOperations = useAbsenceOperations(http, absenceCheck ? [absenceCheck] : []);
  const keyError = messages(errors, `${prefix}.key`, t);
  // What no field below shows: the check's own (its JSON, or a whole-check problem).
  const shown = [
    'key',
    'check.gatekeeperId',
    'check.operation',
    'check.params',
    'check.expect',
    'fact',
  ];
  const rest = errorsUnder(errors, prefix).filter(
    (error) =>
      step.checkKind === 'json' ||
      !shown.some((path) => error.path === path || error.path.startsWith(`${path}.`)),
  );
  return (
    <div className="stack-s" data-testid="procedure-step-check">
      <Field
        id={`${id}-kind`}
        label={t('用流程生成目标时，谁来检查这一步', 'In a goal made from it, who checks this')}
      >
        <Select
          id={`${id}-kind`}
          aria-label={t('谁来检查这一步', 'Who checks this step')}
          value={step.checkKind}
          onChange={(event) => {
            const checkKind = event.target.value as ProcedureCheckKind;
            onChange({
              checkKind,
              // A platform check is listed among the goal's checks by its key; start from one.
              ...(checkKind !== 'none' && step.checkKey === ''
                ? { checkKey: `check-${index + 1}` }
                : {}),
            });
          }}
          disabled={busy}
          data-testid="procedure-step-check-kind"
        >
          {kinds.map((kind) => (
            <option key={kind} value={kind}>
              {t(CHECK_KIND_LABEL[kind][0], CHECK_KIND_LABEL[kind][1])}
            </option>
          ))}
        </Select>
      </Field>
      {step.checkKind === 'observe_predicate' ||
      step.checkKind === 'observe_absent' ||
      step.checkKind === 'fact_predicate' ? (
        <Field
          id={`${id}-key`}
          label={t('检查名', 'Check key')}
          required
          hint={t('目标的验收检查里按这个名字列出。', 'The goal lists the check by this key.')}
          error={keyError}
        >
          <input
            className="input input-mono"
            id={`${id}-key`}
            value={step.checkKey}
            onChange={(event) => onChange({ checkKey: event.target.value })}
            disabled={busy}
            aria-invalid={keyError !== null || undefined}
            aria-describedby={describedBy(`${id}-key`, true, keyError !== null)}
            data-testid="procedure-step-check-key"
          />
        </Field>
      ) : null}
      {step.checkKind === 'observe_predicate' || step.checkKind === 'fact_predicate' ? (
        <Field
          id={`${id}-intent`}
          label={t('开工前的要求', 'Before the work')}
          hint={t(
            `${checkIntentMeaning(step.checkIntent, t)}。目标第一步开始前平台先看一次，不是这样目标就停下来等请求人决定。`,
            `It ${checkIntentMeaning(step.checkIntent, t)}. Before the goal’s first step the platform looks once; if it is not so, the goal pauses for its requester.`,
          )}
        >
          <Select
            id={`${id}-intent`}
            aria-label={t('开工前的要求', 'Before the work')}
            value={step.checkIntent}
            onChange={(event) =>
              onChange({ checkIntent: event.target.value as AcceptanceCheckIntent })
            }
            disabled={busy}
            data-testid="procedure-step-check-intent"
          >
            {ACCEPTANCE_CHECK_INTENT_VALUES.map((intent) => (
              <option key={intent} value={intent}>
                {checkIntentLabel(intent, t)}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {step.checkKind === 'observe_predicate' || step.checkKind === 'observe_absent' ? (
        <>
          <OperationStepFields
            http={http}
            prefix={id}
            gatekeeperId={step.checkGatekeeperId}
            operationName={step.checkOperation}
            testPrefix="procedure-step-check"
            gateLabel={t('观察哪个门', 'The gate observed')}
            gatekeepers={gatekeepers}
            busy={busy}
            gateError={messages(errors, `${prefix}.check.gatekeeperId`, t)}
            operationError={messages(errors, `${prefix}.check.operation`, t)}
            absence={step.checkKind === 'observe_absent'}
            renderParams={(params) => (
              <OperationParamsField
                // The fields start from the JSON once: again for another Operation, and once its
                // params are known.
                key={`${step.checkGatekeeperId}\u0000${step.checkOperation}\u0000${params !== undefined}`}
                id={`${id}-params`}
                testPrefix="procedure-step-check-params"
                params={params}
                text={step.checkParamsText}
                // #780 UX P3-2: what the confirm card tells the requester, told first to whoever
                // writes the params (B-c: the platform looks before the work, so wrong params pause).
                hint={
                  step.checkKind === 'observe_absent'
                    ? t(
                        '参数要正好指向目标要删掉的那个东西。目标第一步开始前，平台会用同样的参数先看一次；写错、指向一个本来就没有的东西时，目标会暂停，等请求人改参数或取消。',
                        'The params must name exactly the thing the goal removes. Before the goal’s first step the platform makes the same call first; params that name something that was never there pause the goal until the requester fixes them or cancels.',
                      )
                    : undefined
                }
                errors={errorsUnder(errors, `${prefix}.check.params`)}
                busy={busy}
                onChange={(checkParamsText) => onChange({ checkParamsText })}
                onProblems={(problems) => onParamProblems?.(problems)}
              />
            )}
            onChange={(patch) =>
              onChange({
                ...(patch.gatekeeperId !== undefined
                  ? { checkGatekeeperId: patch.gatekeeperId }
                  : {}),
                ...(patch.operationName !== undefined
                  ? { checkOperation: patch.operationName }
                  : {}),
              })
            }
          />
          {step.checkKind === 'observe_predicate' ? (
            <PredicateEditor
              id={`${id}-expect`}
              legend={t('结果要满足', 'The result must satisfy')}
              draft={step.checkExpect}
              errors={errorsUnder(errors, `${prefix}.check.expect`)}
              busy={busy}
              onChange={(checkExpect) => onChange({ checkExpect })}
              testId="procedure-step-check-expect"
            />
          ) : absenceCheck ? (
            <AbsenceBasis
              http={http}
              operation={absenceOperations.get(absenceOperationKey(absenceCheck))}
            />
          ) : null}
        </>
      ) : null}
      {step.checkKind === 'fact_predicate' ? (
        <FactCheckEditor
          http={http}
          id={`${id}-fact`}
          draft={step.checkFact}
          errors={errorsUnder(errors, `${prefix}.fact`)}
          busy={busy}
          onChange={(checkFact) => onChange({ checkFact })}
          testId="procedure-step-check-fact"
        />
      ) : null}
      {step.checkKind === 'json' ? (
        <Textarea
          className="input-mono"
          aria-label={t('检查（JSON）', 'The check (JSON)')}
          value={step.checkJsonText}
          onChange={(event) => onChange({ checkJsonText: event.target.value })}
          minRows={4}
          spellCheck={false}
          disabled={busy}
          invalid={rest.length > 0}
          data-testid="procedure-step-check-json"
        />
      ) : null}
      {parsed.success ? (
        <span className="text-small" data-testid="procedure-step-check-sentence">
          {t('平台会检查：', 'The platform checks: ')}
          {planCheckSentence(parsed.data, gateNames, t, objectNames)}
        </span>
      ) : null}
      {rest.length > 0 ? (
        <div className="field-error stack-s" role="alert" data-testid="procedure-step-check-errors">
          <ul className="stack-s">
            {rest.map((error) => (
              <li key={error.path}>
                {error.path === '' ? null : <span className="mono">{error.path}：</span>}
                {error.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
