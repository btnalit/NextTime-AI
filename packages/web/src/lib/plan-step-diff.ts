import {
  type ApprovalPlanStep,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS,
  type GoalPlan,
  type GoalStepKind,
  type OperationPlanStep,
  type PlanStep,
  type StepBinding,
  type WorkerPlanStep,
  type WorkerSpec,
  type WorkerStepAcceptanceCheck,
  isWorkerPlanStep,
  planStepKind,
  visibleText,
} from '@nexttime/shared';
import { actionLabel } from './capability-labels.js';
import { clipMiddle, redactSensitive, shortId } from './format.js';
import {
  bindingSentence,
  filesFromSentence,
  planCheckSentence,
  skillRefShown,
  stableJson,
  stepKindLabel,
} from './goals.js';
import type { Translate } from './i18n.js';
import { planApproverPhrase, planWaitText, promptChange } from './step-approvals.js';

/**
 * lib/plan-step-diff (S11 GO15a; `s11-w2/go15-default-plan.md` F5): what a revision changed in each
 * step it kept the key of but redefined — field by field, from what to what — read from the two
 * plans alone (a pure projection; nothing is stored). The planner's proposal card, the plan's
 * version timeline and the revise confirm all read it, each choosing how much to show: so a
 * redefined step says 「改读 side、fetch-2 留下的文件」 rather than only that it changed.
 */

/** The WorkerSpec lists a change names entry by entry. */
export type SpecListField = 'skills' | 'gates' | 'capabilities' | 'observeScope';

/** One field of a step a revision changed. A WorkerSpec field `undefined` is one the step leaves
 *  to its Worker (for `observeScope`: no limit). */
export type StepFieldChange =
  | {
      readonly kind: 'worker';
      readonly before: WorkerPlanStep['worker'];
      readonly after: WorkerPlanStep['worker'];
    }
  /** Where the step's static input differs — places only, never values; `total` counts them all,
   *  `paths` lists the first {@link MAX_INPUT_PATHS}. `''` is the input as a whole. */
  | { readonly kind: 'input'; readonly paths: readonly string[]; readonly total: number }
  | {
      readonly kind: 'dependsOn';
      readonly added: readonly string[];
      readonly removed: readonly string[];
    }
  | { readonly kind: 'maxAttempts'; readonly before: number; readonly after: number }
  | { readonly kind: 'nested'; readonly after: boolean }
  | {
      readonly kind: 'specList';
      readonly field: SpecListField;
      readonly before: readonly string[] | undefined;
      readonly after: readonly string[] | undefined;
    }
  | {
      readonly kind: 'specModel';
      readonly before: string | undefined;
      readonly after: string | undefined;
    }
  | {
      readonly kind: 'specInstructions';
      readonly before: string | undefined;
      readonly after: string | undefined;
    }
  | {
      readonly kind: 'specTokenBudget';
      readonly before: number | undefined;
      readonly after: number | undefined;
    }
  | {
      readonly kind: 'bindings';
      readonly added: readonly StepBinding[];
      readonly removed: readonly StepBinding[];
    }
  | {
      readonly kind: 'filesFrom';
      readonly before: readonly string[];
      readonly after: readonly string[];
    }
  | { readonly kind: 'outputSchema'; readonly before: boolean; readonly after: boolean }
  | {
      readonly kind: 'acceptance';
      readonly added: readonly WorkerStepAcceptanceCheck[];
      readonly removed: readonly WorkerStepAcceptanceCheck[];
      readonly changed: readonly {
        readonly before: WorkerStepAcceptanceCheck;
        readonly after: WorkerStepAcceptanceCheck;
      }[];
    }
  | { readonly kind: 'reconcile' }
  /** GO19a-2: a checkpoint's question, who decides it, how long it waits. */
  | { readonly kind: 'checkpointPrompt'; readonly before: string; readonly after: string }
  | {
      readonly kind: 'checkpointApprover';
      readonly before: ApprovalPlanStep['approver'];
      readonly after: ApprovalPlanStep['approver'];
    }
  | {
      readonly kind: 'checkpointWait';
      readonly before: number | undefined;
      readonly after: number | undefined;
    }
  /** GO19b: an action calls another Operation, or the same one of another gate. */
  | {
      readonly kind: 'actionCall';
      readonly before: OperationPlanStep['operation'];
      readonly after: OperationPlanStep['operation'];
    }
  /** GO19b: it calls the same Operation in a definition published later. */
  | { readonly kind: 'actionDefinition' }
  /** GO19b: a param of an action — with its values: what runs is the person's to read. `undefined`
   *  on the side that has none. */
  | {
      readonly kind: 'actionParam';
      readonly name: string;
      readonly before: unknown;
      readonly after: unknown;
    }
  /** GO19: a step now of another kind. */
  | { readonly kind: 'definition'; readonly before: GoalStepKind; readonly after: GoalStepKind }
  /** The entry differs only in how it is written — a list reordered, a default spelled out. The
   *  platform still compares entries as written, so the step starts over all the same. */
  | { readonly kind: 'notation' };

/** A step the revision redefined, with what changed in it, in the order the fields are read. */
export interface StepChange {
  readonly key: string;
  readonly changes: readonly StepFieldChange[];
}

/** The input places a change lists at most. */
export const MAX_INPUT_PATHS = 10;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function inputPaths(before: unknown, after: unknown, at: string, out: string[]): void {
  if (stableJson(before) === stableJson(after)) return;
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) inputPaths(before[key], after[key], at ? `${at}.${key}` : key, out);
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    for (let index = 0; index < Math.max(before.length, after.length); index += 1) {
      inputPaths(before[index], after[index], `${at}[${index}]`, out);
    }
    return;
  }
  out.push(at);
}

const listDiff = (before: readonly string[], after: readonly string[]) => ({
  added: after.filter((item) => !before.includes(item)),
  removed: before.filter((item) => !after.includes(item)),
});

const SPEC_LISTS: readonly SpecListField[] = ['skills', 'gates', 'capabilities', 'observeScope'];

function specChanges(before: WorkerSpec | undefined, after: WorkerSpec | undefined) {
  const changes: StepFieldChange[] = [];
  const was = before ?? {};
  const now = after ?? {};
  if (was.instructions !== now.instructions) {
    changes.push({ kind: 'specInstructions', before: was.instructions, after: now.instructions });
  }
  for (const field of SPEC_LISTS) {
    if (field === 'observeScope') continue;
    if (stableJson(was[field]) !== stableJson(now[field])) {
      changes.push({ kind: 'specList', field, before: was[field], after: now[field] });
    }
  }
  if (was.model !== now.model) {
    changes.push({ kind: 'specModel', before: was.model, after: now.model });
  }
  if (stableJson(was.observeScope) !== stableJson(now.observeScope)) {
    changes.push({
      kind: 'specList',
      field: 'observeScope',
      before: was.observeScope,
      after: now.observeScope,
    });
  }
  if (was.tokenBudget !== now.tokenBudget) {
    changes.push({ kind: 'specTokenBudget', before: was.tokenBudget, after: now.tokenBudget });
  }
  return changes;
}

function dependsOnChange(before: PlanStep, after: PlanStep): readonly StepFieldChange[] {
  const dependsOn = listDiff(before.dependsOn ?? [], after.dependsOn ?? []);
  return dependsOn.added.length > 0 || dependsOn.removed.length > 0
    ? [{ kind: 'dependsOn', ...dependsOn }]
    : [];
}

function checkpointChanges(
  before: ApprovalPlanStep,
  after: ApprovalPlanStep,
): readonly StepFieldChange[] {
  const changes: StepFieldChange[] = [];
  if (before.prompt !== after.prompt) {
    changes.push({ kind: 'checkpointPrompt', before: before.prompt, after: after.prompt });
  }
  const approver = ({ approver: said }: ApprovalPlanStep) =>
    stableJson(
      said.kind === 'gate'
        ? { ...said, requesterMayDecide: said.requesterMayDecide === true }
        : said,
    );
  if (approver(before) !== approver(after)) {
    changes.push({ kind: 'checkpointApprover', before: before.approver, after: after.approver });
  }
  const wait = ({ timeoutSeconds }: ApprovalPlanStep) =>
    timeoutSeconds ?? DEFAULT_STEP_APPROVAL_TIMEOUT_SECONDS;
  if (wait(before) !== wait(after)) {
    changes.push({
      kind: 'checkpointWait',
      before: before.timeoutSeconds,
      after: after.timeoutSeconds,
    });
  }
  return [...changes, ...dependsOnChange(before, after)];
}

function actionChanges(
  before: OperationPlanStep,
  after: OperationPlanStep,
): readonly StepFieldChange[] {
  const changes: StepFieldChange[] = [];
  const [was, now] = [before.operation, after.operation];
  if (was.gatekeeperId !== now.gatekeeperId || was.name !== now.name) {
    changes.push({ kind: 'actionCall', before: was, after: now });
  } else if (was.digest !== now.digest) {
    changes.push({ kind: 'actionDefinition' });
  }
  const [old, next] = [before.params ?? {}, after.params ?? {}];
  // Only what the params hold themselves: a param may be called `constructor`.
  const held = (params: Record<string, unknown>, name: string) =>
    Object.hasOwn(params, name) ? params[name] : undefined;
  for (const name of [...new Set([...Object.keys(old), ...Object.keys(next)])].sort()) {
    const [was, now] = [held(old, name), held(next, name)];
    if (stableJson(was) === stableJson(now)) continue;
    changes.push({ kind: 'actionParam', name, before: was, after: now });
  }
  return [
    ...changes,
    ...bindingsChange(before, after),
    ...dependsOnChange(before, after),
    ...attemptsChange(before, after),
    ...checksChange(before, after),
  ];
}

type ActingStep = WorkerPlanStep | OperationPlanStep;

function attemptsChange(before: ActingStep, after: ActingStep): readonly StepFieldChange[] {
  const was = before.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const now = after.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  return was === now ? [] : [{ kind: 'maxAttempts', before: was, after: now }];
}

function bindingsChange(before: ActingStep, after: ActingStep): readonly StepFieldChange[] {
  const byText = (bindings: readonly StepBinding[] | undefined) =>
    new Map((bindings ?? []).map((binding) => [stableJson(binding), binding]));
  const [old, next] = [byText(before.bindings), byText(after.bindings)];
  const added = [...next].filter(([key]) => !old.has(key)).map(([, binding]) => binding);
  const removed = [...old].filter(([key]) => !next.has(key)).map(([, binding]) => binding);
  return added.length > 0 || removed.length > 0 ? [{ kind: 'bindings', added, removed }] : [];
}

/** The step's own acceptance checks, and how an action of unknown outcome is checked. */
function checksChange(before: ActingStep, after: ActingStep): readonly StepFieldChange[] {
  const changes: StepFieldChange[] = [];
  const old = new Map((before.acceptance ?? []).map((check) => [check.key, check]));
  const next = new Map((after.acceptance ?? []).map((check) => [check.key, check]));
  const checks = {
    added: [...next.values()].filter((check) => !old.has(check.key)),
    removed: [...old.values()].filter((check) => !next.has(check.key)),
    changed: [...next.values()].flatMap((check) => {
      const was = old.get(check.key);
      return was && stableJson(was) !== stableJson(check) ? [{ before: was, after: check }] : [];
    }),
  };
  if (checks.added.length + checks.removed.length + checks.changed.length > 0) {
    changes.push({ kind: 'acceptance', ...checks });
  }
  if (stableJson(before.reconcile) !== stableJson(after.reconcile)) {
    changes.push({ kind: 'reconcile' });
  }
  return changes;
}

/** What changed in one step kept under its key — empty when nothing did. */
export function stepFieldChanges(before: PlanStep, after: PlanStep): readonly StepFieldChange[] {
  const changes: StepFieldChange[] = [];
  if (before.kind === 'approval' && after.kind === 'approval') {
    return checkpointChanges(before, after);
  }
  if (before.kind === 'operation' && after.kind === 'operation') {
    return actionChanges(before, after);
  }
  if (!isWorkerPlanStep(before) || !isWorkerPlanStep(after)) {
    return stableJson(before) === stableJson(after)
      ? []
      : [{ kind: 'definition', before: planStepKind(before), after: planStepKind(after) }];
  }
  if (stableJson(before.worker) !== stableJson(after.worker)) {
    changes.push({ kind: 'worker', before: before.worker, after: after.worker });
  }
  const paths: string[] = [];
  inputPaths(before.input, after.input, '', paths);
  if (paths.length > 0) {
    changes.push({ kind: 'input', paths: paths.slice(0, MAX_INPUT_PATHS), total: paths.length });
  }
  changes.push(...dependsOnChange(before, after));
  changes.push(...attemptsChange(before, after));
  if ((before.nested === true) !== (after.nested === true)) {
    changes.push({ kind: 'nested', after: after.nested === true });
  }
  changes.push(...specChanges(before.spec, after.spec));
  changes.push(...bindingsChange(before, after));
  if (stableJson(before.filesFrom ?? []) !== stableJson(after.filesFrom ?? [])) {
    changes.push({
      kind: 'filesFrom',
      before: before.filesFrom ?? [],
      after: after.filesFrom ?? [],
    });
  }
  if (stableJson(before.outputSchema) !== stableJson(after.outputSchema)) {
    changes.push({
      kind: 'outputSchema',
      before: before.outputSchema !== undefined,
      after: after.outputSchema !== undefined,
    });
  }
  changes.push(...checksChange(before, after));
  return changes;
}

/** Every step of `after` kept under its key from `before` but redefined, in `after`'s order — the
 *  same steps `planDiff` lists as changed. */
export function planStepDiff(before: GoalPlan, after: GoalPlan): readonly StepChange[] {
  const old = new Map(before.steps.map((step) => [step.key, step]));
  return after.steps.flatMap((step) => {
    const was = old.get(step.key);
    if (!was) return [];
    if (stableJson(was) === stableJson(step)) return [];
    const changes = stepFieldChanges(was, step);
    return [{ key: step.key, changes: changes.length > 0 ? changes : [{ kind: 'notation' }] }];
  });
}

// ---------------------------------------------------------------------------------------------
// As the page says it
// ---------------------------------------------------------------------------------------------

/** What a change's sentence names by name: gates and Workers. */
export interface StepChangeNames {
  readonly gateNames: ReadonlyMap<string, string>;
  /** WorkerDefinition names by id, where the page has them. */
  readonly workerNames?: ReadonlyMap<string, string>;
}

const joinZh = (items: readonly string[]) => items.join('、');
const joinEn = (items: readonly string[]) => items.join(', ');

const SPEC_LIST_LABEL: Readonly<Record<SpecListField, readonly [string, string]>> = {
  skills: ['Skill', 'Skills'],
  gates: ['门', 'Gates'],
  capabilities: ['能力范围', 'Capabilities'],
  observeScope: ['读取范围', 'Read scope'],
};

function listItemsShown(
  field: SpecListField,
  items: readonly string[],
  names: StepChangeNames,
  t: Translate,
): readonly string[] {
  switch (field) {
    case 'skills':
      return items.map(skillRefShown);
    case 'capabilities':
      return items.map((name) => actionLabel(name, t));
    case 'gates':
    case 'observeScope':
      return items.map((id) => names.gateNames.get(id) ?? shortId(id));
  }
}

/** UX P3-2 on #889: what a list set to nothing means for the step, field by field. */
function specListEmpty(field: SpecListField, t: Translate): string {
  switch (field) {
    case 'skills':
      return t('这一步不装载 Skill', 'the step mounts no Skill');
    case 'gates':
      return t('这一步不作用于任何门', 'the step acts on no gate');
    case 'capabilities':
      return t(
        '这一步只有每个 Worker 都有的几项基础能力',
        'the step holds only what every Worker has',
      );
    case 'observeScope':
      return t('这一步不能读取任何门', 'the step may read no gate');
  }
}

function specListText(
  change: Extract<StepFieldChange, { kind: 'specList' }>,
  names: StepChangeNames,
  t: Translate,
): string {
  const [label, en] = SPEC_LIST_LABEL[change.field];
  // A Latin label (Skill) keeps the space before Chinese that follows it; a Chinese one takes none.
  const zh = /[A-Za-z]$/.test(label) ? `${label} ` : label;
  const empty = specListEmpty(change.field, t);
  const shown = (items: readonly string[]) => listItemsShown(change.field, items, names, t);
  const scope = change.field === 'observeScope';
  if (change.after === undefined) {
    return scope
      ? t('读取范围改回不限', 'Read scope lifted: no limit')
      : t(`${zh}改回沿用 Worker 定义`, `${en} back to the Worker’s own`);
  }
  if (change.before === undefined) {
    if (change.after.length === 0) {
      return scope
        ? `${t('读取范围改为空：', 'Read scope set to none: ')}${empty}${t('（原来不限）', ' (no limit before)')}`
        : `${t(`${zh}改为空：`, `${en} set to none: `)}${empty}${t('（原来沿用 Worker 定义）', ' (the Worker’s own before)')}`;
    }
    return scope
      ? t(
          `读取范围限定为门 ${joinZh(shown(change.after))}（原来不限）`,
          `Read scope limited to ${joinEn(shown(change.after))} (no limit before)`,
        )
      : t(
          `${zh}改为 ${joinZh(shown(change.after))}（原来沿用 Worker 定义）`,
          `${en} set to ${joinEn(shown(change.after))} (the Worker’s own before)`,
        );
  }
  if (change.after.length === 0) {
    return `${t(`${zh}改为空：`, `${en} set to none: `)}${empty}`;
  }
  const { added, removed } = listDiff(change.before, change.after);
  if (added.length === 0 && removed.length === 0) {
    return t(`${zh}的顺序改了`, `${en} reordered`);
  }
  const zhParts = [
    ...(added.length > 0 ? [`加上 ${joinZh(shown(added))}`] : []),
    ...(removed.length > 0 ? [`去掉 ${joinZh(shown(removed))}`] : []),
  ];
  const enParts = [
    ...(added.length > 0 ? [`adds ${joinEn(shown(added))}`] : []),
    ...(removed.length > 0 ? [`drops ${joinEn(shown(removed))}`] : []),
  ];
  return t(`${zh}${zhParts.join('，')}`, `${en}: ${enParts.join('; ')}`);
}

function workerShown(ref: WorkerPlanStep['worker'], names: StepChangeNames): string {
  const name = names.workerNames?.get(ref.definitionId) ?? shortId(ref.definitionId);
  return `${name} v${ref.version}`;
}

/** How long a param's value, or its name, reads in a change before it is clipped. */
const PARAM_VALUE_MAX = 80;

/** A param's value as a change shows it — masked by its name too, as every read of params is. */
function paramShown(name: string, value: unknown): string {
  const shown = (redactSensitive({ [name]: value }) as Record<string, unknown>)[name];
  return visibleText(clipMiddle(JSON.stringify(shown), PARAM_VALUE_MAX));
}

/** A param's name, or a place in an input, as a change shows it: whoever wrote the plan chose it, so
 *  anything but a plain name is quoted, clipped and made visible as a value is. */
function nameShown(name: string): string {
  const plain = /^[\w.[\]-]+$/.test(name);
  return visibleText(clipMiddle(plain ? name : JSON.stringify(name), PARAM_VALUE_MAX));
}

/** One change as a sentence (no full stop): 「改读 side、fetch-2 留下的文件（原来读 fetch）」. */
export function stepFieldChangeText(
  change: StepFieldChange,
  names: StepChangeNames,
  t: Translate,
): string {
  switch (change.kind) {
    case 'worker':
      return change.before.definitionId === change.after.definitionId
        ? t(
            `Worker 改用第 ${change.after.version} 版（原来第 ${change.before.version} 版）`,
            `Worker version v${change.before.version} → v${change.after.version}`,
          )
        : t(
            `换了 Worker：${workerShown(change.before, names)} → ${workerShown(change.after, names)}`,
            `Another Worker: ${workerShown(change.before, names)} → ${workerShown(change.after, names)}`,
          );
    case 'input': {
      const places = change.paths.map((path) =>
        path === '' ? t('整个输入', 'the whole input') : nameShown(path),
      );
      const more = change.total - change.paths.length;
      return t(
        `输入改了：${joinZh(places)}${more > 0 ? ` 等 ${change.total} 处` : ''}`,
        `Input changed at ${joinEn(places)}${more > 0 ? ` and ${more} more` : ''}`,
      );
    }
    case 'dependsOn': {
      const zh = [
        ...(change.added.length > 0 ? [`加上 ${joinZh(change.added)}`] : []),
        ...(change.removed.length > 0 ? [`去掉 ${joinZh(change.removed)}`] : []),
      ];
      const en = [
        ...(change.added.length > 0 ? [`adds ${joinEn(change.added)}`] : []),
        ...(change.removed.length > 0 ? [`drops ${joinEn(change.removed)}`] : []),
      ];
      return t(`前置步骤${zh.join('，')}`, `Earlier steps: ${en.join('; ')}`);
    }
    case 'maxAttempts':
      return t(
        `最多尝试次数 ${change.before} → ${change.after}`,
        `At most ${change.before} → ${change.after} attempts`,
      );
    case 'nested':
      return change.after
        ? t('改为可以起子 Worker', 'Now starts child Workers')
        : t('不再起子 Worker', 'No longer starts child Workers');
    case 'specList':
      return specListText(change, names, t);
    case 'specModel':
      if (change.after === undefined) {
        return t('模型改回沿用 Worker 定义', 'Model back to the Worker’s own');
      }
      return change.before === undefined
        ? t(
            `模型设为 ${change.after}（原来沿用 Worker 定义）`,
            `Model set to ${change.after} (the Worker’s own before)`,
          )
        : t(`模型 ${change.before} → ${change.after}`, `Model ${change.before} → ${change.after}`);
    case 'specInstructions':
      return change.before === undefined
        ? t('加上这一步的职责说明', 'Adds a responsibility for this step')
        : change.after === undefined
          ? t('去掉这一步的职责说明', 'Drops the step’s responsibility')
          : t('这一步的职责说明改了', 'The step’s responsibility changed');
    case 'specTokenBudget':
      if (change.after === undefined) {
        return t(
          '去掉每次尝试的 Token 上限（只受目标预算限制）',
          'Drops the token cap per attempt (only the goal’s budget caps it)',
        );
      }
      return change.before === undefined
        ? t(
            `每次尝试的 Token 上限设为 ${change.after.toLocaleString()}`,
            `Token cap per attempt set to ${change.after.toLocaleString()}`,
          )
        : t(
            `每次尝试的 Token 上限 ${change.before.toLocaleString()} → ${change.after.toLocaleString()}`,
            `Token cap per attempt ${change.before.toLocaleString()} → ${change.after.toLocaleString()}`,
          );
    case 'bindings': {
      const zh = [
        ...change.added.map((binding) => `加上「${bindingSentence(binding, t)}」`),
        ...change.removed.map((binding) => `去掉「${bindingSentence(binding, t)}」`),
      ];
      const en = [
        ...change.added.map((binding) => `adds “${bindingSentence(binding, t)}”`),
        ...change.removed.map((binding) => `drops “${bindingSentence(binding, t)}”`),
      ];
      return t(
        `取自前面步骤的输入：${zh.join('，')}`,
        `Inputs from earlier steps: ${en.join('; ')}`,
      );
    }
    case 'filesFrom':
      if (change.after.length === 0) {
        return t(
          `不再读取步骤 ${joinZh(change.before)} 留下的文件`,
          `No longer reads the files left by ${joinEn(change.before)}`,
        );
      }
      return change.before.length === 0
        ? filesFromSentence(change.after, t)
        : t(
            `改读 ${joinZh(change.after)} 留下的文件（原来读 ${joinZh(change.before)}）`,
            `Reads the files left by ${joinEn(change.after)} instead (was ${joinEn(change.before)})`,
          );
    case 'outputSchema':
      return !change.before
        ? t('设了输出约定', 'Sets an output contract')
        : !change.after
          ? t('去掉输出约定', 'Drops its output contract')
          : t('输出约定改了', 'Its output contract changed');
    case 'acceptance': {
      const sentence = (check: WorkerStepAcceptanceCheck) =>
        planCheckSentence(check, names.gateNames, t);
      const zh = [
        ...change.added.map((check) => `新增「${sentence(check)}」`),
        ...change.removed.map((check) => `去掉「${sentence(check)}」`),
        ...change.changed.map(
          ({ before, after }) => `${after.key} 从「${sentence(before)}」改为「${sentence(after)}」`,
        ),
      ];
      const en = [
        ...change.added.map((check) => `adds “${sentence(check)}”`),
        ...change.removed.map((check) => `drops “${sentence(check)}”`),
        ...change.changed.map(
          ({ before, after }) => `${after.key} from “${sentence(before)}” to “${sentence(after)}”`,
        ),
      ];
      return t(`这一步的验收：${zh.join('，')}`, `The step’s checks: ${en.join('; ')}`);
    }
    case 'reconcile':
      return t('动作的核对声明改了', 'How its actions are reconciled changed');
    case 'checkpointPrompt': {
      const [before, after] = promptChange(change.before, change.after);
      if (before === after) {
        return t('问题只改了换行', 'Only the question’s line breaks changed');
      }
      return t(`改问「${after}」（原来问「${before}」）`, `Asks “${after}” (was “${before}”)`);
    }
    case 'checkpointApprover': {
      const who = (approver: ApprovalPlanStep['approver']) =>
        planApproverPhrase(approver, names.gateNames, t);
      return t(
        `改由${who(change.after)}决定（原来是${who(change.before)}）`,
        `Decided by ${who(change.after)} (was ${who(change.before)})`,
      );
    }
    case 'checkpointWait': {
      const wait = (timeoutSeconds: number | undefined) =>
        planWaitText(timeoutSeconds === undefined ? {} : { timeoutSeconds }, t);
      return t(
        `最多等 ${wait(change.before)} → ${wait(change.after)}`,
        `Waits at most ${wait(change.before)} → ${wait(change.after)}`,
      );
    }
    case 'actionCall': {
      const gate = (id: string) => names.gateNames.get(id) ?? shortId(id);
      const call = ({ gatekeeperId, name }: OperationPlanStep['operation']) =>
        t(`门「${gate(gatekeeperId)}」上的 ${name}`, `${name} on gate “${gate(gatekeeperId)}”`);
      return t(
        `改为执行${call(change.after)}（原来是${call(change.before)}）`,
        `Runs ${call(change.after)} instead (was ${call(change.before)})`,
      );
    }
    case 'actionDefinition':
      return t(
        '换成这个动作后来发布的定义',
        'Uses a definition of its action published later than the plan’s',
      );
    case 'actionParam': {
      const name = nameShown(change.name);
      const before = change.before === undefined ? null : paramShown(change.name, change.before);
      const after = change.after === undefined ? null : paramShown(change.name, change.after);
      if (before !== null && before === after) {
        return t(
          `参数 ${name} 改了（值被遮住或太长，这里看不出差别）`,
          `Param ${name} changed (its value is masked or too long to tell apart here)`,
        );
      }
      return before === null
        ? t(`加上参数 ${name}：${after}`, `Param ${name} added: ${after}`)
        : after === null
          ? t(`去掉参数 ${name}（原来是 ${before}）`, `Param ${name} dropped (was ${before})`)
          : t(`参数 ${name}：${before} → ${after}`, `Param ${name}: ${before} → ${after}`);
    }
    case 'definition':
      return t(
        `从${stepKindLabel(change.before, t)}改成${stepKindLabel(change.after, t)}`,
        `Kind of step: ${stepKindLabel(change.before, t).toLowerCase()} → ${stepKindLabel(change.after, t).toLowerCase()}`,
      );
    case 'notation':
      return t(
        '只改了写法（比如顺序，或写明了默认值），内容没变',
        'Only how it is written changed (an order, or a default spelled out)',
      );
  }
}

/** A redefined step's changes in one line, for a confirm: 「改读 side 留下的文件；模型 a → b」. */
export function stepChangeLine(change: StepChange, names: StepChangeNames, t: Translate): string {
  return change.changes.map((field) => stepFieldChangeText(field, names, t)).join(t('；', '; '));
}
