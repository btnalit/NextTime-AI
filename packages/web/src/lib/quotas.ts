/**
 * lib/quotas: the quota keys (`application/task/quotas.ts` `QUOTA_KEY_VALUES` in the kernel —
 * not re-exported through `@nexttime/shared`, so mirrored here by hand): the five I18 axes and,
 * S10 E3-2a, the monthly evaluation budget; C-005 AT1, the bytes a workspace's chat attachments may
 * hold; legacy 967 stage 3 (W3-2), how many times a goal step's attempt is continued; legacy 967
 * stage 4, the most a definition or a goal step may declare for one Task — each with a human label,
 * unit, and the value bounds
 * `set_quota` enforces server-side (`QUOTA_VALUE_SCHEMAS`/`HARD_MAX_DEPTH`, same file). Kept in
 * one place so `ModelsPage`'s read-only table and `governance/QuotaEditSheet`'s editor never drift
 * from each other — extend this file (not either component) when the kernel adds a key.
 */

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

export interface QuotaKeyInfo {
  readonly zh: string;
  readonly en: string;
  readonly unit: string;
  readonly min: number;
  /** `undefined` — no upper bound enforced client-side (the kernel still enforces its own). */
  readonly max?: number;
  readonly integer: boolean;
  /** Can this axis be set to "unlimited" (`value: null`)? Only the token budgets and the daily
   *  cost budget —
   *  depth, concurrency, duration and the evaluation budget always resolve to a concrete number
   *  (`resolveQuotas`'s own defaults). */
  readonly nullable: boolean;
  /** The "!" beside the field in the editor (`kit/info-tip`): what the limit governs, in one
   *  sentence. The range and "empty means unlimited" stay in the visible hint. */
  readonly tipZh: string;
  readonly tipEn: string;
}

/** Mirrors kernel `QUOTA_VALUE_SCHEMAS` / `HARD_MAX_DEPTH` (`application/task/quotas.ts`) — keep
 *  in sync by hand if either changes; `set_quota` is the final authority regardless of what this
 *  form allows through. */
export const QUOTA_KEY_INFO: Readonly<Record<QuotaKey, QuotaKeyInfo>> = {
  'task.max_depth': {
    zh: '派生链深度上限',
    en: 'Max delegation depth',
    unit: '',
    min: 0,
    max: 3,
    integer: true,
    nullable: false,
    tipZh: '一个 Worker 再调用 Worker 的最大层数，防止无限委派。',
    tipEn: 'How many levels deep Workers may call other Workers; stops runaway delegation.',
  },
  'task.max_concurrent_worker_runs_per_user': {
    zh: '每用户并发 WorkerRun 数',
    en: 'Concurrent WorkerRuns per user',
    unit: '',
    min: 0,
    integer: true,
    nullable: false,
    tipZh: '每个人同时运行的 Worker 数上限；到上限时，新的任务会被拒绝。',
    tipEn: 'How many Workers one person may run at once; new tasks are refused at the limit.',
  },
  'task.default_token_budget': {
    zh: '每 Task token 预算',
    en: 'Per-Task token budget',
    unit: 'tokens',
    min: 0,
    integer: true,
    nullable: true,
    // Legacy 967 stage 4: the budget of a Task whose definition (or goal step) declares none.
    tipZh: '单个任务最多能用的模型用量（tokens）；定义或步骤声明了预算的按声明。',
    tipEn:
      'The most model usage (tokens) a single task may spend, unless its Worker definition or goal step declares a budget of its own.',
  },
  'task.default_duration_limit_sec': {
    zh: '每 Task 时长上限',
    en: 'Per-Task duration limit',
    unit: 's',
    min: 1,
    integer: true,
    nullable: false,
    tipZh: '单个任务最长能运行多久。',
    tipEn: 'How long a single task may run.',
  },
  'task.daily_cost_budget_usd': {
    zh: '每工作区日成本',
    en: 'Daily cost budget',
    unit: 'USD',
    min: 0,
    integer: false,
    nullable: true,
    // #1671 review: once spent, the model proxy refuses every model call of the workspace until the
    // next UTC midnight (`kernel/.../llm-budget.ts`) — chats and running tasks too, not only new ones.
    tipZh: '本工作区每天（UTC）的模型花费上限；花完后当天的模型调用都被拒绝，对话也停。',
    tipEn:
      'The workspace’s model spend per UTC day; once spent, every model call that day is refused, chats included.',
  },
  // S10 E3-2a: what evaluation runs may spend in a UTC month ($10 unless set); never unlimited.
  'evaluation.monthly_cost_budget_usd': {
    zh: '评测月度预算',
    en: 'Monthly evaluation budget',
    unit: 'USD',
    min: 0,
    integer: false,
    nullable: false,
    tipZh: '评测每个自然月（UTC）最多能花多少；花完后，新的评测运行会被拒绝。',
    tipEn:
      'What evaluation runs may spend per calendar month (UTC); new runs are refused once it is spent.',
  },
  // C-005 AT1 (I-AT10): what the workspace's chat files may hold together (2 GiB unless set);
  // never unlimited. Set in bytes, shown as a size (`ModelsPage`, and beside the value as it is
  // typed in `QuotaEditSheet`).
  'attachment.storage_bytes': {
    zh: '对话附件存储',
    en: 'Chat attachment storage',
    unit: 'bytes',
    min: 0,
    integer: true,
    nullable: false,
    tipZh: '所有对话附件合计能占的空间（字节）；满了拒绝新上传，调低不删文件。',
    tipEn:
      'How much space the workspace’s chat attachments may take together, in bytes; new uploads are refused once it is full, and lowering it removes nothing.',
  },
  // Legacy 967 stage 3: how many times the platform carries on a Task that stopped near its token
  // budget with work left — a goal step's attempt with the step's next attempt (W3-2), a top-level
  // delegation with a new Task for the same person (W3-3a). 3 unless set; 0 turns it off; at most
  // 10 (`MAX_CONTINUATIONS_CEILING`).
  'task.max_continuations': {
    zh: '续作次数上限',
    en: 'Max continuations',
    unit: '',
    min: 0,
    max: 10,
    integer: true,
    nullable: false,
    tipZh: '快用完预算时最多续作几次；步骤续作占一次尝试、花目标预算。默认 3，0 关闭。',
    tipEn:
      'When a task nears its token budget with work left, how many times the platform carries it on. In a goal step each continuation counts as one of the step’s attempts and spends the goal’s budget; a delegated task is carried on by a new task with its own budget, counted in the workspace’s usage. 3 unless set; 0 turns it off.',
  }, // Legacy 967 stage 4 (docs/tool-result-and-budget-design-2026-11-27.md §4.5): the most tokens
  // a Worker definition's or a goal step's declared budget gives one Task. 2,000,000 unless set (the
  // highest preset the definition editor offers); empty is no cap. A Task with none declared takes
  // `task.default_token_budget`, which this does not cap.
  'task.max_token_budget': {
    zh: '声明预算上限',
    en: 'Max declared token budget',
    unit: 'tokens',
    min: 1,
    integer: true,
    nullable: true,
    tipZh: '定义或目标步骤给一个任务声明的预算最多到这里；没声明的任务不受它限制。',
    tipEn:
      'The most a Worker definition or a goal step may give one task as its declared token budget; a task with none declared takes the per-Task budget, which this does not cap.',
  },
};
