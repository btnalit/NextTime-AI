-- module: linkage, version: 0006
--
-- 0006_goal_awaiting_confirmation_notifications (legacy 1065): one more notification kind for a
-- goal's requester, about the GoalRun (subject type `goal_run`): the run waits for their word on
-- whether it was achieved (`goal_awaiting_confirmation`) — its verification round's checks the
-- platform makes and its reviews all passed, or it has none, and its `requester_confirm` is
-- pending. Written by `application/linkage/goal-consumer.ts` from the `GoalRunUpdated` domain event
-- (`change: ask_confirmation`), like every other kind (I-N1 to I-N5 of linkage 0004 hold
-- unchanged); `@nexttime/shared`'s `NOTIFICATION_KIND_SUBJECT_TYPE` lists the same pair.
--
-- Legacy 1036 needs no schema change: a notification asking its recipient to decide something is
-- marked read by the platform once nothing waits for them — through linkage 0004's own mark-read
-- policy, under the recipient's principal (I-N1), and its trigger (I-N4: `read_at` from null to a
-- time, once).
--
-- Rolling back (docs/runbooks/release.md §6): code only. No earlier release writes these rows. One
-- with linkage 0004 lists and counts only the kinds its `KNOWN_KINDS`
-- (application/linkage/notifications.ts) knows, so a row of this kind stays out of its every read
-- and is there again on the next upgrade; one before 0004 never reads the table.
-- Undoing the schema change: delete the rows of this kind, then re-add linkage 0005's constraint.
--
-- Cross-process bootstrap lock: same `linkage`-module key as 0001–0005.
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
    else false
  end
);
