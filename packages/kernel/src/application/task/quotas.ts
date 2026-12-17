import { ATTACHMENT_STORAGE_QUOTA_DEFAULT_BYTES } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { nextUtcMidnight, sumTodayCostUsd } from '../../governance/llm-usage/index.js';

/**
 * application/task/quotas: I18's compiled-in defaults + `quotas` table override resolution
 * (design doc §5.4 I18, §9.2 "quotas(workspace_id, key, value jsonb)"; docs/development-tasks.md
 * S2.7 "quota keys ... as workspace policy data ... with compiled-in defaults and a set_quota
 * handler"; migrations/task/0002_quotas.sql).
 *
 * One key per I18 axis, the evaluation budget, the attachment quota, the continuation limit and
 * the cap on a declared Task budget:
 *
 *   - `task.max_depth`                        — invoke_worker derivation-chain depth ceiling.
 *   - `task.max_concurrent_worker_runs_per_user` — per-`on_behalf_of` concurrent WorkerRuns.
 *   - `task.default_token_budget`             — per-Task token budget (recorded on the Task at
 *                                                invoke time; `null` = unlimited) for a Task
 *                                                whose definition, or goal step, declares none.
 *   - `task.max_token_budget`                 — legacy 967 stage 4 (§4.5 of the design below):
 *                                                the most a WorkerDefinition's `tokenBudget`, or a
 *                                                goal step's WorkerSpec `tokenBudget`, gives one
 *                                                Task (`taskTokenBudget`). 2,000,000 by default
 *                                                (the console's highest preset); `null` = no cap.
 *                                                It holds declarations only: a Task with none
 *                                                declared takes the workspace default as before,
 *                                                so an owner's unlimited default stays unlimited.
 *   - `task.default_duration_limit_sec`       — per-Task wall-clock duration limit (also becomes
 *                                                the supervisor spawn's `timeoutSec` and the
 *                                                child Handle's ttl).
 *   - `task.daily_cost_budget_usd`            — per-workspace daily `llm_usage.cost_usd` sum cap
 *                                                (`governance/llm-usage`'s `sumTodayCostUsd`);
 *                                                `null` = unlimited. $10 by default (M2,
 *                                                docs/ai-native-architecture-review-2026-12-03.md
 *                                                §6): a workspace created from M2 on is capped
 *                                                until its owner sets another value; one that
 *                                                existed before M2 keeps its unlimited budget as
 *                                                an explicit `null` row (migrations/task/0017).
 *   - `evaluation.monthly_cost_budget_usd`     — S10 E3-2a: what evaluation runs may spend in a
 *                                                UTC month (`llm_usage.cost_usd` of evaluation
 *                                                Tasks' runs, `application/eval`), apart from the
 *                                                daily budget; a run is not started once it is
 *                                                spent. $10 by default (product default: small,
 *                                                the owner raises it); never unlimited.
 *   - `attachment.storage_bytes`              — C-005 AT1 (I-AT10): the bytes a workspace's chat
 *                                                attachments may hold together
 *                                                (`application/attachment`, checked by each upload
 *                                                under the workspace's attachment lock); 2 GiB by
 *                                                default (`ATTACHMENT_STORAGE_QUOTA_KEY` in shared
 *                                                names it); never unlimited.
 *   - `task.max_continuations`                — legacy 967 stage 3 (W3-2,
 *                                                docs/tool-result-and-budget-design-2026-11-27.md
 *                                                §4.6): how many times work that stopped near its
 *                                                token budget with something left is continued in
 *                                                a fresh run, along one chain
 *                                                (`tasks.continued_from`). 3 by default, so the
 *                                                work runs in at most four segments; 0 turns
 *                                                continuation off; at most 10, never unlimited. A
 *                                                goal step's continuations also count against its
 *                                                `maxAttempts`.
 *
 * `HARD_MAX_DEPTH` (3) is I18's own invariant, not a workspace-adjustable default — a workspace
 * may only ever *tighten* `task.max_depth` below it, never loosen past it (`resolveQuotas` clamps
 * this on every read, so a stray `set_quota` write above 3 — blocked at write time too, see
 * `QUOTA_VALUE_SCHEMAS` below — can never silently take effect even if one somehow landed).
 */

export const HARD_MAX_DEPTH = 3;

/** The most `task.max_continuations` may be set to. */
export const MAX_CONTINUATIONS_CEILING = 10;

export const QUOTA_KEY_VALUES = [
  'task.max_depth',
  'task.max_concurrent_worker_runs_per_user',
  'task.default_token_budget',
  'task.default_duration_limit_sec',
  'task.daily_cost_budget_usd',
  'evaluation.monthly_cost_budget_usd',
  'attachment.storage_bytes',
  'task.max_continuations',
  'task.max_token_budget',
] as const;
export type QuotaKey = (typeof QUOTA_KEY_VALUES)[number];

export function isQuotaKey(key: string): key is QuotaKey {
  return (QUOTA_KEY_VALUES as readonly string[]).includes(key);
}

/** Compiled-in defaults (docs/development-tasks.md S2.7 "compiled-in defaults"): applied whenever
 *  a workspace has no `quotas` row for a given key. `task.default_duration_limit_sec` mirrors
 *  `worker-supervisor`'s own `TASK_MAX_RUNTIME_SEC` default (3600s, `packages/worker-supervisor/
 *  README.md`) so a Task's recorded duration limit and its container's own supervisor-enforced
 *  timeout agree unless a workspace explicitly overrides one. */
export const DEFAULT_QUOTA_VALUES: {
  readonly [K in QuotaKey]: number | null;
} = {
  'task.max_depth': HARD_MAX_DEPTH,
  'task.max_concurrent_worker_runs_per_user': 5,
  'task.default_token_budget': 200_000,
  'task.default_duration_limit_sec': 3600,
  'task.daily_cost_budget_usd': 10,
  'evaluation.monthly_cost_budget_usd': 10,
  'attachment.storage_bytes': ATTACHMENT_STORAGE_QUOTA_DEFAULT_BYTES,
  'task.max_continuations': 3,
  'task.max_token_budget': 2_000_000,
};

/** The quota key whose `list_quotas` entry also carries what the workspace has spent today. */
export const DAILY_COST_QUOTA_KEY = 'task.daily_cost_budget_usd' satisfies QuotaKey;

/** Per-key value validation for `set_quota` (`application/task/service.ts`'s `setQuotaValue`) —
 *  every key here is a single number (or `null` for an "unlimited" axis), never an object,
 *  so one shared numeric-or-null shape per key is enough; kept as a map (rather than one schema)
 *  so a future non-numeric quota key does not have to fit the same shape. */
export const QUOTA_VALUE_SCHEMAS: { readonly [K in QuotaKey]: z.ZodType } = {
  'task.max_depth': z.number().int().min(0).max(HARD_MAX_DEPTH),
  'task.max_concurrent_worker_runs_per_user': z.number().int().min(0),
  'task.default_token_budget': z.number().int().min(0).nullable(),
  'task.default_duration_limit_sec': z.number().int().min(1),
  'task.daily_cost_budget_usd': z.number().min(0).nullable(),
  'evaluation.monthly_cost_budget_usd': z.number().min(0),
  'attachment.storage_bytes': z.number().int().min(0),
  'task.max_continuations': z.number().int().min(0).max(MAX_CONTINUATIONS_CEILING),
  'task.max_token_budget': z.number().int().min(1).nullable(),
};

export class UnknownQuotaKeyError extends Error {
  constructor(key: string) {
    super(`set_quota: unknown quota key "${key}" — known keys: ${QUOTA_KEY_VALUES.join(', ')}`);
    this.name = 'UnknownQuotaKeyError';
  }
}

export class InvalidQuotaValueError extends Error {
  constructor(key: QuotaKey, message: string) {
    super(`set_quota: invalid value for "${key}": ${message}`);
    this.name = 'InvalidQuotaValueError';
  }
}

export interface ResolvedQuotas {
  readonly maxDepth: number;
  readonly maxConcurrentWorkerRunsPerUser: number;
  readonly defaultTokenBudget: number | null;
  readonly defaultDurationLimitSec: number;
  readonly dailyCostBudgetUsd: number | null;
  readonly evaluationMonthlyCostBudgetUsd: number;
  readonly attachmentStorageBytes: number;
  readonly maxContinuations: number;
  readonly maxTokenBudget: number | null;
}

/**
 * Legacy 967 stage 4 (docs/tool-result-and-budget-design-2026-11-27.md §4.5): the tokens one Task
 * — a delegation, a segment that continues one, an attempt at a goal step, an evaluation run —
 * starts with. What its definition, or its goal step's WorkerSpec, declares takes the place of
 * the workspace's `task.default_token_budget`, above it or below it, held to
 * `task.max_token_budget`; nothing declared, the default. A goal step's is then held to what is
 * left of the goal's, and a child's to what its caller lends it; those are the callers' part.
 */
export function taskTokenBudget(
  quotas: Pick<ResolvedQuotas, 'defaultTokenBudget' | 'maxTokenBudget'>,
  declared: number | undefined,
): number | null {
  if (declared === undefined) return quotas.defaultTokenBudget;
  return quotas.maxTokenBudget === null ? declared : Math.min(declared, quotas.maxTokenBudget);
}

interface QuotaDbRow {
  key: QuotaKey;
  value: number | null;
}

/** Reads every `quotas` row for `workspaceId` and merges it over `DEFAULT_QUOTA_VALUES`.
 *  `task.max_depth` is additionally clamped to `HARD_MAX_DEPTH` regardless of what is stored
 *  (defense in depth — see this module's own doc comment on why loosening past it must never take
 *  effect). */
export async function resolveQuotas(
  client: PoolClient,
  workspaceId: string,
): Promise<ResolvedQuotas> {
  const result = await client.query<QuotaDbRow>(
    'select key, value from quotas where workspace_id = $1 and key = any($2::text[])',
    [workspaceId, QUOTA_KEY_VALUES],
  );
  const overrides = new Map<QuotaKey, number | null>();
  for (const row of result.rows) {
    overrides.set(row.key, row.value);
  }

  const maxDepthRaw = overrides.has('task.max_depth')
    ? (overrides.get('task.max_depth') ?? DEFAULT_QUOTA_VALUES['task.max_depth'])
    : DEFAULT_QUOTA_VALUES['task.max_depth'];

  return {
    maxDepth: Math.min(maxDepthRaw ?? HARD_MAX_DEPTH, HARD_MAX_DEPTH),
    maxConcurrentWorkerRunsPerUser:
      overrides.get('task.max_concurrent_worker_runs_per_user') ??
      DEFAULT_QUOTA_VALUES['task.max_concurrent_worker_runs_per_user'] ??
      0,
    defaultTokenBudget: overrides.has('task.default_token_budget')
      ? (overrides.get('task.default_token_budget') ?? null)
      : DEFAULT_QUOTA_VALUES['task.default_token_budget'],
    defaultDurationLimitSec:
      overrides.get('task.default_duration_limit_sec') ??
      DEFAULT_QUOTA_VALUES['task.default_duration_limit_sec'] ??
      3600,
    dailyCostBudgetUsd: overrides.has('task.daily_cost_budget_usd')
      ? (overrides.get('task.daily_cost_budget_usd') ?? null)
      : DEFAULT_QUOTA_VALUES['task.daily_cost_budget_usd'],
    evaluationMonthlyCostBudgetUsd:
      overrides.get('evaluation.monthly_cost_budget_usd') ??
      DEFAULT_QUOTA_VALUES['evaluation.monthly_cost_budget_usd'] ??
      0,
    attachmentStorageBytes:
      overrides.get('attachment.storage_bytes') ?? ATTACHMENT_STORAGE_QUOTA_DEFAULT_BYTES,
    maxContinuations: Math.min(
      overrides.get('task.max_continuations') ??
        DEFAULT_QUOTA_VALUES['task.max_continuations'] ??
        0,
      MAX_CONTINUATIONS_CEILING,
    ),
    maxTokenBudget: overrides.has('task.max_token_budget')
      ? (overrides.get('task.max_token_budget') ?? null)
      : DEFAULT_QUOTA_VALUES['task.max_token_budget'],
  };
}

/**
 * `list_quotas` (S3.11, docs/development-tasks.md "中台控制面"): every I18 quota key, its
 * effective value (workspace override merged over the compiled-in default, same resolution
 * `resolveQuotas` above uses — `task.max_depth` gets the same `HARD_MAX_DEPTH` clamp), and
 * whether that value is an explicit override or still the compiled-in default. Always exactly
 * `QUOTA_KEY_VALUES.length` rows — every key is reported even when the workspace has never
 * `set_quota`'d it, so the console's "模型与配额" page always shows the full, current axis set.
 *
 * A quota spent over a window also carries how much of it is used and when that count starts
 * again (M2; the console follow-up's CB2, console item C-032). Today that is only
 * `task.daily_cost_budget_usd`: `used` is the workspace's `llm_usage.cost_usd` sum since the last
 * UTC midnight in dollars (`sumTodayCostUsd`, the same sum the `invoke_worker` check and
 * `/internal/llm-budget-exhausted` compare with the budget), and `resetsAt` the next UTC midnight
 * (`nextUtcMidnight`, the `until` that route gives llm-proxy). Both are there whatever the value,
 * unlimited included, so an owner sees what a budget would have to cover. The other keys are
 * limits on one Task or one person, not spent by the workspace over time, and carry neither.
 */
export interface QuotaListEntry {
  readonly key: QuotaKey;
  readonly value: number | null;
  readonly isDefault: boolean;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
  readonly used?: number;
  readonly resetsAt?: string;
}

interface QuotaOverrideRow {
  key: QuotaKey;
  value: number | null;
  updated_by: string | null;
  updated_at: Date;
}

export async function listQuotas(
  client: PoolClient,
  workspaceId: string,
): Promise<readonly QuotaListEntry[]> {
  const result = await client.query<QuotaOverrideRow>(
    'select key, value, updated_by, updated_at from quotas where workspace_id = $1 and key = any($2::text[])',
    [workspaceId, QUOTA_KEY_VALUES],
  );
  const overrides = new Map<QuotaKey, QuotaOverrideRow>();
  for (const row of result.rows) overrides.set(row.key, row);
  const today = {
    used: await sumTodayCostUsd(client, workspaceId),
    resetsAt: nextUtcMidnight().toISOString(),
  };

  return QUOTA_KEY_VALUES.map((key): QuotaListEntry => {
    const usage = key === DAILY_COST_QUOTA_KEY ? today : {};
    const override = overrides.get(key);
    if (!override) {
      return {
        key,
        value: DEFAULT_QUOTA_VALUES[key],
        isDefault: true,
        updatedBy: null,
        updatedAt: null,
        ...usage,
      };
    }
    const value =
      key === 'task.max_depth'
        ? Math.min(override.value ?? HARD_MAX_DEPTH, HARD_MAX_DEPTH)
        : override.value;
    return {
      key,
      value,
      isDefault: false,
      updatedBy: override.updated_by,
      updatedAt: override.updated_at.toISOString(),
      ...usage,
    };
  });
}

export interface SetQuotaInput {
  readonly key: string;
  readonly value: unknown;
  readonly updatedBy: string;
}

export interface QuotaRow {
  readonly workspaceId: string;
  readonly key: QuotaKey;
  readonly value: number | null;
  readonly updatedBy: string;
  readonly updatedAt: Date;
}

/** `set_quota`'s service half (human, owner — `packages/shared/src/capabilities.ts`). Validates
 *  `key` against `QUOTA_KEY_VALUES` and `value` against that key's own schema (throws
 *  `UnknownQuotaKeyError` / `InvalidQuotaValueError`, both readable-enough to relay to the
 *  caller verbatim, same spirit as `QuotaExceededError`), then upserts the override row. */
export async function setQuotaValue(
  client: PoolClient,
  workspaceId: string,
  input: SetQuotaInput,
): Promise<QuotaRow> {
  if (!isQuotaKey(input.key)) {
    throw new UnknownQuotaKeyError(input.key);
  }
  const schema = QUOTA_VALUE_SCHEMAS[input.key];
  const parsed = schema.safeParse(input.value);
  if (!parsed.success) {
    throw new InvalidQuotaValueError(input.key, parsed.error.message);
  }

  const result = await client.query<{
    workspace_id: string;
    key: QuotaKey;
    value: number | null;
    updated_by: string;
    updated_at: Date;
  }>(
    `insert into quotas (workspace_id, key, value, updated_by)
     values ($1, $2, $3::jsonb, $4)
     on conflict (workspace_id, key)
     do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()
     returning workspace_id, key, value, updated_by, updated_at`,
    [workspaceId, input.key, JSON.stringify(parsed.data), input.updatedBy],
  );
  const row = result.rows[0];
  if (!row) throw new Error('setQuotaValue: INSERT ... RETURNING produced no row');
  return {
    workspaceId: row.workspace_id,
    key: row.key,
    value: row.value,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}
