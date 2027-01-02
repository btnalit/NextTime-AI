import {
  type OutputSchema,
  PROCEDURE_PARAMS_SOURCE,
  type ProcedureBinding,
  type ProcedureStep,
  ProcedureStepSchema,
  type StepBinding,
  StepOutputSchemaSchema,
  procedureDefaultDependsOn,
} from '@nexttime/shared';
import { checkIntent } from './check-baselines.js';
import { bindingSentence } from './goals.js';
import type { Translate } from './i18n.js';

/**
 * lib/procedure-template (S11 GO5d-2): a Procedure as the template a goal's plan is made from
 * (`propose_goal`'s `fromProcedure`; the kernel's `application/goal/from-procedure.ts`), in the
 * sentences the catalog's Procedure page shows — which step of the plan each step becomes and what
 * it waits for, where its inputs come from (an earlier step's output, or the parameters the goal is
 * proposed with), and who checks each `verify` step. The defaults are the kernel's: a plan step's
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
    `the step before it, ${previous}, and ${list}, which it takes values from, are`,
  );
}

/** 「输入 site 来自启动参数的 site」, or a plan binding's sentence. */
export function procedureBindingSentence(binding: ProcedureBinding, t: Translate): string {
  if (binding.from === PROCEDURE_PARAMS_SOURCE) {
    return t(
      `输入 ${binding.to} 来自启动参数的 ${binding.path}`,
      `Input ${binding.to} comes from ${binding.path} of the parameters`,
    );
  }
  return bindingSentence(binding as StepBinding, t);
}

/** Why the Procedure makes no goal plan — a step the kernel cannot make a goal step of, or no
 *  `worker` step — or `null` when it makes one (subject to the plan's checks then). */
export function procedureNoPlanReason(
  steps: readonly (ProcedureStep | null)[],
): 'manual_step' | 'no_worker' | null {
  if (steps.some((step) => step?.kind === 'operation' || step?.kind === 'approval')) {
    return 'manual_step';
  }
  return steps.some((step) => step?.kind === 'worker') ? null : 'no_worker';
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
  const intents = steps.flatMap((step) => {
    const intent = step?.kind === 'verify' && step.check ? checkIntent(step.check) : null;
    return intent === null ? [] : [intent];
  });
  if (intents.length === 0 || intents.includes('change')) return null;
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
    /^the input already has a value at "([^"]+)" — take it out of the input, or bind another field$/.exec(
      reason,
    );
  if (written) {
    return t(`写定的输入在 ${written[1]} 已经有值：把它从输入里去掉，或者绑到别的字段`, raw);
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
  if (problem === "the Procedure has no worker step — a goal's plan runs at least one Worker") {
    return t('这个流程没有 Worker 步骤：目标的计划至少要运行一个 Worker', raw);
  }
  return deliverableReasonText(problem, t, raw);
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
