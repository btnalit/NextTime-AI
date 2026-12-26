import { MAX_WORKER_RUN_TOOL_CALL_RECORDS, type ReportedToolCall } from '@nexttime/shared';
import type { PoolClient } from 'pg';

/**
 * application/task/skill-reads (legacy 1238): whether a Skill a WorkerRun loaded was read by its
 * Worker. A Skill is mounted as `skills/<name>/SKILL.md`; pi puts its name and description in the
 * Worker's prompt, and its text reaches the Worker only when the Worker opens that file. So what a
 * run did says something about a Skill version's text only when it did.
 *
 * Kept in `worker_run_skill_reads` (migrations/worker/0016), from the tool calls the run's runtime
 * reports: its account of the run, as trustworthy as the run's answer and no more
 * (`packages/shared` worker-tool-calls.ts).
 */

/**
 * SQL: the `SkillTextReach` of the `worker_run_skills` row `load` in its `worker_runs` row `run`.
 * `not_read` only for an ended run whose reported calls are all on record: with none reported (a
 * runtime or Handle that does not report, a run before task/0016) or as many as a run keeps, one
 * that read the Skill may be missing.
 */
export function skillTextReachSql(load: string, run: string): string {
  return `case
    when exists (
      select 1 from worker_run_skill_reads d
       where d.workspace_id = ${load}.workspace_id and d.worker_run_id = ${load}.worker_run_id
         and d.skill_id = ${load}.skill_id) then 'read'
    when ${run}.status = 'terminated' and (
      select count(*) from worker_run_tool_calls c
       where c.workspace_id = ${load}.workspace_id and c.worker_run_id = ${load}.worker_run_id
    ) between 1 and ${MAX_WORKER_RUN_TOOL_CALL_RECORDS - 1} then 'not_read'
    else 'unknown' end`;
}

/** How far into a Skill's text a tool's answer must repeat it to have shown it. */
const COMPARED_CHARS = 200;

interface LoadedSkillText {
  readonly skill_id: string;
  readonly name: string;
  readonly markdown: string;
}

/** What a tool answered, as its text parts were reported. */
function resultText(result: unknown): string {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return typeof result === 'string' ? result : '';
  return content
    .map((part) => (part as { text?: unknown } | null)?.text)
    .filter((text): text is string => typeof text === 'string')
    .join('\n');
}

/**
 * Whether a reported call showed the Worker the Skill's text: a finished `read` of its file (any
 * part of it), or any other finished call whose answer holds the start of the text — `cat`, by
 * whatever path it was named. A command that only names the file (`ls`, `wc`) did not.
 */
export function showsSkillText(
  call: Pick<ReportedToolCall, 'name' | 'outcome' | 'args' | 'result'>,
  skill: { readonly name: string; readonly markdown: string },
): boolean {
  if (call.outcome !== 'done') return false;
  if (call.name === 'read') {
    const path = (call.args as { path?: unknown } | null | undefined)?.path;
    return typeof path === 'string' && path.endsWith(`/${skill.name}/SKILL.md`);
  }
  const start = skill.markdown.trim().slice(0, COMPARED_CHARS);
  return start.length > 0 && resultText(call.result).includes(start);
}

/** Records which of the run's loaded Skills `calls` read, for those not on record yet. */
export async function recordSkillReads(
  client: PoolClient,
  workspaceId: string,
  workerRunId: string,
  calls: readonly ReportedToolCall[],
): Promise<void> {
  const loaded = await client.query<LoadedSkillText>(
    `select l.skill_id, s.name, s.markdown
       from worker_run_skills l
       join skills s
         on s.workspace_id = l.workspace_id and s.id = l.skill_id and s.version = l.skill_version
      where l.workspace_id = $1 and l.worker_run_id = $2
        and not exists (
          select 1 from worker_run_skill_reads d
           where d.workspace_id = l.workspace_id and d.worker_run_id = l.worker_run_id
             and d.skill_id = l.skill_id)`,
    [workspaceId, workerRunId],
  );
  for (const skill of loaded.rows) {
    const call = calls.find((candidate) => showsSkillText(candidate, skill));
    if (!call) continue;
    await client.query(
      `insert into worker_run_skill_reads (workspace_id, worker_run_id, skill_id, tool_call_id)
       values ($1, $2, $3, $4)
       on conflict do nothing`,
      [workspaceId, workerRunId, skill.skill_id, call.toolCallId],
    );
  }
}
