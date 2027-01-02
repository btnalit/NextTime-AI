import type { OperationPlanStep, StepBinding, StepRemoval, StepRunWire } from '@nexttime/shared';
import { stableJson } from './goals.js';
import type { Translate } from './i18n.js';

/**
 * lib/goal-action-draft (GO19b, docs/procedure-steps-in-goals-design-2026-12-22.md §7.1, §11): an
 * action of a plan — one call the platform makes itself — as the plan editor holds it
 * (`lib/goal-plan-draft.ts`, `StepDraft`). The gate and its action are picked from the published
 * ones, the params filled in one by one; a value taken from an earlier step's output can be let go,
 * the rest (the step's own checks, how an unknown outcome is checked) stays as the plan has it.
 *
 * The plan names the definition the action had when the step was written (`operation.digest`,
 * I-G13). The editor keeps it: a step changed here while its action was published in another
 * definition is refused unless the person says to take the one published now (`latest`), so nobody
 * signs for a definition they were not told of.
 */
export interface ActionDraft {
  /** `''` until one is picked. */
  readonly gatekeeperId: string;
  readonly operationName: string;
  /** The params as JSON text; `''`: none. */
  readonly paramsText: string;
  readonly bindings: readonly StepBinding[];
  /** Take the definition published now, whatever the plan names. */
  readonly latest: boolean;
}

export type ActionField = 'gate' | 'operation' | 'params' | 'definition';

export const EMPTY_ACTION_DRAFT: ActionDraft = {
  gatekeeperId: '',
  operationName: '',
  paramsText: '',
  bindings: [],
  latest: false,
};

const paramsTextOf = (params: OperationPlanStep['params']): string =>
  params === undefined ? '' : JSON.stringify(params, null, 2);

export function actionDraftOf(step: OperationPlanStep): ActionDraft {
  return {
    gatekeeperId: step.operation.gatekeeperId,
    operationName: step.operation.name,
    paramsText: paramsTextOf(step.params),
    bindings: step.bindings ?? [],
    latest: false,
  };
}

/** The params a draft's JSON text stands for; `null` when it is not a JSON object. */
export function actionParams(
  text: string,
): { readonly params: Record<string, unknown> | undefined } | null {
  if (text.trim() === '') return { params: undefined };
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { params: parsed as Record<string, unknown> }
      : null;
  } catch {
    return null;
  }
}

/** What the editor holds of a step beside the action: its key and its place in the plan. */
export interface ActionPlace {
  readonly key: string;
  readonly dependsOn: readonly string[] | undefined;
  readonly maxAttempts: number | undefined;
}

/** The step a draft stands for, `null` while its params are no JSON object. Left as the plan in
 *  force has it, it is that very object: the kernel takes a step sent as read as unchanged, and only
 *  then keeps what a read masked, its definition and its progress. */
export function actionStepOf(
  place: ActionPlace,
  draft: ActionDraft,
  original: OperationPlanStep | null,
): OperationPlanStep | null {
  const read = original === null ? null : actionDraftOf(original);
  const called =
    read !== null &&
    draft.gatekeeperId === read.gatekeeperId &&
    draft.operationName === read.operationName;
  const params = actionParams(draft.paramsText);
  if (params === null) return null;
  const paramsRead =
    original !== null && stableJson(params.params ?? null) === stableJson(original.params ?? null);
  if (
    original !== null &&
    read !== null &&
    called &&
    paramsRead &&
    !draft.latest &&
    draft.bindings.length === read.bindings.length &&
    place.key === original.key &&
    place.dependsOn === original.dependsOn &&
    place.maxAttempts === original.maxAttempts
  ) {
    return original;
  }
  const digest = called && !draft.latest ? original?.operation.digest : undefined;
  const { dependsOn, maxAttempts } = place;
  return {
    key: place.key,
    kind: 'operation',
    operation: {
      gatekeeperId: draft.gatekeeperId,
      name: draft.operationName.trim(),
      ...(digest === undefined ? {} : { digest }),
    },
    ...(params.params === undefined ? {} : { params: params.params }),
    ...(draft.bindings.length === 0 ? {} : { bindings: [...draft.bindings] }),
    ...(dependsOn === undefined ? {} : { dependsOn: [...dependsOn] }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(original?.reconcile === undefined ? {} : { reconcile: original.reconcile }),
    ...(original?.acceptance === undefined ? {} : { acceptance: original.acceptance }),
  };
}

/** What the kernel would certainly refuse in an action. Params that still hold what a read only
 *  showed (`[redacted]`, `\u{…}`) are `lib/goal-plan-draft`'s to say, as for every other text, and
 *  so is a step it takes from and does not wait for. */
export function actionProblems(draft: ActionDraft, t: Translate): ReadonlyMap<ActionField, string> {
  const problems = new Map<ActionField, string>();
  if (draft.gatekeeperId.trim() === '') problems.set('gate', t('选一道门。', 'Pick a gate.'));
  if (draft.operationName.trim() === '') {
    problems.set('operation', t('选一个动作。', 'Pick an action.'));
  }
  const params = actionParams(draft.paramsText);
  if (params === null) {
    problems.set(
      'params',
      t(
        '参数要写成一个 JSON 对象，比如 {"host": "web-1"}。',
        'The params must be a JSON object, like {"host": "web-1"}.',
      ),
    );
  }
  const both = draft.bindings.filter(({ to }) => writtenAt(params?.params ?? {}, to));
  if (both.length > 0) {
    const names = both.map((binding) => binding.to);
    problems.set(
      'params',
      t(
        `${names.join('、')} 取自前面步骤的结果，参数里又写了值：从参数里去掉它，或者改为自己填。`,
        `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} taken from an earlier step’s result, and the params hold a value too: take it out of the params, or fill it in instead.`,
      ),
    );
  }
  return problems;
}

/** Whether the params already hold something where a binding to `to` puts its value: that field, or
 *  one on the way to it that is no object (`application/goal/plan.ts` `writtenValueAt`). */
function writtenAt(params: Record<string, unknown>, to: string): boolean {
  const [field = '', ...rest] = to.split('.');
  if (!Object.hasOwn(params, field)) return false;
  const value = params[field];
  return rest.length === 0 || value === null || typeof value !== 'object' || Array.isArray(value)
    ? true
    : writtenAt(value as Record<string, unknown>, rest.join('.'));
}

/** The field of an action one of the kernel's plan problems is about — a path below the step
 *  (`operation.name`, `params.host`) or its wording (`operation: …`); `null` for the step as a
 *  whole. */
export function actionProblemField(what: string): ActionField | null {
  if (DEFINITION_REPLACED.test(what)) return 'definition';
  if (/^operation\.gatekeeperId\b/.test(what)) return 'gate';
  if (/^operation: Gatekeeper\b/.test(what)) return 'gate';
  if (/^operation\b/.test(what)) return 'operation';
  if (/^(?:params|bindings)\b/.test(what)) return 'params';
  return null;
}

/** `application/goal/plan.ts` `pinnedOperation`: the action is published in another definition than
 *  the one the step names. */
const DEFINITION_REPLACED = /^operation: .* is not published in the definition the step names\b/;

/** What to do about it here: the editor's own words, for the kernel's are for whoever writes the
 *  entry itself. */
export function definitionReplacedText(t: Translate): string {
  return t(
    '这个动作的定义在计划定下之后换过。改了这一步，就要改用现在发布的定义：勾上下面这一项，或者把这一步改回原样。',
    'The definition of this action was replaced after the plan was made. Once this step is changed it has to use the one published now: tick the box below, or put the step back as it was.',
  );
}

/** Whether the action of a step reached its gate already — surely (`ran`), right now (`running`),
 *  or nobody knows (`unknown`): the same step written otherwise is a new one, and acts again
 *  (design §9.8). */
export type ActionRan = 'ran' | 'running' | 'unknown';

export function actionRan(run: StepRunWire | undefined): ActionRan | null {
  const actions = (run?.actions ?? []).filter(
    (action) => action.reconciliation !== 'effect_absent',
  );
  if (actions.some((action) => RAN.has(action.status) || action.reconciliation === 'effect_seen')) {
    return 'ran';
  }
  if (actions.some((action) => action.status === 'executing')) return 'running';
  return actions.some((action) => action.failureKind === 'outcome_unknown') ? 'unknown' : null;
}

const RAN: ReadonlySet<string> = new Set(['executed', 'verified']);

/** What a step that acts already comes to when a revision writes it otherwise, as the end of a
 *  sentence about it. */
function actsAgainText(ran: ActionRan, t: Translate): string {
  switch (ran) {
    case 'ran':
      return t(
        '它的动作已经执行过一次，会再执行一次',
        'its action ran once already, and runs again',
      );
    case 'running':
      return t(
        '它的动作正在执行，会执行完，结果只记录；轮到它时会再执行一次',
        'its action is running and runs to its end, its result only recorded; when the plan gets there it runs again',
      );
    case 'unknown':
      return t(
        '它的动作可能已经执行过（还没有确定的结果），会再执行一次',
        'its action may have run already (its outcome is not known), and runs again',
      );
  }
}

/** The same of a step a revision takes out. */
function leftBehindText(ran: ActionRan, t: Translate): string {
  switch (ran) {
    case 'ran':
      return t(
        '它的动作已经执行过，移除不会撤销它做的事',
        'its action ran already; removing the step undoes none of it',
      );
    case 'running':
      return t(
        '它的动作正在执行，会执行完，结果只记录',
        'its action is running and runs to its end; the result is recorded only',
      );
    case 'unknown':
      return t(
        '它的动作可能已经执行过（还没有确定的结果），移除不会撤销它做的事',
        'its action may have run already (its outcome is not known); removing the step undoes none of it',
      );
  }
}

/** What a revision makes of an action whose step it takes out or changes, as the end of a sentence
 *  about the step — `null` when there is nothing to say — and whether what it does may come to be
 *  done twice. `asked`: its action was asked for and has not run yet; `removal`: what the person
 *  chose for that one (withdrawn unless they let it go its way). */
export function actionFate(
  {
    ran,
    asked,
    removal,
  }: {
    readonly ran: ActionRan | null;
    readonly asked: boolean;
    readonly removal: StepRemoval | undefined;
  },
  step: 'removed' | 'changed',
  t: Translate,
): { readonly text: string | null; readonly twice: boolean } {
  const released = asked && (removal?.release ?? []).length > 0;
  const left = !asked
    ? []
    : [
        released
          ? t(
              '已经发起的动作照常审批和执行，结果只记录，不再推进后面的步骤',
              'the action already asked for is approved and run as usual; its result is recorded, and nothing after it moves on',
            )
          : t('撤回它还没执行的动作', 'its action, not yet run, is withdrawn'),
      ];
  const then =
    step === 'removed'
      ? ran === null
        ? []
        : [leftBehindText(ran, t)]
      : [
          ran !== null
            ? actsAgainText(ran, t)
            : released
              ? t(
                  '它有了结果以后按新的再发起一次，两个都批准会执行两次',
                  'once that is settled it is asked for again as changed: approve both and it runs twice',
                )
              : t('轮到它时按新的发起', 'it is asked for as changed when the plan gets there'),
        ];
  const parts = [...left, ...then];
  return {
    text: parts.length === 0 ? null : parts.join(t('；', '; ')),
    twice: step === 'changed' && (ran !== null || released),
  };
}
