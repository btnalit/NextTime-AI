import { ATTACHMENT_SOURCE_KIND } from './attachment.js';

/**
 * source-kinds: the kinds of the Sources the platform registers for itself. Each is found again by
 * its kind and a name or metadata the platform chose (a gate's id, a WorkerRun's id, an
 * attachment's id), so a caller's Source of the same kind could stand in for it:
 *   - `gatekeeper`: a gate's own record of what it observed and applied, owned by the gates'
 *     service Principal, named by the gate's id (`metadata.gatekeeperId`). A Source registered
 *     first under that name would become the gate's, and its registrant could observe through it
 *     as the gate (same origin, so its Facts would supersede the gate's).
 *   - `worker_run`: a WorkerRun's results and gate calls, named by the run's id.
 *   - `worker_session`: a WorkerRun's session transcript, private to the person it acted for.
 *   - `evaluation`: a workspace's draft-evaluation summaries, private to the evaluation Principal.
 *   - `attachment`: a file sent in a Chat (C-005 AT2), named by the attachment's id.
 *
 * None is a caller's to take: `register_source` refuses these kinds (400 invalid_params) and
 * `submit_observations` refuses a Source of one (403), its owner's too, so a Source that was taken
 * before the refusal existed cannot be observed through either. A new kind the platform registers
 * for itself goes in this list (the kernel's `platform-source-kinds.guard.test.ts` holds every
 * platform registration to one of these constants).
 */
export const GATEKEEPER_SOURCE_KIND = 'gatekeeper';
export const WORKER_RUN_SOURCE_KIND = 'worker_run';
export const WORKER_SESSION_SOURCE_KIND = 'worker_session';
export const EVALUATION_SOURCE_KIND = 'evaluation';

export const PLATFORM_SOURCE_KINDS = [
  GATEKEEPER_SOURCE_KIND,
  WORKER_RUN_SOURCE_KIND,
  WORKER_SESSION_SOURCE_KIND,
  EVALUATION_SOURCE_KIND,
  ATTACHMENT_SOURCE_KIND,
] as const;

export type PlatformSourceKind = (typeof PLATFORM_SOURCE_KINDS)[number];

const PLATFORM_SOURCE_KIND_SET: ReadonlySet<string> = new Set(PLATFORM_SOURCE_KINDS);

/** Whether `kind` is one of the platform's own Source kinds (exact match: a Source is looked up by
 *  its exact kind, so `Gatekeeper` or `gatekeeper ` is a caller's kind like any other). */
export function isPlatformSourceKind(kind: string): kind is PlatformSourceKind {
  return PLATFORM_SOURCE_KIND_SET.has(kind);
}

/** What a platform Source kind is, for a refusal that names it. */
export const PLATFORM_SOURCE_KIND_PURPOSE: Readonly<Record<PlatformSourceKind, string>> = {
  [GATEKEEPER_SOURCE_KIND]: 'a gate’s record of what it observed and applied',
  [WORKER_RUN_SOURCE_KIND]: 'a Worker run’s results',
  [WORKER_SESSION_SOURCE_KIND]: 'a Worker run’s session transcript',
  [EVALUATION_SOURCE_KIND]: 'the summaries of draft evaluations',
  [ATTACHMENT_SOURCE_KIND]: 'a file sent in a Chat',
};
