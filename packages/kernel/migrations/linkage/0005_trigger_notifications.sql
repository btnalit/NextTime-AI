-- module: linkage, version: 0005
--
-- 0005_trigger_notifications (C-006 TR3: docs/console-backend-followup-design-2026-12-03.md §5.11,
-- §5.12, §5.14). Three notification kinds for a scheduled task's creator, each about the Trigger
-- (subject type `trigger`): the platform paused it (`trigger_auto_paused`), a scheduled run of it
-- started nothing — the first of a row of skips for one reason (`trigger_run_skipped`) — or
-- starting a scheduled run's goal was refused (`trigger_run_failed`). Written by
-- `application/linkage/trigger-consumer.ts` from the `TriggerUpdated` domain event, like every
-- other kind (I-N1 to I-N5 of linkage 0004 hold unchanged); `@nexttime/shared`'s
-- `NOTIFICATION_KIND_SUBJECT_TYPE` lists the same pairs.
--
-- `subject_id` names a `triggers` row: not a foreign key, for linkage 0004's reason (one column, a
-- table per subject type). A Trigger is never deleted but by the workspace purge (deleting one is a
-- tombstone, goal/0021), which deletes the notifications too.
--
-- Rolling back (docs/runbooks/release.md §6): code only. The previous release writes none of these
-- kinds. One with linkage 0004 lists and counts only the kinds it knows (`KNOWN_KINDS` in its
-- application/linkage/notifications.ts), so a row of one of them stays out of its every read and is
-- there again on the next upgrade; v0.70.1, before linkage 0004, reads no notifications at all. Undoing the schema change: delete the rows of the three kinds,
-- then re-add linkage 0004's constraint.
--
-- Cross-process bootstrap lock: same `linkage`-module key as 0001–0004.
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
    else false
  end
);
