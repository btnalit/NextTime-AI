import {
  type OutputSchema,
  PROCEDURE_PARAMS_SOURCE,
  type ProcedureBinding,
  type ProcedureOperationStep,
  type ProcedureStep,
  ProcedureStepSchema,
  type ProcedureSummaryWire,
  type StepBinding,
  StepOutputSchemaSchema,
  longestApprovalWait,
  procedureDefaultDependsOn,
} from '@nexttime/shared';
import { checkIntent } from './check-baselines.js';
import { actionKindTagText, shortId } from './format.js';
import { type BindingFills, bindingSentence, observeParamsText } from './goals.js';
import type { Translate } from './i18n.js';

/**
 * lib/procedure-template (S11 GO5d-2): a Procedure as the template a goal's plan is made from
 * (`propose_goal`'s `fromProcedure`; the kernel's `application/goal/from-procedure.ts`), in the
 * sentences the catalog's Procedure page shows — which step of the plan each step becomes and what
 * it waits for, where its inputs or params come from (an earlier step's output, or the parameters the
 * goal is proposed with), which steps do not wait for a checkpoint written before them, and who checks
 * each `verify` step. The defaults are the kernel's: a plan step's
 * key is `step-<n>` (n its place among all the Procedure's steps), and it waits for the plan step
 * before it — a Worker's, an action or a checkpoint — and the earlier ones it takes from.
 */

/** Each step parsed, or `null` for one that does not parse (shown as it is). */
export function parsedProcedureSteps(steps: readonly unknown[]): readonly (ProcedureStep | null)[] {
  return steps.map((step) => {
    const parsed = ProcedureStepSchema.safeParse(step);
    return parsed.success ? parsed.data : null;
  });
}

/** The parameters schema, or `null` when there is none (or it does not parse). */
export function parsedProcedureParameters(parameters: unknown): OutputSchema | null {
  if (parameters === undefined || parameters === null) return null;
  const parsed = StepOutputSchemaSchema.safeParse(parameters);
  return parsed.success ? parsed.data : null;
}

/** What a step is in the goal's plan: its key, and the steps it waits for. */
export interface ProcedurePlanPlace {
  readonly key: string;
  readonly dependsOn: readonly string[];
  /** The kernel's default (`procedureDefaultDependsOn`: the plan step before it first, then those
   *  it takes from), not the step's own `dependsOn`. */
  readonly defaulted: boolean;
}

/** By the index of each step that is one of the plan — every kind but `verify`, which is a check of
 *  the goal (the steps as {@link parsedProcedureSteps} gives them). */
export function procedurePlanPlaces(
  steps: readonly (ProcedureStep | null)[],
): ReadonlyMap<number, ProcedurePlanPlace> {
  const places = new Map<number, ProcedurePlanPlace>();
  const earlier: string[] = [];
  for (const [index, step] of steps.entries()) {
    if (step === null || step.kind === 'verify') continue;
    const key = step.key ?? `step-${index + 1}`;
    const bindings = step.kind === 'approval' ? undefined : step.bindings;
    places.set(index, {
      key,
      dependsOn: step.dependsOn ?? procedureDefaultDependsOn({ key, bindings }, earlier),
      defaulted: step.dependsOn === undefined,
    });
    earlier.push(key);
  }
  return places;
}

export function procedureDependencySentence(place: ProcedurePlanPlace, t: Translate): string {
  if (place.dependsOn.length === 0) {
    return place.defaulted
      ? t('最先开始', 'Starts first')
      : t('不等其他步骤，一开始就运行', 'Waits for no other step: runs from the start');
  }
  if (place.defaulted) {
    const waits = defaultWaitText(place.dependsOn, t);
    return t(`等${waits}完成后开始`, `Starts once ${waits} done`);
  }
  const list = place.dependsOn.join(t('、', ', '));
  return t(
    `等步骤 ${list} 完成后开始`,
    `Starts once ${list} ${place.dependsOn.length > 1 ? 'are' : 'is'} done`,
  );
}

/** What a step waits for when it does not say (`procedureDefaultDependsOn`, at least one), to go
 *  between 「等」 and 「完成」 — "once … done": 「上一步 seen 和它取值的步骤 scan」. */
export function defaultWaitText(dependsOn: readonly string[], t: Translate): string {
  const [previous = '', ...taken] = dependsOn;
  if (taken.length === 0) {
    return t(`上一步 ${previous} `, `the step before it, ${previous}, is`);
  }
  const list = taken.join(t('、', ', '));
  return t(
    `上一步 ${previous} 和它取值的步骤 ${list} `,
    `${previous} (the step before it) and ${list} (which it takes values from) are`,
  );
}

/** 「输入 site 来自启动参数的 site」 — an action's: 「参数 site …」 — or a plan binding's sentence. */
export function procedureBindingSentence(
  binding: ProcedureBinding,
  fills: BindingFills,
  t: Translate,
): string {
  if (binding.from === PROCEDURE_PARAMS_SOURCE) {
    return fills === 'params'
      ? t(
          `参数 ${binding.to} 来自启动参数的 ${binding.path}`,
          `Param ${binding.to} comes from ${binding.path} of the parameters`,
        )
      : t(
          `输入 ${binding.to} 来自启动参数的 ${binding.path}`,
          `Input ${binding.to} comes from ${binding.path} of the parameters`,
        );
  }
  return bindingSentence(binding as StepBinding, t, fills);
}

/** What each `operation` step of a published version was published with (`list_procedures`):
 *  `undefined` when the version has none, or is not published; `null` when it was not recorded. */
export type ProcedureOperations = ProcedureSummaryWire['operations'];

/**
 * Why no goal is made from a Procedure — the kernel's `placeInPlan` and `buildPlan`
 * (`goal/from-procedure.ts`) — with the steps it is about:
 *   - `not_recorded`: published before it was recorded which definition each action has;
 *   - `unreadable`: the action's definition could not be read when this version was published;
 *   - `only_looks`: the step's action changes nothing;
 *   - `no_step`: nothing in it runs a Worker or takes an action.
 */
export interface ProcedureNoPlan {
  readonly reason: 'not_recorded' | 'unreadable' | 'only_looks' | 'no_step';
  /** By place among all the Procedure's steps, counted from 1. */
  readonly steps: readonly { readonly n: number; readonly action: string }[];
}

/** {@link ProcedureNoPlan}, or `null` when it makes a plan (subject to the plan's checks then) —
 *  and when nothing says what its actions are, as of a draft. */
export function procedureNoPlanReason(
  steps: readonly (ProcedureStep | null)[],
  operations?: ProcedureOperations,
): ProcedureNoPlan | null {
  const actions = steps.flatMap((step, index) =>
    step?.kind === 'operation'
      ? [{ n: index + 1, action: step.operationName, pin: pinOf(operations, index) }]
      : [],
  );
  const about = (reason: ProcedureNoPlan['reason'], found: typeof actions): ProcedureNoPlan => ({
    reason,
    steps: found.map(({ n, action }) => ({ n, action })),
  });
  if (actions.length > 0 && operations === null) return about('not_recorded', actions);
  const unreadable = actions.filter(({ pin }) => operations !== undefined && pin === undefined);
  if (unreadable.length > 0) return about('unreadable', unreadable);
  const looking = actions.filter(({ pin }) => pin?.acts === false);
  if (looking.length > 0) return about('only_looks', looking);
  if (actions.length > 0 || steps.some((step) => step?.kind === 'worker')) return null;
  return { reason: 'no_step', steps: [] };
}

/** The version of its Operation the step at `index` was published with. */
export function pinOf(
  operations: ProcedureOperations,
  index: number,
): NonNullable<NonNullable<ProcedureOperations>[number]> | undefined {
  return operations?.find((pin) => pin.stepIndex === index);
}

/** Why a Procedure makes no goal and what to do about it, in whole sentences. */
export function procedureNoPlanText(noPlan: ProcedureNoPlan, t: Translate): string {
  const [zh, en] = actionSteps(noPlan.steps);
  const one = noPlan.steps.length === 1;
  switch (noPlan.reason) {
    case 'not_recorded':
      return t(
        `不能用这个版本生成目标：它发布时还没有记录${zh}用的是动作的哪个定义。发布一个新版本就会记下来。`,
        `No goal is made from this version: when it was published, which definition of the action ${en} ${one ? 'uses' : 'use'} was not recorded yet. Publishing a new version records it.`,
      );
    case 'unreadable':
      return t(
        `不能用这个版本生成目标：它发布的时候，${zh}的动作定义读不出来。先到能力目录发布改正后的动作，再发布这个流程的新版本。`,
        `No goal is made from this version: when it was published, the definition of the action of ${en} could not be read. Publish a corrected action in the Catalog first, then a new version of this Procedure.`,
      );
    case 'only_looks':
      return t(
        `不能用这个版本生成目标：${zh}只查看，不改动系统，而目标里的动作步骤是要动手的。要查看，改用「验证」步骤的检查，或者交给 Worker 步骤。`,
        `No goal is made from this version: ${en} only ${one ? 'looks' : 'look'} and ${one ? 'changes' : 'change'} nothing, while an action step of a goal acts. To look at something, use the check of a Verify step, or leave it to a Worker step.`,
      );
    case 'no_step':
      return t(
        '不能用这个流程生成目标：它没有运行 Worker 或执行动作的步骤。',
        'No goal is made from this Procedure: no step of it runs a Worker or takes an action.',
      );
  }
}

/** 「第 2 步（restart）和第 4 步（stop）」. */
function actionSteps(steps: ProcedureNoPlan['steps']): readonly [string, string] {
  return [
    steps.map(({ n, action }) => `第 ${n} 步（${actionKindTagText(action)}）`).join('、'),
    `${steps.length === 1 ? 'step' : 'steps'} ${steps
      .map(({ n, action }) => `${n} (${actionKindTagText(action)})`)
      .join(', ')}`,
  ];
}

/** The `operation` steps of a Procedure: what it does by itself when a goal is made from it. */
export function procedureActions(
  steps: readonly (ProcedureStep | null)[],
): readonly { readonly index: number; readonly step: ProcedureOperationStep }[] {
  return steps.flatMap((step, index) => (step?.kind === 'operation' ? [{ index, step }] : []));
}

/** An action of a Procedure in one line: where it acts and what with. `key`: the step's in a goal
 *  made from it, as {@link unheldStepsText} names it. Long params lose their middle, as in a goal's
 *  plan, unless it is to be read `whole`. */
export function procedureActionSentence(
  key: string,
  step: ProcedureOperationStep,
  gateNames: ReadonlyMap<string, string>,
  t: Translate,
  whole = false,
): string {
  const gate = gateNames.get(step.gatekeeperId) ?? shortId(step.gatekeeperId);
  const name = actionKindTagText(step.operationName);
  const fixed = observeParamsText(step, whole ? Number.POSITIVE_INFINITY : undefined);
  const taken = (step.bindings ?? []).map((b) => procedureBindingSentence(b, 'params', t));
  const withWhat = (bare: string, params: string) =>
    [...(fixed === null ? (taken.length === 0 ? [bare] : []) : [params]), ...taken].join(
      t('；', '; '),
    );
  return t(
    `步骤 ${key}：在门「${gate}」上执行 ${name}，${withWhat('不带参数', `参数 ${fixed}`)}`,
    `Step ${key}: runs ${name} on gate “${gate}”, ${withWhat('without params', `with ${fixed}`)}`,
  );
}

/** How long the people its checkpoints ask may take in all, in seconds, as the kernel adds them up for
 *  a goal's plan (`approval_outlasts_budget`). Whether somebody has to approve an action is for the
 *  gate's rules to say when its turn comes, so that wait is not in it. */
export function procedureCheckpointWait(
  steps: readonly (ProcedureStep | null)[],
  places: ReadonlyMap<number, ProcedurePlanPlace>,
): number {
  const planned = [...places].map(([index, { key, dependsOn }]) => {
    const step = steps[index];
    return step?.kind === 'approval'
      ? { key, dependsOn, kind: step.kind, timeoutSeconds: step.timeoutSeconds }
      : { key, dependsOn };
  });
  return longestApprovalWait(
    planned,
    new Set(planned.flatMap((step) => ('kind' in step ? [step.key] : []))),
  );
}

/** Whether `step` calls its action with nothing at all. */
export function withoutParams(step: ProcedureOperationStep): boolean {
  return Object.keys(step.params ?? {}).length === 0 && (step.bindings ?? []).length === 0;
}

/** The steps that start whatever a checkpoint written in the Procedure is answered, though they read
 *  as if they waited — by the checkpoint's key. */
export interface UnheldSteps {
  readonly checkpoint: string;
  readonly steps: readonly string[];
}

/**
 * As the kernel tells of a goal's plan (`approval_not_waited_for`, `goal/approval-hints.ts`): each step
 * written after a checkpoint that does not wait for it, directly or through others, and — when no step
 * waits for it at all — also each written before it that it does not wait for. While actions and
 * checkpoints were closed, a step that named what it waits for could not name the checkpoint.
 */
export function procedureUnheldSteps(
  steps: readonly (ProcedureStep | null)[],
  places: ReadonlyMap<number, ProcedurePlanPlace>,
): readonly UnheldSteps[] {
  const waits = new Map([...places.values()].map((place) => [place.key, place.dependsOn]));
  const before = (key: string): ReadonlySet<string> => {
    const found = new Set<string>();
    const open = [key];
    for (let at = open.pop(); at !== undefined; at = open.pop()) {
      for (const dep of waits.get(at) ?? []) {
        if (found.has(dep)) continue;
        found.add(dep);
        open.push(dep);
      }
    }
    return found;
  };
  const planned = [...places].map(([index, place]) => ({ index, key: place.key }));
  return [...places].flatMap(([at, { key }]) => {
    if (steps[at]?.kind !== 'approval') return [];
    const holdsNothing = !planned.some((other) => before(other.key).has(key));
    const ahead = before(key);
    const unheld = planned.filter(
      (other) =>
        other.key !== key &&
        (holdsNothing || other.index > at) &&
        !ahead.has(other.key) &&
        !before(other.key).has(key),
    );
    return unheld.length === 0
      ? []
      : [{ checkpoint: key, steps: unheld.map((other) => other.key) }];
  });
}

/** What {@link procedureUnheldSteps} found, one sentence a checkpoint. */
export function unheldStepsText({ checkpoint, steps }: UnheldSteps, t: Translate): string {
  const one = steps.length === 1;
  return t(
    `步骤 ${steps.join('、')} 不等检查点 ${checkpoint}：不管它怎么回答，${one ? '这一步' : '这些步骤'}都会照常开始。`,
    `${one ? 'Step' : 'Steps'} ${steps.join(', ')} ${one ? 'does' : 'do'} not wait for checkpoint ${checkpoint} and ${one ? 'starts' : 'start'} whatever it is answered.`,
  );
}

/** RS2 (I-BL3): what to know of a Procedure that makes a goal plan whose every check the platform
 *  makes says 「要求保持」 — a goal is refused then if a step of it can act, which publishing does not
 *  check: only a scheduled task whose runs may only observe takes it. `null` when some check expects
 *  a change, there is none, or a step does not parse (yet). */
export function procedureHoldsOnlyText(
  steps: readonly (ProcedureStep | null)[],
  t: Translate,
): string | null {
  if (procedureNoPlanReason(steps) !== null || steps.includes(null)) return null;
  const acts = procedureActions(steps).length > 0;
  const intents = steps.flatMap((step) => {
    const intent = step?.kind === 'verify' && step.check ? checkIntent(step.check) : null;
    return intent === null ? [] : [intent];
  });
  if (intents.length === 0 || intents.includes('change')) return null;
  if (acts) {
    return t(
      '平台做的检查每一条都是「要求保持」，而这个流程会执行动作，做没做成就看不出来：用它提目标会被拒绝。至少要有一条「期望变化」的检查。',
      'Every check the platform makes says “Must stay so”, while this Procedure takes an action, so nothing would show whether the work was done: making a goal from it is refused. At least one check has to say “Expects a change”.',
    );
  }
  return t(
    '平台做的检查每一条都是「要求保持」。有步骤会动手的话，用这个流程提目标会被拒绝，只能给勾选了「每次运行只读」的定时任务用；要能提目标，至少要有一条「期望变化」的检查。',
    'Every check the platform makes says “Must stay so”. If a step can act, making a goal from this Procedure is refused, and only a scheduled task with “Each run only reads” ticked can use it; for a goal, at least one check has to say “Expects a change”.',
  );
}

type WorkerStep = Extract<ProcedureStep, { kind: 'worker' }>;

/** The `worker` steps by the key each has in the plan ({@link procedurePlanPlaces}). */
export function procedureWorkersByKey(
  steps: readonly (ProcedureStep | null)[],
  places: ReadonlyMap<number, ProcedurePlanPlace>,
): ReadonlyMap<string, WorkerStep> {
  const workers = new Map<string, WorkerStep>();
  for (const [index, place] of places) {
    const step = steps[index];
    if (step?.kind === 'worker') workers.set(place.key, step);
  }
  return workers;
}

/**
 * UX acceptance of #722 (P3-1): what the page can already tell is wrong with a binding — publishing
 * is refused for it, using the Procedure would be too — or `null`. Only what is certain from the
 * Procedure itself: a binding from the parameters when it declares none, or from a field its
 * parameters close off (`additionalProperties: false`); one from a step that is not a `worker`
 * step of it, from the step itself (legacy 455), from a step it does not wait for, or from one
 * that declares no output contract. The rest (a
 * path's syntax, deeper fields) is the kernel's to say when the draft is published.
 */
export function procedureBindingIssue(
  binding: ProcedureBinding,
  place: ProcedurePlanPlace,
  workers: ReadonlyMap<string, WorkerStep>,
  parameters: OutputSchema | null,
  t: Translate,
): string | null {
  if (binding.from === PROCEDURE_PARAMS_SOURCE) {
    if (parameters === null) {
      return t(
        '这个流程没有声明启动参数，取不到值。',
        'This Procedure declares no parameters, so there is nothing to take.',
      );
    }
    const field = /^[A-Za-z_][A-Za-z0-9_]*/.exec(binding.path)?.[0];
    if (
      field !== undefined &&
      parameters.additionalProperties === false &&
      !Object.hasOwn(parameters.properties ?? {}, field)
    ) {
      return t(`启动参数里没有声明 ${field}。`, `The parameters do not declare ${field}.`);
    }
    return null;
  }
  const upstream = workers.get(binding.from);
  if (!upstream) {
    return t(
      `这个流程没有叫 ${binding.from} 的 Worker 步骤。`,
      `This Procedure has no Worker step named ${binding.from}.`,
    );
  }
  // Legacy 455: "add it to dependsOn" cannot fix a binding from the step itself.
  if (binding.from === place.key) {
    return t(
      '这一步取自它自己：绑定只能取自它要等的步骤。',
      'This step takes from itself; a binding takes only from a step it waits for.',
    );
  }
  if (!place.dependsOn.includes(binding.from)) {
    return t(
      `这一步不等步骤 ${binding.from} 完成，拿不到它的输出：要把它加进「要等的步骤」（JSON 里的 dependsOn），连同这一步还要等的其他步骤；写了就只等写上的，不再自动等上一步。`,
      `This step does not wait for ${binding.from}, so it cannot take its output: add it to the steps it waits for (dependsOn in the JSON), beside the others it still has to wait for; once written, it waits for those alone, no longer for the step before it.`,
    );
  }
  if (upstream.outputSchema === undefined) {
    return t(
      `步骤 ${binding.from} 没有声明输出约定，绑定只能取自声明过的输出。`,
      `Step ${binding.from} declares no output contract; a binding takes only from a declared output.`,
    );
  }
  return null;
}

const PLAN_PREFIX = 'the plan it makes: ';

/** A binding's reason as the kernel words it (`plan.ts`, `from-procedure.ts`, the binding path
 *  checks), in Chinese — `raw`, the kernel's whole problem, in English — or `null` for a reason it
 *  does not know. */
function bindingReasonText(reason: string, t: Translate, raw: string): string | null {
  if (reason === 'takes from $params, but the Procedure declares no parameters') {
    return t('取自启动参数，但这个流程没有声明启动参数', raw);
  }
  const undeclared =
    /^path "(.+)": the (output|parameters) schema does not declare "(.+)" in (.+?)(?: of step "([^"]+)")?$/.exec(
      reason,
    );
  if (undeclared) {
    const [, path, subject, field, where, step] = undeclared;
    const schema =
      subject === 'parameters'
        ? where === 'the parameters'
          ? t('启动参数里', raw)
          : t(`启动参数的 ${where} 里`, raw)
        : where === 'the output'
          ? t(`步骤 ${step ?? ''} 的输出约定里`, raw)
          : t(`步骤 ${step ?? ''} 输出的 ${where} 里`, raw);
    return t(`路径 ${path} 取不到值：${schema}没有声明 ${field}`, raw);
  }
  const notShaped =
    /^path "(.+)": (.+?) is not (an object|a list) in the (output|parameters) schema(?: of step "([^"]+)")?$/.exec(
      reason,
    );
  if (notShaped) {
    const [, path, where, shape, subject, step] = notShaped;
    const owner =
      subject === 'parameters' ? t('启动参数', raw) : t(`步骤 ${step ?? ''} 的输出`, raw);
    const what = where === `the ${subject}` ? owner : t(`${owner}的 ${where}`, raw);
    // A space after a field name, none after Chinese.
    const gap = /[\w\]"]$/.test(what) ? ' ' : '';
    return t(
      `路径 ${path} 取不到值：${what}${gap}不是${shape === 'a list' ? '列表' : '对象'}`,
      raw,
    );
  }
  const absent = /^takes from step "([^"]+)", which is not in the plan$/.exec(reason);
  if (absent) return t(`取自步骤 ${absent[1]}，但计划里没有这个步骤`, raw);
  if (reason === 'takes from this step itself — a binding takes from a step this one depends on') {
    return t('取自这一步自己，绑定只能取自它要等的步骤', raw);
  }
  const notWaited =
    /^takes from step "([^"]+)", which this step does not depend on — add it to dependsOn, beside every other step this one has to wait for: a step that says dependsOn waits for those alone$/.exec(
      reason,
    );
  if (notWaited) {
    return t(
      `取自步骤 ${notWaited[1]}，但这一步不等它完成：要把它加进「要等的步骤」（JSON 里的 dependsOn），连同这一步还要等的其他步骤；写了就只等写上的，不再自动等上一步`,
      raw,
    );
  }
  const noContract =
    /^step "([^"]+)" declares no outputSchema — a binding takes only from a declared output$/.exec(
      reason,
    );
  if (noContract) {
    return t(`步骤 ${noContract[1]} 没有声明输出约定，绑定只能取自声明过的输出`, raw);
  }
  const clash =
    /^puts its value at "([^"]+)", where (?:bindings\[(\d+)\]|the binding from step "([^"]+)") puts its own at "([^"]+)"$/.exec(
      reason,
    );
  if (clash) {
    const [, to, index, step, other] = clash;
    const whose =
      index !== undefined
        ? t(`第 ${Number(index) + 1} 个绑定`, raw)
        : t(`取自步骤 ${step} 的绑定`, raw);
    return t(`放到 ${to}，和${whose}放的 ${other} 重叠`, raw);
  }
  const written =
    /^the (input|params) already ha(?:s|ve) a value at "([^"]+)" — take it out of the \1, or bind another field$/.exec(
      reason,
    );
  if (written) {
    return written[1] === 'params'
      ? t(`写定的参数在 ${written[2]} 已经有值：把它从参数里去掉，或者绑到别的参数`, raw)
      : t(`写定的输入在 ${written[2]} 已经有值：把它从输入里去掉，或者绑到别的字段`, raw);
  }
  return null;
}

/** What is wrong with the goal's deliverable as the kernel words it (`plan.ts`
 *  `deliverableProblems`, `from-procedure.ts`), as {@link bindingReasonText} gives a binding's
 *  reason. A field is echoed as the kernel quotes it, so its name reads the same in both. */
function deliverableReasonText(problem: string, t: Translate, raw: string): string | null {
  const second =
    /^Procedure step (\d+) says the goal's deliverable is its own, and so does step "([^"]+)" — a goal has one$/.exec(
      problem,
    );
  if (second) {
    return t(`第 ${second[1]} 步和步骤 ${second[2]} 都选了交付物：一个目标只有一个交付物`, raw);
  }
  const reason = /^deliverable: (.+)$/.exec(problem)?.[1];
  if (reason === undefined) return null;
  const noContract =
    /^step "([^"]+)" declares no outputSchema — the deliverable is a field of a declared output$/.exec(
      reason,
    );
  if (noContract) {
    return t(
      `交付物：步骤 ${noContract[1]} 没有声明输出约定，交付物要是它声明过的一个输出字段`,
      raw,
    );
  }
  const undeclared =
    /^the outputSchema of step "([^"]+)" declares no property "(.+)" at its top level$/.exec(
      reason,
    );
  if (undeclared) {
    return t(`交付物：步骤 ${undeclared[1]} 的输出约定最外层没有字段 ${undeclared[2]}`, raw);
  }
  const notText =
    /^"(.+)" of step "([^"]+)" is not declared as text — the deliverable is a text a person reads \(type string\)$/.exec(
      reason,
    );
  if (notText) {
    return t(
      `交付物：步骤 ${notText[2]} 的字段 ${notText[1]} 不是文本，交付物要是给人读的一段文本`,
      raw,
    );
  }
  const optional =
    /^the outputSchema of step "([^"]+)" does not require "(.+)" — list it in required, so that the step cannot end without it$/.exec(
      reason,
    );
  if (optional) {
    return t(
      `交付物：步骤 ${optional[1]} 的字段 ${optional[2]} 不是必填，要设成必填，这一步才不会漏交`,
      raw,
    );
  }
  const hidden =
    /^every read hides what a field named "(.+)" holds — give the field another name$/.exec(reason);
  if (hidden) {
    return t(`交付物：字段名 ${hidden[1]} 像是密钥，它的内容在哪里读都会被遮住，请换个字段名`, raw);
  }
  const unseen =
    /^the name "(.+)" holds a character nobody sees — give the field a name without it$/.exec(
      reason,
    );
  if (unseen) {
    return t(`交付物：字段名 ${unseen[1]} 里有看不见的字符，请换个字段名`, raw);
  }
  return null;
}

/** A problem the kernel refused publishing for, in Chinese when it is one the kernel words the
 *  same way each time (`raw` in English) — else `null`. */
function templateProblemText(problem: string, t: Translate, raw: string): string | null {
  const binding = /^step "([^"]+)": bindings\[(\d+)\]: (.+)$/.exec(problem);
  if (binding) {
    const [, key, index, reason] = binding;
    const text = bindingReasonText(reason ?? '', t, raw);
    return text === null ? null : t(`步骤 ${key} 的第 ${Number(index) + 1} 个绑定：${text}`, raw);
  }
  const step = /^step "([^"]+)": (.+)$/.exec(problem);
  if (step) {
    const [, key, reason] = step;
    if (
      reason ===
      'the input must be an object when the step has bindings — a binding fills a field of it'
    ) {
      return t(`步骤 ${key}：有绑定时，写定的输入必须是对象，绑定是往它的字段里填值`, raw);
    }
    const missing = /^depends on "([^"]+)", which is not in the plan$/.exec(reason ?? '');
    if (missing) return t(`步骤 ${key}：要等的步骤 ${missing[1]} 不在计划里`, raw);
    return null;
  }
  const noPlan = noPlanProblem(problem);
  if (noPlan !== null)
    return t(
      procedureNoPlanText(noPlan, (zh) => zh),
      raw,
    );
  return deliverableReasonText(problem, t, raw);
}

/** Why no goal is made from a Procedure, as the kernel words it when one is asked for
 *  (`goal/from-procedure.ts`) — or `null` for a problem that is about something else. */
export function noPlanProblem(problem: string): ProcedureNoPlan | null {
  if (
    problem ===
    "the Procedure has no step that runs a Worker or takes an action — a goal's plan has at least one"
  ) {
    return { reason: 'no_step', steps: [] };
  }
  const called = /^Procedure step (\d+) calls "(.*)", (?:and this version|which is)/s.exec(problem);
  if (!called) return null;
  const reason = problem.includes('does not record which definition of it')
    ? 'not_recorded'
    : problem.includes('records no definition of it')
      ? 'unreadable'
      : problem.includes('-class — an operation step acts')
        ? 'only_looks'
        : null;
  if (reason === null) return null;
  return { reason, steps: [{ n: Number(called[1]), action: called[2] ?? '' }] };
}

/**
 * UX acceptance of #722 (P2-1): one of the problems the kernel refused publishing a Procedure for
 * (`publish_procedure`'s 400 `invalid_params`, `details.problems`), as the person reads it — in
 * Chinese when the kernel words it the same way each time, with the step's key in the plan
 * (shown on the page) and the binding's place among the step's own (1-based); otherwise as the
 * kernel wrote it. A step key or a binding counts the same in the plan it makes (`the plan it
 * makes: …`) as in the Procedure.
 */
export function procedureTemplateProblemText(problem: string, t: Translate): string {
  const own = problem.startsWith(PLAN_PREFIX) ? problem.slice(PLAN_PREFIX.length) : problem;
  return templateProblemText(own, t, problem) ?? problem;
}
