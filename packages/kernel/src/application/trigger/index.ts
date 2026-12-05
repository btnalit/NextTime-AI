/**
 * application/trigger (C-006; docs/console-backend-followup-design-2026-12-03.md §5): scheduled
 * tasks (Triggers) — a person's standing instruction to start a goal at set times in their name.
 *
 *   - `schedule.ts`: when one fires — the kernel's own reading of cron expressions and time zones.
 *   - `store.ts`: the `triggers` / `trigger_revisions` rows (migrations/goal/0021).
 *   - `views.ts`: who may read one, and every read of one as `wire/trigger.ts` shapes it.
 *   - `service.ts`: a person's changes to theirs (TR2).
 *   - `proposals.ts`: an entry agent's proposals, and their person's decision on each (TR3c).
 *   - `fire.ts`: a run of one — scheduled, by hand — and what the end of its goal changes (TR3).
 *   - `timer.ts`: what makes the scheduled ones run (TR3).
 *   - `errors.ts`: why an operation on one is refused.
 */

export { TriggerError, type TriggerErrorCode, triggerNotFound } from './errors.js';
export {
  CATCH_UP_GRACE_MS,
  type DueTrigger,
  type FireOptions,
  MAX_MISSED_RECORDED,
  type RunTriggerNowInput,
  type TriggerFireDeps,
  type TriggerPushes,
  dueTimes,
  failureStreak,
  fireDueTrigger,
  publishTriggerPushes,
  runTriggerNow,
  settleTriggerGoal,
} from './fire.js';
export {
  DEFAULT_TRIGGER_FIRE_BATCH,
  DEFAULT_TRIGGER_TIMER_INTERVAL_MS,
  type TriggerGoalSource,
  type TriggerTickOptions,
  claimDueTriggers,
  registerTriggerGoalConsumer,
  runTriggerTick,
} from './timer.js';
export {
  type CronSpec,
  type ScheduleProblem,
  checkSchedule,
  instantOfWall,
  isTimezone,
  nextRunTimes,
  parseCron,
} from './schedule.js';
export {
  type DecideProposalInput,
  type ProposeTriggerInput,
  type ProposeTriggerOutcome,
  type TriggerProposalCard,
  claimExpiredProposals,
  confirmTrigger,
  expireTriggerProposal,
  proposeTrigger,
  rejectTrigger,
} from './proposals.js';
export {
  type CreateTriggerInput,
  type TriggerActor,
  type TriggerChange,
  type TriggerChangeResult,
  type TriggerOperationInput,
  type TriggerWriteOptions,
  type UpdateTriggerInput,
  createTrigger,
  deleteTrigger,
  pauseTrigger,
  releaseTriggerHold,
  resumeTrigger,
  updateTrigger,
} from './service.js';
export {
  type StoredTriggerAction,
  type TriggerDefinition,
  type TriggerRevisionRow,
  type TriggerRow,
  readRevision,
  readTrigger,
} from './store.js';
export {
  type ListTriggerRunsFilter,
  type ListTriggersFilter,
  type Page,
  type PageOptions,
  type TriggerViewer,
  assertScheduleAllowed,
  getTriggerRowVisibleTo,
  getTriggerVisibleTo,
  listTriggerRunsVisibleTo,
  readTriggerRunWire,
  listTriggersVisibleTo,
  previewTriggerSchedule,
  readRevisionWire,
  toWireTrigger,
  toWireTriggers,
  triggerVisibleTo,
} from './views.js';
