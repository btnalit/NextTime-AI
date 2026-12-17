-- module: linkage, version: 0007
--
-- 0007_task_no_progress_notifications (legacy 967 stage 3, W3-3c): one more notification kind,
-- about a Task (subject type `task`): the platform did not continue a top-level delegation because
-- its chain went round (`task_no_progress`) — the segment handed off the same unfinished items as
-- the one before it, or made no gate call and observed no Fact its chain had not made
-- (docs/tool-result-and-budget-design-2026-11-27.md §4.6). Its requester and every active owner
-- hear of it. Written by `application/linkage/task-chain-consumer.ts` from the `TaskNotContinued`
-- domain event, like every other kind (I-N1 to I-N5 of linkage 0004 hold unchanged);
-- `@nexttime/shared`'s `NOTIFICATION_KIND_SUBJECT_TYPE` lists the same pair.
--
-- Rolling back (docs/runbooks/release.md §6): code only. No earlier release writes these rows. One
-- with linkage 0004 lists and counts only the kinds its `KNOWN_KINDS`
-- (application/linkage/notifications.ts) knows, so a row of this kind stays out of its every read
-- and is there again on the next upgrade; one before 0004 never reads the table. A
-- `TaskNotContinued` outbox row an earlier kernel finds has no consumer there and is marked
-- dispatched; its `task.not_continued` audit stands.
-- Undoing the schema change, with the kernel stopped: `delete from notifications where kind =
-- 'task_no_progress';`, re-add linkage 0006's constraint, then `delete from schema_migrations
-- where module = 'linkage' and version = 7` — without that last step the next upgrade skips this
-- file, the old constraint refuses the kind, and its outbox rows end dead-lettered.
--
-- Cross-process bootstrap lock: same `linkage`-module key as 0001–0006.
select pg_advisory_xact_lock(7241000601);

alter table notifications drop constraint if exists notifications_kind_subject;
alter table notifications add constraint notifications_kind_subject check (
  case kind
    when 'action_request_pending' then subject_type = 'action_request'
    when 'action_request_decided' then subject_type = 'action_request'
    when 'task_failed' then subject_type = 'task'
    when 'goal_completed' then subject_type = 'goal_run'
    when 'goal_failed' then subject_type = 'goal_run'
    when 'goal_paused' then subject_type = 'goal_run'
    when 'budget_warning' then subject_type = 'workspace'
    when 'trigger_auto_paused' then subject_type = 'trigger'
    when 'trigger_run_skipped' then subject_type = 'trigger'
    when 'trigger_run_failed' then subject_type = 'trigger'
    when 'goal_awaiting_confirmation' then subject_type = 'goal_run'
    when 'task_no_progress' then subject_type = 'task'
    else false
  end
);
