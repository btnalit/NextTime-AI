#!/bin/sh
# check-membership-capabilities-not-in-handle-scope: S3.11's own CI-guard requirement
# (docs/development-tasks.md "中台控制面" — "no capability in the members/governance-management
# set may appear in ENTRY_CEILING_*, WORKER_* capability name sets, or any Handle scope default").
#
# The checked set is every capability packages/shared/src/capabilities.ts registers under the new
# `members` group, plus this task's three governance-group read additions
# (list_grants/list_policies/list_quotas) and three connection-group read additions
# (list_gatekeepers/get_gatekeeper/list_operations) — all `channel: 'human'` by construction
# (`governance/capability/handles.ts`'s own `assertValidScope` already refuses any `channel:
# 'human'` capability in a Handle scope at issuance time; this is the second, independent,
# static check the task's own dispatch asks for, so a future edit to that runtime check — or to
# handles.ts's ceiling-building arrays — cannot silently regress this invariant unnoticed).
#
# `governance/capability/handles.ts` is where every Handle-scope ceiling is built
# (ENTRY_CEILING_CAPABILITIES / WORKER_CEILING_CAPABILITIES / WORKER_INFRASTRUCTURE_CAPABILITY_NAMES
# — every Handle any session ever holds is a subset of one of these two ceilings, by construction
# of `attenuate`/`computeChildHandleScope`, so grepping this one file for a literal hit covers
# "any Handle scope default" too, not just the two named ceiling arrays). A hit here means one of
# these names was added to a ceiling-building array (or otherwise appears as a quoted string in
# this file) — always wrong: these capabilities manage who/what may act on the workspace at all
# and must remain human-channel-only forever (packages/shared/src/capabilities.ts's own
# HUMAN_ONLY_CAPABILITY_NAMES set is the first, registry-level layer of the same rule).
#
# STATUS leftover 89 adds `attest_fact` to the same list: a human attestation is a person's own
# word, so no Handle-scope ceiling may ever carry it (same two-layer rule as above).
#
# S11 GO5b adds a person's operations on a GoalRun (`goal` group): the requester's decisions —
# confirming, resuming, revising, confirming the acceptance, ending with an outcome, running an
# action again — and the owner's stops. An agent proposes a goal; only a person decides about it.
#
# Legacy 150 adds `lookup_users` (members group): an owner's search of the platform's users for
# add_member — the platform user directory never reaches an agent.
#
# Run directly, via `pnpm ci:guards` (root package.json), `make ci`, or the CI `guards` job
# (.github/workflows/ci.yml).
set -eu

HANDLES_FILE="packages/kernel/src/governance/capability/handles.ts"

if [ ! -f "$HANDLES_FILE" ]; then
  echo "check-membership-capabilities-not-in-handle-scope: $HANDLES_FILE not found" >&2
  exit 1
fi

NAMES="list_principals create_principal add_member lookup_users set_principal_role rotate_api_key disable_principal get_workspace list_models list_grants list_policies list_quotas list_gatekeepers get_gatekeeper list_operations get_agent_profile set_agent_profile get_agent_policy set_agent_policy platform_overview list_users create_user update_user set_user_status reset_user_password list_user_memberships add_membership set_membership_role remove_membership merge_user set_user_budget get_platform_settings update_platform_settings platform_audit_query list_workspaces list_platform_models create_workspace update_workspace set_workspace_status set_allowed_models list_connectors set_connector_mode list_connector_presets list_gate_instances get_gate_instance update_gate_instance confirm_gate_manifest test_gate_instance list_external_runtimes revoke_external_runtime list_available_gate_instances enable_gate_instance issue_service_handle create_gate_instance delete_gate_instance issue_gate_host_token issue_gate_credential_token purge_workspace purge_user issue_llm_admin_token attest_fact confirm_goal reject_goal pause_goal resume_goal cancel_goal release_goal_hold revise_goal confirm_goal_acceptance end_goal reconcile_goal_action refute_goal withdraw_goal_refutation list_step_approvals get_step_approval decide_step_approval approve_step_trial"

FOUND=0
for name in $NAMES; do
  if grep -nE "['\"]${name}['\"]" "$HANDLES_FILE" >/dev/null 2>&1; then
    echo "check-membership-capabilities-not-in-handle-scope: \"$name\" (members/governance-management) found in $HANDLES_FILE — it must never appear in a Handle-scope ceiling:" >&2
    grep -nE "['\"]${name}['\"]" "$HANDLES_FILE" >&2
    FOUND=1
  fi
done

if [ "$FOUND" -ne 0 ]; then
  exit 1
fi

exit 0
