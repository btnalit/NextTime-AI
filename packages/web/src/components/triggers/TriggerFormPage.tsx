import type {
  ProcedureSummaryWire,
  TriggerDetailWire,
  TriggerSchedule,
  TriggerSchedulePreviewWire,
  TriggerWire,
} from '@nexttime/shared';
import {
  type FormEvent,
  type InputHTMLAttributes,
  useEffect,
  useId,
  useMemo,
  useState,
} from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapability, useCapabilityList } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { cn } from '../../lib/cn.js';
import { describeError } from '../../lib/errors.js';
import { HttpError } from '../../lib/http-client.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { hrefs } from '../../lib/router.js';
import {
  type ProcedureChoice,
  type TriggerFormField,
  type TriggerFormProblem,
  type TriggerFormValues,
  fieldOfTriggerProblem,
  newTriggerForm,
  parametersTemplate,
  procedureChoices,
  procedureNoPlanLabel,
  procedureParameterFields,
  readTriggerForm,
  triggerChange,
  triggerFormFrom,
  triggerFormProblem,
} from '../../lib/trigger-form.js';
import {
  CRON_PRESETS,
  browserTimeZone,
  cronInWords,
  formatInZone,
  knownTimeZones,
  scheduleProblemText,
  triggerErrors,
} from '../../lib/triggers.js';
import { Button } from '../kit/button.js';
import { EmptyState } from '../kit/empty-state.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { ErrorDetails } from '../kit/error-details.js';
import { useFieldDescribedBy } from '../kit/field-description.js';
import { Field } from '../kit/field.js';
import { Notice } from '../kit/notice.js';
import { PageHeader } from '../kit/page-header.js';
import { FormCard, FormCardSection } from '../kit/section.js';
import { Select } from '../kit/select.js';
import { SkeletonRows } from '../kit/skeleton.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Textarea } from '../kit/textarea.js';
import { useTriggerReader } from './useTriggerReader.js';

export interface TriggerFormPageProps {
  readonly http: CapabilityCaller;
  /** Changes this scheduled task; absent: makes a new one. */
  readonly triggerId?: string;
  /** Saved: the scheduled task as it now is (the page opens it). */
  readonly onSaved: (trigger: TriggerWire) => void;
}

/** How long typing in the schedule waits before it is previewed. */
const PREVIEW_DELAY_MS = 400;
const PREVIEW_COUNT = 5;
/** The 常用时间 option that keeps what was typed. */
const CUSTOM = '';

/**
 * components/triggers/TriggerFormPage (S11 TR2b, C-006): 新建定时任务 and 修改定时任务 — the whole
 * definition a person confirms as one (I-T4): its name, the published Procedure it runs and that
 * Procedure's parameters, its schedule (a cron expression in a time zone, until an optional end;
 * or one time), whether each run may only observe, each run's budget and how many failures in a
 * row pause it. The schedule is previewed as it is typed (`preview_trigger_schedule`: the kernel
 * reads cron and time zones, never the browser); saving makes it active at once (`create_trigger`)
 * or makes a new revision of it (`update_trigger`, only the fields that changed, each whole).
 *
 * Offered to a builder or a workspace owner (a Procedure scheduled task needs builder or above;
 * the 「一段话」 kind, for a member, comes with TR3b). A change is its creator's alone.
 */
export function TriggerFormPage({ http, triggerId, onSaved }: TriggerFormPageProps) {
  const t = useT();
  const can = useRoleCan(http);
  const canOpen = useCanOpen();
  const reader = useTriggerReader(http);
  const editing = triggerId !== undefined;
  const detail = useCapability<TriggerDetailWire>(
    http,
    'get_trigger',
    { triggerId: triggerId ?? '' },
    { enabled: editing && can('get_trigger') === true },
  );
  // A change refused because the scheduled task moved on: said above the form, which then shows
  // it as it now is.
  const [stale, setStale] = useState(false);

  const listHref = canOpen(hrefs.triggers()) !== false ? hrefs.triggers() : undefined;
  const trigger = detail.state.status === 'ready' ? detail.state.data : null;
  const detailHref =
    triggerId !== undefined && canOpen(hrefs.trigger(triggerId)) !== false
      ? hrefs.trigger(triggerId)
      : undefined;
  const breadcrumb = [
    ...breadcrumbFor('tasks', t),
    { label: t('定时任务', 'Scheduled tasks'), href: listHref },
    ...(trigger !== null ? [{ label: trigger.name, href: detailHref }] : []),
  ];
  const title = editing
    ? t('修改定时任务', 'Change scheduled task')
    : t('新建定时任务', 'New scheduled task');
  const header = (
    <PageHeader
      breadcrumb={breadcrumb}
      title={title}
      description={
        editing
          ? t(
              '保存后是它的一个新版本，由你确认生效；已经发起的运行仍按它发起时的版本。',
              'Saving makes a new revision of it, confirmed by you; a run already started keeps the revision it started under.',
            )
          : t(
              '保存后立即生效：到点以你的名义从选定的流程建目标，每次在预算内运行，结果写回它自己的对话。',
              'It is active once saved: at its times it starts a goal from the chosen Procedure in your name, within its budget, and reports back to its own conversation.',
            )
      }
    />
  );
  const backTo = (
    <Button variant="secondary" asChild>
      <a href={detailHref ?? listHref ?? hrefs.tasks()}>{t('返回', 'Back')}</a>
    </Button>
  );

  if (!editing) {
    if (reader.principalId === null) {
      return (
        <div className="page trigger-form-page">
          {header}
          <SkeletonRows count={6} label="Loading" testId="trigger-form-loading" />
        </div>
      );
    }
    if (can('create_trigger') === false || !reader.mayRunProcedures) {
      return (
        <div className="page trigger-form-page">
          {header}
          <EmptyState
            title={t('你还不能建定时任务', 'You cannot make a scheduled task yet')}
            body={t(
              '定时任务按时间表从已发布的流程建目标，要有构建者或工作区所有者的角色。',
              'A scheduled task starts a goal from a published Procedure on a schedule; it takes the builder or workspace owner role.',
            )}
            action={backTo}
            testId="trigger-form-forbidden"
          />
        </div>
      );
    }
    return (
      <div className="page trigger-form-page">
        {header}
        <TriggerForm http={http} trigger={null} onSaved={onSaved} onStale={() => undefined} />
      </div>
    );
  }

  if (detail.state.status === 'loading') {
    return (
      <div className="page trigger-form-page">
        {header}
        <SkeletonRows
          count={6}
          label={t('正在加载定时任务…', 'Loading scheduled task')}
          testId="trigger-form-loading"
        />
      </div>
    );
  }
  if (detail.state.status === 'error') {
    const notFound = describeError(detail.state.error).code === 'not_found';
    return (
      <div className="page trigger-form-page">
        {header}
        {notFound ? (
          <EmptyState
            title={t('找不到这个定时任务', 'Scheduled task not found')}
            body={t('它不存在，或者你看不到它。', 'It does not exist, or you may not see it.')}
            action={backTo}
            testId="trigger-form-not-found"
          />
        ) : (
          <ErrorBanner
            error={detail.state.error}
            title={t('无法加载定时任务', 'Could not load the scheduled task')}
            onRetry={() => void detail.reload()}
          />
        )}
      </div>
    );
  }
  if (trigger === null) return null;
  const live = trigger.status === 'active' || trigger.status === 'paused';
  const mine = reader.principalId !== null && reader.principalId === trigger.createdBy;
  if (!live || !mine || can('update_trigger') === false) {
    return (
      <div className="page trigger-form-page">
        {header}
        <EmptyState
          title={t('这个定时任务不能在这里修改', 'This scheduled task cannot be changed here')}
          body={
            !live
              ? t(
                  '它已经结束、删除或还在等确认，不能再改。',
                  'It has ended, was deleted or still waits for confirmation, so it cannot change.',
                )
              : t('只有它的创建人能修改它。', 'Only its creator can change it.')
          }
          action={backTo}
          testId="trigger-form-not-editable"
        />
      </div>
    );
  }
  return (
    <div className="page trigger-form-page">
      {header}
      {stale ? (
        <Notice tone="warn" testId="trigger-form-stale">
          {t(
            '这个定时任务在你打开之后被改过了，你的改动没有保存。下面已经换成它现在的内容，请再改一次。',
            'This scheduled task was changed after you opened it, so your change was not saved. The form now shows it as it is; make your change again.',
          )}
        </Notice>
      ) : null}
      <TriggerForm
        // A new revision is a new form: what it shows is the revision in force.
        key={trigger.revision}
        http={http}
        trigger={trigger}
        onSaved={onSaved}
        onStale={() => {
          setStale(true);
          void detail.reload();
        }}
      />
    </div>
  );
}

/** A text input inside a kit `Field` — the `.input` control the kit Field's siblings render, with
 *  the Field's hint and error ids on `aria-describedby` (kit has no input primitive yet). */
function Input({
  invalid,
  mono,
  className,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & {
  readonly invalid?: boolean;
  readonly mono?: boolean;
}) {
  const described = useFieldDescribedBy(rest.id, rest['aria-describedby']);
  return (
    <input
      className={cn('input', mono && 'input-mono', className)}
      aria-invalid={invalid || undefined}
      {...rest}
      aria-describedby={described}
    />
  );
}

/** `value`, once it has stayed the same for `delay` ms (compared as JSON). */
function useSettled<T>(value: T, delay: number): T {
  const key = JSON.stringify(value);
  const [settled, setSettled] = useState<{ key: string; value: T }>({ key, value });
  useEffect(() => {
    if (key === settled.key) return;
    const timer = setTimeout(() => setSettled({ key, value }), delay);
    return () => clearTimeout(timer);
  }, [key, value, delay, settled.key]);
  return settled.value;
}

type Errors = Partial<Record<TriggerFormField, string>>;

function TriggerForm({
  http,
  trigger,
  onSaved,
  onStale,
}: {
  readonly http: CapabilityCaller;
  readonly trigger: TriggerWire | null;
  readonly onSaved: (trigger: TriggerWire) => void;
  readonly onStale: () => void;
}) {
  const t = useT();
  const can = useRoleCan(http);
  const id = useId();
  const [values, setValues] = useState<TriggerFormValues>(() =>
    trigger !== null ? triggerFormFrom(trigger) : newTriggerForm(browserTimeZone()),
  );
  const [moveToLatest, setMoveToLatest] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverErrors, setServerErrors] = useState<Errors>({});
  const [formProblems, setFormProblems] = useState<readonly TriggerFormProblem[]>([]);
  const [error, setError] = useState<unknown | null>(null);
  const [nothingToSave, setNothingToSave] = useState(false);

  const promptAction = trigger?.action.kind === 'prompt' ? trigger.action : null;
  const pinned = trigger?.action.kind === 'procedure' ? trigger.action : null;

  const procedures = useCapabilityList<ProcedureSummaryWire>(
    http,
    'list_procedures',
    {},
    {
      enabled: promptAction === null && can('list_procedures') === true,
      autoLoadAll: true,
    },
  );
  const choices = useMemo(() => {
    const listed =
      procedures.state.status === 'ready' ? procedureChoices(procedures.state.data.items) : [];
    // The Procedure it runs now stays a choice even when no longer published (then it is
    // paused, and changing anything else keeps that version, which the kernel refuses).
    if (pinned !== null && !listed.some((choice) => choice.id === pinned.procedureId)) {
      return [
        {
          id: pinned.procedureId,
          name: pinned.procedureName,
          version: pinned.version,
          parameters: null,
          noPlan: null,
        } satisfies ProcedureChoice,
        ...listed,
      ];
    }
    return listed;
  }, [procedures.state, pinned]);
  const chosen = choices.find((choice) => choice.id === values.procedureId) ?? null;
  const parameterFields = procedureParameterFields(chosen?.parameters);
  const newerVersion =
    pinned !== null &&
    chosen !== null &&
    chosen.id === pinned.procedureId &&
    chosen.version > pinned.version
      ? chosen.version
      : null;

  const read = readTriggerForm(values, t, { procedureRequired: promptAction === null });
  const errors: Errors = { ...read.errors, ...serverErrors };

  // The schedule as the kernel reads it, once typing settles.
  const settledSchedule = useSettled<TriggerSchedule | null>(read.schedule, PREVIEW_DELAY_MS);
  const preview = useCapability<TriggerSchedulePreviewWire>(
    http,
    'preview_trigger_schedule',
    { schedule: settledSchedule, count: PREVIEW_COUNT },
    { enabled: settledSchedule !== null && can('preview_trigger_schedule') === true },
  );

  function set<K extends keyof TriggerFormValues>(key: K, value: TriggerFormValues[K]): void {
    setValues((prev) => ({ ...prev, [key]: value }));
    setNothingToSave(false);
    setServerErrors({});
    setFormProblems([]);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting || read.definition === null) return;
    const definition = read.definition;
    setError(null);
    setServerErrors({});
    setFormProblems([]);
    let call: Promise<TriggerWire>;
    if (trigger === null) {
      // The page offers this form only to a reader who may (`TriggerFormPage`); asked again here.
      if (can('create_trigger') === false) return;
      call = http.call<TriggerWire>('create_trigger', definition);
    } else {
      const change = triggerChange(trigger, definition, moveToLatest);
      if (Object.keys(change).length === 0) {
        setNothingToSave(true);
        return;
      }
      if (can('update_trigger') === false) return;
      call = http.call<TriggerWire>('update_trigger', {
        triggerId: trigger.id,
        revision: trigger.revision,
        ...change,
      });
    }
    setSubmitting(true);
    try {
      onSaved(await call);
    } catch (err) {
      if (err instanceof HttpError && err.code === 'trigger_changed') {
        onStale();
        return;
      }
      const placed = placeRefusal(err);
      if (placed !== null) {
        setServerErrors(placed.fields);
        setFormProblems(placed.rest);
      } else {
        setError(err);
      }
    } finally {
      setSubmitting(false);
    }
  }

  /** A refusal that names the fields it is about: on them; the rest above 保存, in the person's
   *  words (`triggerFormProblem`). */
  function placeRefusal(
    err: unknown,
  ): { fields: Errors; rest: readonly TriggerFormProblem[] } | null {
    if (!(err instanceof HttpError)) return null;
    const problems = err.details?.problems;
    if (err.code === 'invalid_params' && Array.isArray(problems)) {
      const fields: Errors = {};
      const rest: TriggerFormProblem[] = [];
      for (const problem of problems) {
        if (typeof problem !== 'string') continue;
        const at = fieldOfTriggerProblem(problem);
        if (at === null) {
          rest.push(triggerFormProblem(problem, t));
          continue;
        }
        const text = at !== 'procedure' ? scheduleProblemText(problem, t) : problem;
        fields[at] = fields[at] ? `${fields[at]}；${text}` : text;
      }
      return { fields, rest };
    }
    return null;
  }

  const previewBlock = (() => {
    if (read.schedule === null) return null;
    if (settledSchedule === null || preview.state.status === 'loading') {
      return (
        <p className="text-small text-3" data-testid="trigger-form-preview-loading">
          {t('正在算接下来的运行时间…', 'Working out the next run times…')}
        </p>
      );
    }
    if (preview.state.status === 'error') {
      const err = preview.state.error;
      const problems =
        err instanceof HttpError &&
        err.code === 'invalid_params' &&
        Array.isArray(err.details?.problems)
          ? err.details.problems.filter((problem): problem is string => typeof problem === 'string')
          : null;
      return problems !== null ? (
        <div className="stack-s" data-testid="trigger-form-preview-problems">
          {problems.map((problem) => (
            <p key={problem} className="field-error">
              {scheduleProblemText(problem, t)}
            </p>
          ))}
        </div>
      ) : (
        <ErrorBanner
          error={err}
          title={t('算不出运行时间', 'Could not work out the run times')}
          onRetry={() => void preview.reload()}
        />
      );
    }
    const { nextRunsAt, minIntervalMinutes } = preview.state.data;
    const timezone = values.timezone.trim();
    return (
      <div className="stack-s" data-testid="trigger-form-preview">
        <span className="text-small text-3">
          {nextRunsAt.length === 0
            ? t('按这个时间表，它不会再运行。', 'On this schedule it never runs again.')
            : t(
                `接下来的运行时间（平台允许的最短间隔是 ${minIntervalMinutes} 分钟）：`,
                `Its next run times (the shortest interval allowed is ${minIntervalMinutes} minutes):`,
              )}
        </span>
        {nextRunsAt.length > 0 ? (
          <ol className="stack-s text-small tabular">
            {nextRunsAt.map((at) => (
              <li key={at} data-testid="trigger-form-preview-time">
                {formatInZone(at, timezone)}
              </li>
            ))}
          </ol>
        ) : null}
      </div>
    );
  })();

  const cronWords = values.scheduleKind === 'cron' ? cronInWords(values.expression, t) : null;
  const preset = CRON_PRESETS.some((item) => item.expression === values.expression.trim())
    ? values.expression.trim()
    : CUSTOM;
  const timeZones = useMemo(() => knownTimeZones(), []);
  const missing = [...read.missing];
  const ready = read.definition !== null;
  const budgetFields = [
    { key: 'maxTokens', label: 'Token', min: 1, step: 1 },
    { key: 'maxSteps', label: t('步骤尝试', 'Step attempts'), min: 1, step: 1 },
    { key: 'maxRevisions', label: t('计划修订', 'Plan revisions'), min: 0, step: 1 },
    {
      key: 'maxWallClockMinutes',
      label: t('用时（分钟）', 'Wall clock (minutes)'),
      min: 1,
      step: 'any',
    },
  ] as const;

  return (
    <form
      className="stack"
      onSubmit={(event) => void handleSubmit(event)}
      noValidate
      data-testid="trigger-form"
    >
      <FormCard>
        <FormCardSection title={t('做什么', 'What it does')}>
          <div className="stack">
            <Field id={`${id}-name`} label={t('名字', 'Name')} required error={errors.name}>
              <Input
                id={`${id}-name`}
                value={values.name}
                onChange={(event) => set('name', event.target.value)}
                disabled={submitting}
                invalid={errors.name !== undefined}
                maxLength={200}
                data-testid="trigger-form-name"
              />
            </Field>

            {promptAction !== null ? (
              <Field
                id={`${id}-prompt`}
                label={t('交给只读 Worker 的一段话', 'The sentence for the read-only Worker')}
                hint={t(
                  '这种定时任务的内容在这里还不能改。',
                  'What this kind of scheduled task says cannot be changed here yet.',
                )}
              >
                <Textarea
                  id={`${id}-prompt`}
                  aria-label={t(
                    '交给只读 Worker 的一段话',
                    'The sentence for the read-only Worker',
                  )}
                  value={promptAction.text}
                  readOnly
                  minRows={3}
                />
              </Field>
            ) : (
              <>
                <Field
                  id={`${id}-procedure`}
                  label={t('流程', 'Procedure')}
                  required
                  hint={
                    pinned !== null && chosen?.id === pinned.procedureId
                      ? t(
                          `它固定用 v${pinned.version}；换成别的流程时用那个流程最新发布的版本。`,
                          `It keeps v${pinned.version}; another Procedure runs its latest published version.`,
                        )
                      : t(
                          '只列出已发布的流程；保存时固定用它最新发布的版本，之后流程再发布新版本也不会自动换。',
                          'Only published Procedures are listed. Saving pins its latest published version; a later version is not picked up by itself.',
                        )
                  }
                  error={errors.procedure}
                >
                  <Select
                    id={`${id}-procedure`}
                    aria-label={t('流程', 'Procedure')}
                    value={values.procedureId}
                    onChange={(event) => {
                      set('procedureId', event.target.value);
                      setMoveToLatest(false);
                    }}
                    disabled={submitting || procedures.state.status === 'loading'}
                    invalid={errors.procedure !== undefined}
                    data-testid="trigger-form-procedure"
                  >
                    <option value="">
                      {procedures.state.status === 'loading'
                        ? t('正在加载…', 'Loading…')
                        : t('选择一个流程', 'Choose a Procedure')}
                    </option>
                    {choices.map((choice) => (
                      <option
                        key={choice.id}
                        value={choice.id}
                        // One that makes no goal is not offered; the one it runs now stays chosen.
                        disabled={choice.noPlan !== null && choice.id !== values.procedureId}
                      >
                        {choice.noPlan !== null
                          ? `${choice.name} · v${choice.version}${t('（', ' (')}${procedureNoPlanLabel(choice.noPlan, t)}${t('）', ')')}`
                          : `${choice.name} · v${choice.version}`}
                      </option>
                    ))}
                  </Select>
                </Field>
                {chosen?.noPlan ? (
                  <Notice tone="warn" testId="trigger-form-no-plan">
                    {chosen.noPlan === 'manual_step'
                      ? t(
                          '这个流程有门操作或审批步骤，只能由人照着做，建不成目标，所以不能定时运行。换一个流程才能保存。',
                          'This Procedure has an Operation or approval step: it is followed by hand and makes no goal, so it cannot run on a schedule. Choose another Procedure to save.',
                        )
                      : t(
                          '这个流程没有 Worker 步骤，建不成目标，所以不能定时运行。换一个流程才能保存。',
                          'This Procedure has no Worker step and makes no goal, so it cannot run on a schedule. Choose another Procedure to save.',
                        )}
                  </Notice>
                ) : choices.some((choice) => choice.noPlan !== null) ? (
                  <p className="text-small text-3" data-testid="trigger-form-no-plan-hint">
                    {t(
                      '灰掉的流程不能定时运行：有门操作或审批步骤的只能由人照着做，没有 Worker 步骤的建不成目标。',
                      'The greyed-out Procedures cannot run on a schedule: one with an Operation or approval step is followed by hand, and one with no Worker step makes no goal.',
                    )}
                  </p>
                ) : null}
                {procedures.state.status === 'error' ? (
                  <ErrorBanner
                    error={procedures.state.error}
                    title={t('无法加载流程', 'Could not load the Procedures')}
                    onRetry={() => void procedures.reload()}
                  />
                ) : procedures.state.status === 'ready' && choices.length === 0 ? (
                  <Notice tone="info" testId="trigger-form-no-procedures">
                    {t(
                      '还没有已发布的流程。先在「能力目录 · 流程」里发布一个，再回来建定时任务。',
                      'There is no published Procedure yet. Publish one in Catalog · Procedures first.',
                    )}
                  </Notice>
                ) : null}
                {newerVersion !== null ? (
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={moveToLatest}
                      onChange={(event) => {
                        setMoveToLatest(event.currentTarget.checked);
                        setNothingToSave(false);
                      }}
                      disabled={submitting}
                      data-testid="trigger-form-move-to-latest"
                    />
                    <span>
                      {t(
                        `改用最新发布的 v${newerVersion}（现在用 v${pinned?.version ?? ''}）`,
                        `Move to the latest published v${newerVersion} (now v${pinned?.version ?? ''})`,
                      )}
                    </span>
                  </label>
                ) : null}

                <Field
                  id={`${id}-parameters`}
                  label={t('启动参数（JSON）', 'Start parameters (JSON)')}
                  hint={
                    parameterFields.length === 0
                      ? t(
                          '这个流程不要参数时留空。参数里不放凭据：运行通过门鉴权。',
                          'Leave empty when the Procedure takes none. No credentials here: runs authenticate through the gates.',
                        )
                      : t(
                          '每次运行都用这些参数。参数里不放凭据：运行通过门鉴权。',
                          'Every run uses these parameters. No credentials here: runs authenticate through the gates.',
                        )
                  }
                  error={errors.parameters}
                >
                  <Textarea
                    id={`${id}-parameters`}
                    aria-label={t('启动参数（JSON）', 'Start parameters (JSON)')}
                    value={values.parameters}
                    onChange={(event) => set('parameters', event.target.value)}
                    disabled={submitting}
                    invalid={errors.parameters !== undefined}
                    className="textarea-mono"
                    minRows={4}
                    placeholder={
                      parameterFields.length > 0 ? parametersTemplate(parameterFields) : '{}'
                    }
                    data-testid="trigger-form-parameters"
                  />
                </Field>
                {parameterFields.length > 0 ? (
                  <div className="stack-s" data-testid="trigger-form-parameter-fields">
                    <ul className="stack-s text-small">
                      {parameterFields.map((field) => (
                        <li key={field.name}>
                          <span className="mono">{field.name}</span>
                          {field.type !== null ? (
                            <span className="text-3">{` · ${field.type}`}</span>
                          ) : null}
                          <span className="text-3">
                            {field.required
                              ? t(' · 必填', ' · required')
                              : t(' · 可选', ' · optional')}
                          </span>
                          {field.description !== null ? (
                            <span className="text-3">{` — ${field.description}`}</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                    {values.parameters.trim() === '' ? (
                      <div>
                        <Button
                          size="s"
                          variant="ghost"
                          onClick={() => set('parameters', parametersTemplate(parameterFields))}
                          disabled={submitting}
                          data-testid="trigger-form-parameters-template"
                        >
                          {t('填入必填参数的模板', 'Fill in a template of the required ones')}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </FormCardSection>

        <FormCardSection title={t('什么时候', 'When')}>
          <div className="stack">
            <fieldset className="stack-s" data-testid="trigger-form-schedule-kind">
              <legend className="field-label">{t('运行方式', 'How it runs')}</legend>
              <div className="row-wrap">
                <label className="radio-option text-small">
                  <input
                    type="radio"
                    name={`${id}-kind`}
                    checked={values.scheduleKind === 'cron'}
                    onChange={() => set('scheduleKind', 'cron')}
                    disabled={submitting}
                    data-testid="trigger-form-kind-cron"
                  />
                  <span>{t('按时间表重复', 'Repeat on a schedule')}</span>
                </label>
                <label className="radio-option text-small">
                  <input
                    type="radio"
                    name={`${id}-kind`}
                    checked={values.scheduleKind === 'once'}
                    onChange={() => set('scheduleKind', 'once')}
                    disabled={submitting}
                    data-testid="trigger-form-kind-once"
                  />
                  <span>{t('只运行一次', 'Run once')}</span>
                </label>
              </div>
            </fieldset>

            {values.scheduleKind === 'cron' ? (
              <>
                <Field id={`${id}-preset`} label={t('常用时间', 'Common schedules')}>
                  <Select
                    id={`${id}-preset`}
                    aria-label={t('常用时间', 'Common schedules')}
                    value={preset}
                    onChange={(event) => {
                      if (event.target.value !== CUSTOM) set('expression', event.target.value);
                    }}
                    disabled={submitting}
                    data-testid="trigger-form-preset"
                  >
                    <option value={CUSTOM}>
                      {t('自己写 cron 表达式', 'Write a cron expression')}
                    </option>
                    {CRON_PRESETS.map((item) => (
                      <option key={item.expression} value={item.expression}>
                        {t(item.zh, item.en)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field
                  id={`${id}-expression`}
                  label={t('cron 表达式', 'Cron expression')}
                  required
                  hint={
                    cronWords !== null
                      ? t(`即：${cronWords}`, `That is: ${cronWords}`)
                      : t(
                          '五段：分 时 日 月 星期，比如 0 9 * * 1-5 是每个工作日 09:00。',
                          'Five fields: minute hour day month weekday; 0 9 * * 1-5 is every weekday at 09:00.',
                        )
                  }
                  error={errors.expression ?? errors.schedule}
                >
                  <Input
                    id={`${id}-expression`}
                    value={values.expression}
                    onChange={(event) => set('expression', event.target.value)}
                    disabled={submitting}
                    invalid={errors.expression !== undefined || errors.schedule !== undefined}
                    mono
                    data-testid="trigger-form-expression"
                  />
                </Field>
              </>
            ) : (
              <Field
                id={`${id}-at`}
                label={t('运行时间', 'When it runs')}
                required
                hint={t('按下面的时区。', 'In the time zone below.')}
                error={errors.at ?? errors.schedule}
              >
                <Input
                  id={`${id}-at`}
                  type="datetime-local"
                  value={values.at}
                  onChange={(event) => set('at', event.target.value)}
                  disabled={submitting}
                  invalid={errors.at !== undefined || errors.schedule !== undefined}
                  data-testid="trigger-form-at"
                />
              </Field>
            )}

            <Field
              id={`${id}-timezone`}
              label={t('时区', 'Time zone')}
              required
              hint={t(
                'IANA 名称，比如 Asia/Shanghai、America/Los_Angeles 或 UTC；夏令时跳过的时刻顺延，重复的只运行一次。',
                'An IANA name, like Asia/Shanghai, America/Los_Angeles or UTC. A time a daylight-saving change skips runs at the next valid time; one it repeats runs once.',
              )}
              error={errors.timezone}
            >
              <Input
                id={`${id}-timezone`}
                value={values.timezone}
                onChange={(event) => set('timezone', event.target.value)}
                disabled={submitting}
                invalid={errors.timezone !== undefined}
                list={timeZones.length > 0 ? `${id}-timezones` : undefined}
                mono
                data-testid="trigger-form-timezone"
              />
            </Field>
            {timeZones.length > 0 ? (
              <datalist id={`${id}-timezones`}>
                {timeZones.map((zone) => (
                  <option key={zone} value={zone} />
                ))}
              </datalist>
            ) : null}

            {values.scheduleKind === 'cron' ? (
              <Field
                id={`${id}-ends-at`}
                label={t('结束时间（可选）', 'Ends (optional)')}
                hint={t(
                  '过了这个时间就不再运行，它随之结束。留空则一直运行。',
                  'It runs no more after this and then ends. Leave empty to keep running.',
                )}
                error={errors.endsAt}
              >
                <Input
                  id={`${id}-ends-at`}
                  type="datetime-local"
                  value={values.endsAt}
                  onChange={(event) => set('endsAt', event.target.value)}
                  disabled={submitting}
                  invalid={errors.endsAt !== undefined}
                  data-testid="trigger-form-ends-at"
                />
              </Field>
            ) : null}

            {previewBlock}
          </div>
        </FormCardSection>

        <FormCardSection title={t('每次运行的边界', 'Bounds of each run')}>
          <div className="stack">
            <div className="stack-s">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={promptAction !== null || values.readOnly}
                  onChange={(event) => set('readOnly', event.currentTarget.checked)}
                  disabled={submitting || promptAction !== null}
                  aria-describedby={`${id}-read-only-hint`}
                  data-testid="trigger-form-read-only"
                />
                <span>{t('每次运行只能观察', 'Each run may only observe')}</span>
              </label>
              <p id={`${id}-read-only-hint`} className="field-hint">
                {promptAction !== null || values.readOnly
                  ? t(
                      '运行中的执行类请求直接被拒绝，不排队等审批。',
                      'An execute request during a run is refused, never queued for approval.',
                    )
                  : t(
                      '需要审批的步骤照常等人审批；无人审批时这一步就一直等着。',
                      'A step that needs approval waits for a person’s approval, as any other does.',
                    )}
              </p>
              {errors.readOnly ? <p className="field-error">{errors.readOnly}</p> : null}
            </div>

            <fieldset className="stack-s" data-testid="trigger-form-budget">
              <legend className="field-label">{t('每次运行的预算', 'Budget of each run')}</legend>
              <div className="row-wrap">
                {budgetFields.map((item) => (
                  <Field key={item.key} id={`${id}-${item.key}`} label={item.label}>
                    <Input
                      id={`${id}-${item.key}`}
                      type="number"
                      min={item.min}
                      step={item.step}
                      inputMode="numeric"
                      value={values[item.key]}
                      onChange={(event) => set(item.key, event.target.value)}
                      disabled={submitting}
                      invalid={errors.budget !== undefined}
                      data-testid={`trigger-form-budget-${item.key}`}
                    />
                  </Field>
                ))}
              </div>
              {errors.budget ? (
                <p className="field-error" role="alert">
                  {errors.budget}
                </p>
              ) : (
                <p className="field-hint">
                  {t(
                    '每次运行建的目标都以此为上限；任一项用完，那次的目标就停下。',
                    'Each run’s goal is held to these; when any is spent, that goal stops.',
                  )}
                </p>
              )}
            </fieldset>

            <Field
              id={`${id}-failures`}
              label={t('连续失败几次后暂停', 'Pause after this many failures in a row')}
              hint={t(
                '没能发起、或发起的目标失败，都算一次。改动它会重新计数，恢复不会。',
                'A run that could not start, or whose goal failed, counts once. A change starts the count again; resuming does not.',
              )}
              error={errors.pauseAfterFailures}
            >
              <Input
                id={`${id}-failures`}
                value={values.pauseAfterFailures}
                onChange={(event) => set('pauseAfterFailures', event.target.value)}
                disabled={submitting}
                invalid={errors.pauseAfterFailures !== undefined}
                inputMode="numeric"
                mono
                data-testid="trigger-form-failures"
              />
            </Field>
          </div>
        </FormCardSection>

        <FormCardSection>
          {formProblems.length > 0 ? (
            <Notice tone="danger" testId="trigger-form-problems">
              <ul className="stack-s">
                {formProblems.map((problem) => (
                  <li key={`${problem.text}\n${problem.raw ?? ''}`}>
                    {problem.text}
                    {problem.raw !== null ? (
                      <ErrorDetails
                        code="invalid_params"
                        raw={problem.raw}
                        testId="trigger-form-problem"
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            </Notice>
          ) : null}
          {error !== null ? (
            <ErrorBanner
              error={error}
              title={
                trigger === null
                  ? t('没能建这个定时任务', 'Could not make the scheduled task')
                  : t('没能保存改动', 'Could not save the change')
              }
              overrides={triggerErrors(t)}
              testId="trigger-form-error"
            />
          ) : null}
          {nothingToSave ? (
            <p className="field-hint" data-testid="trigger-form-unchanged">
              {t('没有改动', 'Nothing has changed')}
            </p>
          ) : null}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <StillNeeded items={missing} hidden={submitting} testId="trigger-form-missing" />
            <Button
              type="submit"
              variant="primary"
              aria-busy={submitting}
              disabled={!ready || submitting}
              data-testid="trigger-form-submit"
            >
              {trigger === null ? t('建好并生效', 'Make it active') : t('保存改动', 'Save change')}
            </Button>
          </div>
        </FormCardSection>
      </FormCard>
    </form>
  );
}
