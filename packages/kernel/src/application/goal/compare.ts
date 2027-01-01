import {
  type ObserveCompareDeclaration,
  type ObserveCompareRelation,
  PREDICATE_VALUE_MAX_BYTES,
  type ReadingComparisonWire,
  SECRET_FIELD_MASK,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { findSuspectedSecrets, redactSuspectedSecrets } from '../../governance/redaction/index.js';
import {
  type ComparedSource,
  comparePathProblems,
  pathLiterals,
  readsFieldNeverThere,
  selectPath,
} from '../../substrate/epistemic/index.js';
import { readStepAttemptOutput } from '../task/index.js';

/**
 * application/goal/compare (OC-1, docs/reading-compare-check-design-2026-12-31.md §5.2): the two
 * values of a reading-compare check (`observe_compare`) — the one the step's Worker reported, and
 * the one the platform saw — and what they are to each other. `acceptance-check.ts` makes the look
 * and settles the row; what the check may say is `plan.ts`'s.
 *
 * **One rule for both sides** ({@link takeComparedValue}, I-OC5). A value is taken from the content
 * as the platform keeps it, redacted (`redactSuspectedSecrets`, `secretFields`): the step's output,
 * the gate's answer. Redacting makes different secrets the same mark and a filter over one miss, so
 * a value is not seen when evaluating its path read a place that holds the mark — in a value or in
 * a field's name, whoever put it there, the gate included — when it holds the mark itself, or when
 * it looks like a credential once taken. Judged while the path is evaluated, not by its names:
 * `values(db)` and `to_string(db)` name no field. What the path reads is never the hidden content,
 * so no outcome says anything of it.
 *
 * Nor is a value seen when the path reads a field no object there has (I-OC10), selects nothing,
 * selects more than {@link PREDICATE_VALUE_MAX_BYTES}, or selects something the relation does not
 * take. Each side has its own codes ({@link ComparedSide} in front); none says the value.
 *
 * **The relation** is settled once both are seen: {@link comparedValuesAgree}. The database judges
 * the two again as the row settles, both ways (goal/0030).
 */

/** The side of a check a value, or a code, is of. */
export type ComparedSide = 'reading' | 'observed';

const SOURCE_OF: Readonly<Record<ComparedSide, ComparedSource>> = {
  reading: 'output',
  observed: 'answer',
};

/** The `last_error` of a check whose two values were both seen and are not what its relation says
 *  they are: the one `failed` outcome (I-OC4). */
export const READING_DIFFERS = 'reading_differs';
/** The `last_error` of one whose values the relation does not take: neither agrees nor differs. */
export const NOT_COMPARABLE = 'not_comparable';
/** The `last_error` of one whose thing the gate answered is not there: no value to compare with. */
export const OBSERVED_ABSENT = 'observed_absent';
/** The `last_error` of one whose step attempt reported no output. */
export const READING_NO_OUTPUT = 'reading_no_output';

export type ComparedScalar = string | number | boolean;
export type ComparedValue = ComparedScalar | readonly ComparedScalar[];

/** What one side gives: its value, or the code that says why it was not seen. */
export type TakenValue =
  | { readonly kind: 'value'; readonly value: ComparedValue }
  | { readonly kind: 'none'; readonly code: string };

/** Why `compare` may no longer be made as the plan says it — looked at again before every look, as
 *  a predicate is: the paths' rules and the credential review may have learned more since. */
export function comparisonRefusal(compare: ObserveCompareDeclaration): string | null {
  if (
    comparePathProblems(compare.reading.path, 'output').length > 0 ||
    comparePathProblems(compare.observe.path, 'answer').length > 0
  ) {
    return 'path_refused';
  }
  return [compare.reading.path, compare.observe.path].some(
    (path) => pathCredentialProblems(path).length > 0,
  )
    ? 'credentials_in_path'
    : null;
}

/** The credential review of the literals in `path`, as of a predicate's (`plan.ts`
 *  `predicateCredentialProblems`): judged on redacted content, one that looks like a credential
 *  could never match. */
export function pathCredentialProblems(path: string): readonly string[] {
  return pathLiterals(path).flatMap((literal) => {
    const found = findSuspectedSecrets(literal, { secretFields: true });
    return found.count === 0
      ? []
      : [
          `a value in path "${path}" looks like a credential (${found.count} suspected) — the check reads with such values redacted, so it could never match; a plan does not carry credentials`,
        ];
  });
}

const holdsMark = (text: string): boolean => text.includes(SECRET_FIELD_MASK);

/** `content` copied so that reading a place with the mark in it says so to `onRead`: a value that
 *  holds it, a value under a field name that does, and the names of an object that has such a field
 *  (two hidden names may have become one). */
function watched(content: unknown, onRead: () => void): unknown {
  if (content === null || typeof content !== 'object') return content;
  const copy: object = Array.isArray(content) ? new Array(content.length) : {};
  let marked = false;
  for (const [name, inner] of Object.entries(content)) {
    const nameMarked = holdsMark(name);
    marked ||= nameMarked;
    const hidden = nameMarked || (typeof inner === 'string' && holdsMark(inner));
    const nested = watched(inner, onRead);
    Object.defineProperty(copy, name, {
      enumerable: true,
      configurable: true,
      get: () => {
        if (hidden) onRead();
        return nested;
      },
    });
  }
  if (!marked) return copy;
  return new Proxy(copy, {
    ownKeys: (target) => {
      onRead();
      return Reflect.ownKeys(target);
    },
  });
}

/** Whether `value` is a scalar both sides read as it was written: JSON's integers past 2^53 are not
 *  (two different ones may read the same). */
function isScalar(value: unknown): value is ComparedScalar {
  if (typeof value === 'number') return !Number.isInteger(value) || Number.isSafeInteger(value);
  return typeof value === 'string' || typeof value === 'boolean';
}

/** `selected` as `relation` takes it, or why it does not — `side` names whose value it is. Read
 *  element by element, and no further than a value may be long: a path may select a great deal. */
function comparable(
  side: ComparedSide,
  selected: unknown,
  relation: ObserveCompareRelation,
): TakenValue {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const notComparable: TakenValue = { kind: 'none', code: NOT_COMPARABLE };
  const tooLong: TakenValue = { kind: 'none', code: `${side}_value_too_long` };
  if (relation === 'equals') {
    if (!isScalar(selected)) return notComparable;
    return bytes(selected) > PREDICATE_VALUE_MAX_BYTES
      ? tooLong
      : { kind: 'value', value: selected };
  }
  if (!Array.isArray(selected)) return notComparable;
  const value: ComparedScalar[] = [];
  let length = 2;
  for (const item of selected as readonly unknown[]) {
    if (!isScalar(item) || typeof item === 'boolean') return notComparable;
    length += bytes(item) + (value.length > 0 ? 1 : 0);
    if (length > PREDICATE_VALUE_MAX_BYTES) return tooLong;
    value.push(item);
  }
  return { kind: 'value', value };
}

/** The value `path` takes of `redacted` — content as the platform keeps it — for `side`; see the
 *  module comment. */
export function takeComparedValue(
  side: ComparedSide,
  redacted: unknown,
  path: string,
  relation: ObserveCompareRelation,
): TakenValue {
  const none = (code: string): TakenValue => ({ kind: 'none', code });
  let readHidden = false;
  const selected = selectPath(
    watched(redacted, () => {
      readHidden = true;
    }),
    path,
  );
  const taken = selected.found
    ? comparable(side, selected.value, relation)
    : none(`${side}_nothing_selected`);
  // First: what was selected past a hidden place is not what is there, whatever it came to.
  if (readHidden) return none(`${side}_credential`);
  if (readsFieldNeverThere(redacted, path)) return none(`${side}_field_never_there`);
  if (taken.kind === 'none') return taken;
  const items: readonly ComparedScalar[] =
    typeof taken.value === 'object' ? taken.value : [taken.value];
  if (
    items.some((item) => typeof item === 'string' && holdsMark(item)) ||
    findSuspectedSecrets(taken.value, { secretFields: true }).count > 0
  ) {
    return none(`${side}_credential`);
  }
  return taken;
}

/** The value the step's Worker reported: from the accepted output of attempt `stepAttempt` of the
 *  step, and of no other (I-OC1). */
export async function takeReading(
  client: PoolClient,
  workspaceId: string,
  step: { readonly stepRunId: string; readonly stepAttempt: number },
  compare: ObserveCompareDeclaration,
): Promise<TakenValue> {
  const reported = await readStepAttemptOutput(
    client,
    workspaceId,
    step.stepRunId,
    step.stepAttempt,
  );
  if (!reported.found) return { kind: 'none', code: READING_NO_OUTPUT };
  return takeComparedValue(
    'reading',
    redactSuspectedSecrets(reported.output, { secretFields: true }).value,
    compare.reading.path,
    compare.relation,
  );
}

/** The items of `list` that `other` does not hold, each once. */
function onlyIn(list: readonly ComparedScalar[], other: readonly ComparedScalar[]) {
  const held = new Set(other);
  return [...new Set(list)].filter((item) => !held.has(item));
}

/** Whether two values {@link takeComparedValue} gave under `relation` are what it says: `equals`,
 *  the same scalar as JSON; `same_set`, lists that hold the same items, whatever their order and
 *  repeats. The database's `goal_compared_agree` (goal/0030) is the same rule in SQL. */
export function comparedValuesAgree(
  relation: ObserveCompareRelation,
  reading: ComparedValue,
  observed: ComparedValue,
): boolean {
  if (relation === 'equals') return reading === observed;
  return (
    Array.isArray(reading) &&
    Array.isArray(observed) &&
    onlyIn(reading, observed).length === 0 &&
    onlyIn(observed, reading).length === 0
  );
}

/** What a person is shown of a settled check (I-OC6): both values and, for lists, what each holds
 *  that the other does not — worked out here, never stored (I-OC8). `null` when either is not
 *  there as a check stores it. */
export function readingComparison(
  relation: ObserveCompareRelation,
  reading: unknown,
  observed: unknown,
): ReadingComparisonWire | null {
  const [told, seen] = [
    comparable('reading', reading, relation),
    comparable('observed', observed, relation),
  ];
  if (told.kind === 'none' || seen.kind === 'none') return null;
  const mutable = (value: ComparedValue) => (typeof value === 'object' ? [...value] : value);
  const lists = Array.isArray(told.value) && Array.isArray(seen.value);
  return {
    reading: mutable(told.value),
    observed: mutable(seen.value),
    onlyInReading: lists ? onlyIn(told.value as [], seen.value as []) : null,
    onlyInObserved: lists ? onlyIn(seen.value as [], told.value as []) : null,
  };
}
