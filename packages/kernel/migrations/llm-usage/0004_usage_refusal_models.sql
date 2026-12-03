-- module: llm-usage, version: 0004
--
-- A model call refused because the workspace does not allow the model is metered too (M1,
-- docs/ai-native-architecture-review-2026-12-03.md §5.2). The workspace's AgentPolicy
-- `allowedModels` was enforced only where the kernel resolved a model; a Handle could ask llm-proxy
-- for any model its provider whitelist offers. The kernel now writes the workspace's list into
-- every Handle it mints (`mdl`, packages/shared/src/handle-token.ts `handleAllowsModel`) and
-- llm-proxy answers any other model 403 `model_not_allowed`, recording the refused call as 0003's
-- budget refusals are recorded: `status = 'refused'`, no tokens, no cost, and the new scope
-- `workspace_allowed_models` (`LLM_USAGE_REFUSAL_SCOPE_VALUES`, packages/shared/src/enums.ts). A
-- Worker session whose every call was refused this way fails its Task `model_refused`, as for a
-- spent budget (governance/llm-usage/service.ts `sessionRefusedOnly`); an entry Turn's "budget is
-- spent" message still reads only the budget scopes (`entryTurnRefusedOnly`).
--
-- The only change is the value list of `llm_usage_refusal`; the rest of the constraint is 0003's
-- unchanged.
--
-- Lock: the runner applies this file in one transaction (adapters/db/migrate.ts
-- `applyMigrationFile`). Dropping the CHECK and adding it back `not valid` each take ACCESS
-- EXCLUSIVE on `llm_usage`, held to commit, so the validation that follows reads the whole table
-- once under that lock (0003's header says SHARE UPDATE EXCLUSIVE: not so when both run in one
-- transaction — review #488 on #1693). Migrations run before `up`, while the previous stack still
-- serves: its inserts into `llm_usage` and its budget sums wait for that one scan. Every stored
-- row passed the narrower list, so the validation holds on every one; it is kept so the
-- constraint reads as validated, as 0003's does.
--
-- Rolling back (docs/runbooks/release.md §6). The previous release's kernel never writes this
-- scope, so it inserts under this schema unchanged. Never roll back the kernel alone: it does not
-- know `refusalScope: 'workspace_allowed_models'` (`invalid_value`,
-- interfaces/http/internal/llm-usage.ts), so it holds such a record, answering its workspace
-- `retry` on every resend for up to a day, and then drops it. The previous llm-proxy ships with it
-- (the two always ship in one release), and never writes this scope. The default rollback keeps
-- the schema and the rows: a refused row carries no tokens and no cost, so the previous code's
-- budget sums are unchanged, and its `sessionRefusedOnly` counts every refused row, so a Worker
-- session refused for its model before the rollback still fails `model_refused`. Re-applying
-- 0003's narrower list needs those rows gone first (export them first if they are still needed):
-- with the kernel stopped, in one transaction, `delete from llm_usage where refusal_scope =
-- 'workspace_allowed_models'`, re-add 0003's `llm_usage_refusal`, then `delete from
-- schema_migrations where module = 'llm-usage' and version = 4`.
--
-- Runner ordering / advisory lock: same module (`llm-usage`), same key as 0001–0003.
select pg_advisory_xact_lock(7241000301);

alter table llm_usage drop constraint if exists llm_usage_refusal;
alter table llm_usage add constraint llm_usage_refusal check (
  (status = 'refused') = (refusal_scope is not null)
  and (
    refusal_scope is null
    or refusal_scope in ('workspace_daily_tokens', 'workspace_daily_cost', 'workspace_allowed_models')
  )
  and (
    status <> 'refused'
    or (
      input_tokens = 0 and output_tokens = 0
      and coalesce(cache_read_tokens, 0) = 0 and coalesce(cache_write_tokens, 0) = 0
      and coalesce(cost_usd, 0) = 0
    )
  )
) not valid;
alter table llm_usage validate constraint llm_usage_refusal;
