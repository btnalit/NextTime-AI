-- module: linkage, version: 0008
--
-- 0008_step_approval_notifications (GO19a-1, docs/procedure-steps-in-goals-design-2026-12-22.md
-- §12): two more notification kinds, about a StepApproval (subject type `step_approval`) — a
-- checkpoint of a goal: `step_approval_pending`, for each person who may decide it, and
-- `step_approval_decided`, for the goal's requester once somebody else did or its time ran out.
-- Written by `application/linkage/step-approval-consumer.ts` from the `StepApprovalUpdated` domain
-- event, like every other kind (I-NT1 to I-NT5 of linkage 0004 hold unchanged); `@nexttime/shared`'s
-- `NOTIFICATION_KIND_SUBJECT_TYPE` lists the same pairs.
--
-- Rolling back (docs/runbooks/release.md §6): code only. No earlier release writes these rows, and
-- one leaves them out of its every read and count (`KNOWN_KINDS`,
-- application/linkage/notifications.ts); they are there again on the next upgrade. A
-- `StepApprovalUpdated` outbox row an earlier kernel finds has no consumer there and is marked
-- dispatched, so nobody is told of it: the checkpoint itself is in `list_step_approvals` after the
-- next upgrade, and a request settled meanwhile leaves its `step_approval_pending` unread until its
-- recipient reads it.
-- Undoing the schema change, with the kernel stopped: `delete from notifications where kind in
-- ('step_approval_pending', 'step_approval_decided');`, re-add linkage 0007's constraint, then
-- `delete from schema_migrations where module = 'linkage' and version = 8` — without that last step
-- the next upgrade skips this file, the old constraint refuses the kinds, and their outbox rows end
-- dead-lettered.
--
-- Cross-process bootstrap lock: same `linkage`-module key as 0001–0007.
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
    when 'step_approval_pending' then subject_type = 'step_approval'
    when 'step_approval_decided' then subject_type = 'step_approval'
    else false
  end
);
