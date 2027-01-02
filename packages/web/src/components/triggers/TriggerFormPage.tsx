import {
  type GoalBudget,
  type ProcedureSummaryWire,
  TRIGGER_PROMPT_MAX_CHARS,
  type TriggerDetailWire,
  type TriggerSchedule,
  type TriggerSchedulePreviewWire,
  type TriggerWire,
} from '@nexttime/shared';
import {
  type FormEvent,
  type InputHTMLAttributes,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useCapability, useCapabilityList } from '../../hooks/useCapability.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { cn } from '../../lib/cn.js';
import { describeError } from '../../lib/errors.js';
import { durationText } from '../../lib/goals.js';
import { HttpError } from '../../lib/http-client.js';
import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import {
  procedureActions,
  procedureCheckpointWait,
  procedureNoPlanText,
  procedurePlanPlaces,
} from '../../lib/procedure-template.js';
import { hrefs } from '../../lib/router.js';
import {
  type ProcedureChoice,
  type TriggerActionKind,
  type TriggerFormField,
  type TriggerFormProblem,
  type TriggerFormValues,
  budgetFormValues,
  budgetProblemText,
  budgetText,
  fieldOfTriggerProblem,
  holdsPlatformBudget,
  newTriggerForm,
  parametersTemplate,
  procedureChoices,
  procedureNoPlanLabel,
  procedureParameterFields,
  promptPinGone,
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
  pausedRunText,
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
import { ProcedureRuns } from './ProcedureRuns.js';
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
 * What it does is a published Procedure (builder or above) or 「一段话」 (TR3b, any member): a
 * sentence the workspace's read-only Worker is handed each time — not the person's entry agent —
 * whose run may only read and report, within the platform's budget for it unless the person lowers
 * it (`preview_trigger_schedule`'s `promptBudget`: members cannot read the platform settings). A
 * member is offered only the sentence. A change is its creator's alone.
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
              '保存后是它的一个新版本，由你确认生效。',
              'Saving makes a new revision of it, confirmed by you.',
            )
          : t(
              '保存后立即生效：到点以你的名义运行，结果写回对话。',
              'It is active once saved: at its times it runs in your name and reports back.',
            )
      }
      more={
        editing
          ? t(
              '已经发起的运行仍按它发起时的版本。',
              'A run already started keeps the revision it started under.',
            )
          : t(
              '每次运行是一个目标，在你设的预算内进行；结果写回这个定时任务自己的对话。',
              'Each run is a goal, kept within the budget you set; it reports back to the scheduled task’s own conversation.',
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
    if (can('create_trigger') === false) {
      return (
        <div className="page trigger-form-page">
          {header}
          <EmptyState
            title={t('你还不能建定时任务', 'You cannot make a scheduled task yet')}
            body={t(
              '建定时任务要有成员或以上的角色：成员可以让只读 Worker 定时做一段话的事，构建者和工作区所有者还可以定时运行流程。',
              'Making a scheduled task takes the member role or above: a member may have the read-only Worker do what a sentence says on a schedule, and a builder or workspace owner may also run a Procedure on one.',
            )}
            action={backTo}
            testId="trigger-form-forbidden"
          />
        </div>
      );
    }
    if (reader.principalId === null || !reader.roleKnown) {
      return (
        <div className="page trigger-form-page">
          {header}
          <SkeletonRows count={6} label="Loading" testId="trigger-form-loading" />
        </div>
      );
    }
    return (
      <div className="page trigger-form-page">
        {header}
        <TriggerForm
          http={http}
          trigger={null}
          mayRunProcedures={reader.mayRunProcedures}
          onSaved={onSaved}
          onStale={() => undefined}
        />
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
      {trigger.pendingRevision !== null ? (
        <Notice tone="warn" testId="trigger-form-pending-proposal">
          {t(
            `智能体提议的第 ${trigger.pendingRevision} 版还在等你确认。你保存改动后，那份提议就作废；想用它的话，先回到定时任务页确认它。`,
            `Revision ${trigger.pendingRevision}, proposed by the agent, still waits for you to confirm it. Saving your change makes that proposal lapse; to use it, confirm it on the scheduled task’s page first.`,
          )}
        </Notice>
      ) : null}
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
        mayRunProcedures={reader.mayRunProcedures}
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
  mayRunProcedures,
  onSaved,
  onStale,
}: {
  readonly http: CapabilityCaller;
  readonly trigger: TriggerWire | null;
  /** Builder or above: may choose a Procedure; a member is offered only the sentence. */
  readonly mayRunProcedures: boolean;
  readonly onSaved: (trigger: TriggerWire) => void;
  readonly onStale: () => void;
}) {
  const t = useT();
  const can = useRoleCan(http);
  const id = useId();
  const [values, setValues] = useState<TriggerFormValues>(() =>
    trigger !== null
      ? triggerFormFrom(trigger)
      : newTriggerForm(browserTimeZone(), mayRunProcedures ? 'procedure' : 'prompt'),
  );
  const [moveToLatest, setMoveToLatest] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverErrors, setServerErrors] = useState<Errors>({});
  const [formProblems, setFormProblems] = useState<readonly TriggerFormProblem[]>([]);
  const [error, setError] = useState<unknown | null>(null);
  const [nothingToSave, setNothingToSave] = useState(false);

  const prompt = values.actionKind === 'prompt';
  const pinned = trigger?.action.kind === 'procedure' ? trigger.action : null;
  // Saving it is how a sentence's task paused for its gone Worker pins the current one.
  const pinGone = trigger !== null && promptPinGone(trigger);

  const procedures = useCapabilityList<ProcedureSummaryWire>(
    http,
    'list_procedures',
    {},
    {
      enabled: mayRunProcedures && can('list_procedures') === true,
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
          steps: [],
          stepNumbers: new Map(),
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

  // GO19b: its steps as they run — those of the version the task keeps are not listed once a later one
  // is published.
  const runs =
    chosen !== null && (newerVersion === null || moveToLatest) && chosen.noPlan === null
      ? chosen.steps
      : [];
  // A read-only run takes no action (the kernel refuses to make one of such a Procedure).
  const readOnlyClash = !prompt && values.readOnly && procedureActions(runs).length > 0;

  // The platform's budget for a sentence (its default and ceiling) as the last preview said it —
  // members cannot read the platform settings — kept while a schedule being typed cannot be
  // previewed.
  const [promptCeiling, setPromptCeiling] = useState<GoalBudget | null>(null);
  const read = readTriggerForm(values, t, { promptCeiling, editing: trigger !== null });
  const errors: Errors = { ...read.errors, ...serverErrors };

  // The schedule as the kernel reads it, once typing settles.
  const settledSchedule = useSettled<TriggerSchedule | null>(read.schedule, PREVIEW_DELAY_MS);
  const preview = useCapability<TriggerSchedulePreviewWire>(
    http,
    'preview_trigger_schedule',
    { schedule: settledSchedule, count: PREVIEW_COUNT },
    { enabled: settledSchedule !== null && can('preview_trigger_schedule') === true },
  );
  const previewed = preview.state.status === 'ready' ? preview.state.data.promptBudget : null;
  // A sentence made with the platform's budget holds the platform's values as they were then: when
  // they are the platform's still, its form shows the box ticked, not those values as the person's
  // own (#1724 UX). Once, on the first read, while the person has not touched the budget.
  const platformBudgetRead = useRef(false);
  useEffect(() => {
    if (!previewed) return;
    setPromptCeiling(previewed);
    if (platformBudgetRead.current) return;
    platformBudgetRead.current = true;
    if (trigger === null) return;
    const held = trigger.budget;
    setValues((prev) =>
      holdsPlatformBudget(prev, held, previewed) ? { ...prev, promptBudgetDefault: true } : prev,
    );
  }, [previewed, trigger]);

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
          rest.push(triggerFormProblem(problem, t, chosen));
          continue;
        }
        const text =
          at === 'budget' || at === 'readOnly'
            ? budgetProblemText(problem, t)
            : at !== 'procedure' && at !== 'prompt'
              ? scheduleProblemText(problem, t)
              : problem;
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
  const missing = [
    ...read.missing,
    ...(readOnlyClash
      ? [
          t(
            '取消勾选「每次运行只读」，或者换一个流程',
            'untick “Each run only reads”, or choose another Procedure',
          ),
        ]
      : []),
  ];
  const ready = read.definition !== null && !readOnlyClash;
  // GO19b: a checkpoint may wait longer than a run may take.
  const wait = prompt ? 0 : procedureCheckpointWait(runs, procedurePlanPlaces(runs));
  const wallClock = Number(values.maxWallClockMinutes) * 60;
  const raised = wallClock > 0 && wait > wallClock ? Math.ceil((wallClock + wait) / 60) : null;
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

            {mayRunProcedures ? (
              <fieldset className="stack-s" data-testid="trigger-form-action-kind">
                <legend className="field-label">{t('每次做什么', 'What each run does')}</legend>
                <div className="row-wrap">
                  {(
                    [
                      ['procedure', t('运行一个已发布的流程', 'Run a published Procedure')],
                      [
                        'prompt',
                        t('把一段话交给只读 Worker', 'Hand a sentence to the read-only Worker'),
                      ],
                    ] as const satisfies readonly (readonly [TriggerActionKind, string])[]
                  ).map(([kind, label]) => (
                    <label key={kind} className="radio-option text-small">
                      <input
                        type="radio"
                        name={`${id}-action-kind`}
                        checked={values.actionKind === kind}
                        onChange={() => set('actionKind', kind)}
                        disabled={submitting}
                        data-testid={`trigger-form-action-${kind}`}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : null}

            {prompt ? (
              <>
                <Field
                  id={`${id}-prompt`}
                  label={t('每次交给只读 Worker 的一段话', 'The sentence for the read-only Worker')}
                  required
                  hint={t(
                    `到点后交给工作区的只读 Worker 去做，不是你的智能体：它只能读取、查看和报告，不能改动任何东西，结果写回这个定时任务的对话。这里不放凭据；最多 ${TRIGGER_PROMPT_MAX_CHARS} 个字符。`,
                    `At its times this goes to the workspace’s read-only Worker, not your agent: it can only read, look and report — it changes nothing — and reports back to this scheduled task’s conversation. No credentials here; at most ${TRIGGER_PROMPT_MAX_CHARS} characters.`,
                  )}
                  error={errors.prompt}
                >
                  <Textarea
                    id={`${id}-prompt`}
                    aria-label={t(
                      '每次交给只读 Worker 的一段话',
                      'The sentence for the read-only Worker',
                    )}
                    value={values.promptText}
                    onChange={(event) => set('promptText', event.target.value)}
                    disabled={submitting}
                    invalid={errors.prompt !== undefined}
                    minRows={3}
                    placeholder={t(
                      '比如：看一下各主机的磁盘使用，超过 80% 的列出来',
                      'For example: look at each host’s disk use and list the ones above 80%',
                    )}
                    data-testid="trigger-form-prompt"
                  />
                </Field>
                {pinGone ? (
                  <Notice tone="warn" testId="trigger-form-pin-gone">
                    {t(
                      '它钉住的只读 Worker 已不可用，所以平台暂停了它。保存一次就会换成工作区现在可用的只读 Worker，之后再恢复它。',
                      'The read-only Worker it pinned is no longer available, so the platform paused it. Saving pins one the workspace has now; resume it afterwards.',
                    )}
                  </Notice>
                ) : null}
              </>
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
                    {procedureNoPlanText(chosen.noPlan, t)}{' '}
                    {t(
                      '所以它也不能定时运行：换一个流程才能保存。',
                      'So it cannot run on a schedule either: choose another Procedure to save.',
                    )}
                  </Notice>
                ) : choices.some((choice) => choice.noPlan !== null) ? (
                  <p className="text-small text-3" data-testid="trigger-form-no-plan-hint">
                    {t(
                      '灰掉的流程现在建不成目标，所以不能定时运行，原因写在名字后面。',
                      'No goal can be made now from the greyed-out Procedures, so they cannot run on a schedule; the reason stands after the name.',
                    )}
                  </p>
                ) : null}
                {readOnlyClash ? (
                  <Notice tone="warn" testId="trigger-form-read-only-acts">
                    {t(
                      '这个流程会执行动作，「每次运行只读」的定时任务不能用它：在下面取消勾选，或者换一个流程。',
                      'This Procedure takes an action, so a scheduled task whose runs only read cannot use it: untick “Each run only reads” below, or choose another Procedure.',
                    )}
                  </Notice>
                ) : null}
                <ProcedureRuns http={http} steps={runs} testId="trigger-form-runs" />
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
                {/* What its runs do is said of the latest version only: an earlier one is not listed. */}
                {newerVersion !== null && !moveToLatest ? (
                  <p className="text-small text-3" data-testid="trigger-form-older-version">
                    {t(
                      `它现在用的 v${pinned?.version ?? ''} 每次运行会不会执行动作，在这里看不到；勾上改用 v${newerVersion}，就按那一版列。`,
                      `Whether v${pinned?.version ?? ''}, the version it uses now, takes actions in each run cannot be shown here; tick moving to v${newerVersion}, and what that version does is.`,
                    )}
                  </p>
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
                  checked={prompt || values.readOnly}
                  onChange={(event) => set('readOnly', event.currentTarget.checked)}
                  disabled={submitting || prompt}
                  aria-describedby={`${id}-read-only-hint`}
                  data-testid="trigger-form-read-only"
                />
                <span>{t('每次运行只读', 'Each run only reads')}</span>
              </label>
              <p id={`${id}-read-only-hint`} className="field-hint">
                {prompt
                  ? t(
                      '「一段话」的运行总是只读：只能读取和报告，执行类请求直接被拒绝。',
                      'A sentence’s run is always read-only: it may only read and report, and an execute request is refused.',
                    )
                  : values.readOnly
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
              {/* Legacy 1050: whichever it runs — the kernel denies the containers of its runs. */}
              <p className="field-hint" data-testid="trigger-form-no-internet">
                {t(
                  '每次运行都不能直接访问公网，只能通过门访问已连接的系统。',
                  'No run can reach the public internet directly; it reaches connected systems only through their gates.',
                )}
              </p>
            </div>

            <fieldset className="stack-s" data-testid="trigger-form-budget">
              <legend className="field-label">{t('每次运行的预算', 'Budget of each run')}</legend>
              {prompt ? (
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={values.promptBudgetDefault}
                    onChange={(event) => {
                      const useDefault = event.currentTarget.checked;
                      setValues((prev) => ({
                        ...prev,
                        promptBudgetDefault: useDefault,
                        // Lowering starts from the platform's.
                        ...(!useDefault && promptCeiling !== null
                          ? budgetFormValues(promptCeiling)
                          : {}),
                      }));
                      setNothingToSave(false);
                      setServerErrors({});
                      setFormProblems([]);
                    }}
                    disabled={submitting}
                    data-testid="trigger-form-prompt-budget-default"
                  />
                  <span>
                    {t('用平台给「一段话」定的预算', 'Use the platform’s budget for a sentence')}
                  </span>
                </label>
              ) : null}
              {prompt && values.promptBudgetDefault ? null : (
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
              )}
              {errors.budget ? (
                <p className="field-error" role="alert">
                  {errors.budget}
                </p>
              ) : prompt ? (
                <p className="field-hint" data-testid="trigger-form-prompt-budget">
                  {promptCeiling === null
                    ? t('正在读平台的预算…', 'Reading the platform’s budget…')
                    : values.promptBudgetDefault
                      ? t(
                          `每次运行：${budgetText(promptCeiling, t)}。这是平台定的，也是上限；要更少就取消勾选再调低。保存时按平台现在的数值记下，平台以后调整不会改它。`,
                          `Each run: ${budgetText(promptCeiling, t)}. The platform sets it, and it is also the most a sentence may have; untick to lower it. Saving keeps the platform’s values as they are now; a later change on the platform does not change this task’s.`,
                        )
                      : t(
                          `只能调低，不能超过平台的上限：${budgetText(promptCeiling, t)}。任一项用完，那次的目标就停下。`,
                          `It can only be lowered, never above the platform’s: ${budgetText(promptCeiling, t)}. When any is spent, that run’s goal stops.`,
                        )}
                </p>
              ) : (
                <p className="field-hint">
                  {t(
                    '每次运行建的目标都以此为上限；任一项用完，那次的目标就停下。',
                    'Each run’s goal is held to these; when any is spent, that goal stops.',
                  )}
                </p>
              )}
              {raised === null ? null : (
                <Notice tone="warn" testId="trigger-form-wait-over">
                  <div className="row-wrap">
                    <span>
                      {t(
                        `检查点最多会等 ${durationText(wait, t)}，等待也算用时，超过了每次运行的用时上限 ${durationText(wallClock, t)}：没等到人回答，那次的目标就停下了。`,
                        `Its checkpoints may wait up to ${durationText(wait, t)}, which counts as time and is more than the ${durationText(wallClock, t)} a run may take: that run’s goal would stop before anybody answered.`,
                      )}
                    </span>
                    <Button
                      variant="secondary"
                      size="s"
                      disabled={submitting}
                      onClick={() => {
                        set('maxWallClockMinutes', String(raised));
                        // The button goes away with the notice: the keyboard goes on from the limit.
                        document.getElementById(`${id}-maxWallClockMinutes`)?.focus();
                      }}
                      data-testid="trigger-form-raise-wall-clock"
                    >
                      {t(`把用时上限加到 ${raised} 分钟`, `Raise the limit to ${raised} minutes`)}
                    </Button>
                  </div>
                </Notice>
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
            <p className="text-small text-3" data-testid="trigger-form-paused-run">
              {t(
                `${pausedRunText(values.actionKind, t)}。`,
                `${pausedRunText(values.actionKind, t)}.`,
              )}
            </p>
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
