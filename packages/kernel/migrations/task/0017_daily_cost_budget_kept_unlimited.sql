-- module: task, version: 0017
--
-- 0017_daily_cost_budget_kept_unlimited (M2, docs/ai-native-architecture-review-2026-12-03.md
-- §6): the compiled-in default of `task.daily_cost_budget_usd` changes from unlimited (`null`) to
-- $10 a UTC day (`application/task/quotas.ts` `DEFAULT_QUOTA_VALUES`). A new workspace is capped
-- until its owner sets another value. A workspace that existed before is not changed: this
-- migration gives every workspace without a row for the key an explicit JSON `null` row
-- ("unlimited"), so it reads the same budget it read before. Its owner sets a budget with
-- `set_quota` as before.
--
-- What holds:
--   - a workspace that has a row for the key keeps it unchanged (`on conflict do nothing`): an
--     owner's choice, a number or `null`, is never overwritten;
--   - the rows written here have `updated_by` null — no person set them — and `updated_at` the
--     migration's time, which is how `list_quotas` tells them from an owner's (`isDefault: false`,
--     `updatedBy: null`). `set_quota` always records its caller, so no other write leaves
--     `updated_by` null;
--   - on a fresh install there is no workspace yet, so nothing is written and every workspace
--     reads the default.
--
-- Reversibility (docs/runbooks/release.md §6). The previous release's default is `null` too, so
-- under the previous code these rows read exactly as a missing row: code alone may roll back, and
-- the rows stay. A workspace created after the upgrade has no row and reads the previous code's
-- default, unlimited, while the previous code runs; it reads $10 again once this release is back.
-- To remove the rows as well, with the kernel stopped: `delete from quotas where key =
-- 'task.daily_cost_budget_usd' and value = 'null'::jsonb and updated_by is null`, then `delete
-- from schema_migrations where module = 'task' and version = 17` — re-applying then gives
-- every workspace that exists at that time, including one created after this upgrade, an
-- explicit unlimited row.
--
-- Runner ordering / advisory lock: same module (`task`), same key as 0001–0016.
select pg_advisory_xact_lock(7241000401);

insert into quotas (workspace_id, key, value, updated_by)
select w.id, 'task.daily_cost_budget_usd', 'null'::jsonb, null
  from workspaces w
on conflict (workspace_id, key) do nothing;
