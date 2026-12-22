-- module: core, version: 0071
--
-- Which targets a gate's change Operations may act on (legacy 1153). The Docker gate reaches every
-- container of its host, and until now refused only the platform's agent containers: an approved
-- `container.restart`, `compose.up` or `compose.down` could name anything else, the platform's own
-- kernel and database included. Now the gate refuses every change outside a list of compose
-- projects a platform administrator sets on the gate instance.
--
--   change_scope_announced  what the gate reports with each heartbeat: the kind of target it lists,
--                           the platform's own project, and the other projects on its host. NULL for
--                           a gate that announces no change scope.
--   change_scope_allowed    the names a change may act on (`update_gate_instance`
--                           `changeScopeAllowed`). NULL: nobody has set it. The gate refuses every
--                           change for NULL as for an empty list; NULL is told apart so the console
--                           can say that a decision is still owed.
--
-- Both are nullable with no default, so an existing Docker gate instance reads "not set" after the
-- upgrade and its changes are refused, with the reason, until an administrator lists the projects.
-- That is deliberate, and nothing is filled in from past calls: which targets may be changed is an
-- administrator's decision, not something to infer from what was once approved. release.md carries
-- the host step.
--
-- `nexttime_app` already holds select / insert / update on `gate_instances` (0023), and the table's
-- RLS policies are per-row, so they cover the new columns unchanged.
--
-- Runner ordering / advisory lock: same module (`core`), same key as every other core migration
-- (see 0001_identity.sql's own comment for the rationale).
select pg_advisory_xact_lock(7241000101);

alter table gate_instances add column if not exists change_scope_announced jsonb;
alter table gate_instances add column if not exists change_scope_allowed text[];
