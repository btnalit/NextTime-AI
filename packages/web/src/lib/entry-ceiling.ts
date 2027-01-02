import { CAPABILITY_REGISTRY, type Capability, type CapabilityName } from '@nexttime/shared';

/**
 * lib/entry-ceiling: S8 W4 item 2 (leftover "接 Claude Code / MCP 仍要手写 curl") — the console's
 * self-service `issue_handle` form needs to offer the same scope ceiling the kernel itself
 * computes (`packages/kernel/src/governance/capability/handles.ts`'s `ENTRY_CEILING_CAPABILITIES`,
 * `buildEntryCeilingCapabilityNames`), so a member picks from capabilities the Handle can actually
 * carry rather than the full registry (`issue_handle`'s handler silently drops anything outside
 * this ceiling — see `application/gateway/issue-handle-handler.ts`'s own doc comment — so an
 * unfiltered picker would let someone tick a name that quietly vanishes from the result).
 *
 * The kernel module is not importable from web (different package, and it is not re-exported
 * through `@nexttime/shared`), so this mirrors its two building blocks by hand:
 *   - every `group: 'graph'` capability (observe-only by construction) or `propose_*`-prefixed one
 *     that a Handle may carry at all (`channel: 'handle'`; some proposals are a person's only, made
 *     in the console) — computed from the registry, never drifts;
 *   - the fixed extra names below, which must be kept in sync by hand with kernel's own
 *     `ENTRY_CEILING_EXTRA_CAPABILITY_NAMES` if that list ever changes.
 *
 * Deliberately omits kernel's `ENTRY_CEILING_GATE_OBSERVE_CAPABILITY_NAME` placeholder
 * (`'<gate>.<op>'`) — that is not a capability name `issue_handle`'s `scope.capabilities` accepts
 * (gate access is structural: observe-class Operations need no gate scope at all since decision D4
 * was revoked on 2026-09-27 — "只读调用不需要授权" — and `scope.resources.gatekeeper`, which the
 * console offers as a separate gate picker, narrows only the execute-side grant).
 */
const ENTRY_CEILING_EXTRA_CAPABILITY_NAMES: readonly CapabilityName[] = [
  'get_task',
  'get_entry_context',
  'report_turn',
  'invoke_worker',
  'request_connection',
  'record_decision',
  'record_procedure_followed',
  'report_task_outcome',
  'explain',
  'list_allowed_operations',
  'report_task_result',
  'report_tool_calls',
  'observe_operation',
  // S11 GO5c: the goals the Handle's person requested (`propose_goal` joins by its prefix).
  'get_goal',
  'list_goals',
  'get_goal_revision',
  'list_goal_unresolved_actions',
  // S11 GO17: the person's own earlier goals of the same kind, read before writing a plan.
  'find_goal_precedents',
  // S10 E3-3: how the evaluations of the person's own Skill drafts came out.
  'get_skill_draft_verdicts',
  // C-006 TR3c: the person's own scheduled tasks (`propose_trigger` joins by its prefix).
  'list_triggers',
  'get_trigger',
  'list_trigger_runs',
  // C-005 AT2: the files the person sent in a message.
  'list_chat_attachments',
  'get_attachment',
  'read_attachment',
];

/** The kernel's placeholder for reading through any gate: in the scope it answers with when none was
 *  asked for, and not a capability a person picks or counts. */
const GATE_OBSERVE_PLACEHOLDER = '<gate>.<op>';

/** How many capabilities a Handle's answered scope holds, counted as the form counts them. */
export function scopeCapabilityCount(names: readonly string[]): number {
  return names.filter((name) => name !== GATE_OBSERVE_PLACEHOLDER).length;
}

export function entryCeilingCapabilities(): readonly Capability[] {
  const names = new Set<string>(ENTRY_CEILING_EXTRA_CAPABILITY_NAMES);
  for (const capability of CAPABILITY_REGISTRY) {
    if (capability.channel !== 'handle') continue;
    // S11 AA3b: what only an admin agent calls (`propose_admin_proposal`) is in no other Handle, as
    // the kernel's ceiling leaves it out.
    if (capability.adminAgentOnly) continue;
    if (capability.group === 'graph' || capability.name.startsWith('propose_')) {
      names.add(capability.name);
    }
  }
  return CAPABILITY_REGISTRY.filter((capability) => names.has(capability.name));
}
