-- module: core, version: 0072
--
-- 0072_turn_queue (legacy 1180). A person's agent is one process that answers one message at a time
-- (`packages/agent-host/src/host.ts`), over all of the person's Chats with it. The kernel only knew
-- the rule for one Chat (0008's `activities_one_running_turn_per_chat_uidx`), so a message sent in a
-- second Chat meanwhile began a second `running` Turn, agent-host refused it, and the Turn ended
-- `failed` with nothing said in the Chat. Such a Turn now waits as `queued` (`TURN_STATUS_VALUES`)
-- and starts when the one before it ends (`application/chat/turn-queue.ts`).
--
-- `activities.started_at`: when the Activity began to run. `created_at` says when a Turn's message
-- was sent, and the two now differ. Null for a Turn in the queue, and for one that ended there: it
-- never ran. The default keeps every writer that does not know the column right, the previous
-- release's included; only an insert into the queue says null. Rows from before are filled in for
-- Turns alone (they began when they were created); nothing reads the column of another kind.
--
-- Which agent a Turn is for: the person who started it (`started_by`) and whether it is their admin
-- agent's (`metadata.sessionKind = 'admin_agent'`) or their entry agent's (anything else). Both are
-- written when the Turn is inserted and never change (0052's `activities_trigger_record_guard`),
-- which is what lets an index rely on them. The expression is `adminAgentTurnSql`
-- (`substrate/epistemic/activities.ts`).
--
--   1. `activities_one_running_turn_per_agent_uidx`: at most one `running` Turn per agent. The
--      kernel's own rule now, not only agent-host's. Over the Turns whose starts are numbered
--      (`metadata.startAttempt`, written with every Turn from this release on): the previous release
--      begins several at once, and has to go on working on this schema (rolling back, below). A
--      queued one is always numbered (`activities_queued_not_started_check`), so none leaves the
--      queue unseen.
--   2. `activities_one_open_turn_per_chat_uidx`: at most one unfinished Turn, running or queued, per
--      Chat. 0008's index is kept: it is implied by this one, and the previous release names it.
--   3. `activities_open_turns_idx`: a person's unfinished Turns, in the order sent — is the agent
--      free, who is next. The sweep that starts what an event missed reads it every few seconds.
--   4. `activities_turns_started_idx`: a person's Turns by when they ran, for the question every
--      model call and egress connection asks (`host-bridge/turn-attribution.ts`).
--
-- Rolling back (docs/runbooks/release.md §6): the code alone. The previous release never writes
-- `queued`, never numbers a start and does not read the column. One thing is left to do: a Chat whose
-- Turn was waiting at that moment takes no message there, because of (2), and that release never ends
-- such a Turn. Once it runs (nothing there writes `queued`):
--   update activities set status = 'interrupted', ended_at = now()
--     where kind = 'agent_turn' and status = 'queued';
--
-- Cross-process bootstrap lock: see 0001_identity.sql — the first statement of every file in this
-- module.
select pg_advisory_xact_lock(7241000101);

alter table activities add column if not exists started_at timestamptz;

update activities set started_at = created_at
where kind = 'agent_turn' and started_at is null and status <> 'queued';

alter table activities alter column started_at set default now();

alter table activities drop constraint if exists activities_queued_not_started_check;
alter table activities add constraint activities_queued_not_started_check
  check (status <> 'queued'
    or (started_at is null and ended_at is null and metadata ? 'startAttempt'));

create unique index if not exists activities_one_running_turn_per_agent_uidx
  on activities (workspace_id, started_by, (coalesce(metadata ->> 'sessionKind', '') = 'admin_agent'))
  where kind = 'agent_turn' and status = 'running' and metadata ? 'startAttempt';

create unique index if not exists activities_one_open_turn_per_chat_uidx
  on activities (workspace_id, chat_id)
  where kind = 'agent_turn' and status in ('running', 'queued');

create index if not exists activities_open_turns_idx
  on activities (workspace_id, started_by, created_at, id)
  where kind = 'agent_turn' and status in ('running', 'queued');

create index if not exists activities_turns_started_idx
  on activities (workspace_id, started_by, started_at)
  where kind = 'agent_turn' and started_at is not null;
