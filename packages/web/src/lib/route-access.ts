import {
  type CapabilityName,
  type Role,
  getCapability,
  roleMayUseCapability,
} from '@nexttime/shared';
import { type Route, routeFromHash } from './router.js';

/**
 * lib/route-access: what each route needs before its page has anything to show (#541 review N2).
 * The one place a route says it — the sidebar, every in-app link, toast action and deep link ask
 * here (`hooks/useCanOpen`), so an entry the reader's role cannot open is not offered as a link
 * and says whom to ask instead; opening such a route directly still lands on the page's own
 * explanation.
 *
 *   - `capability`: the read the page cannot work without; the reader's workspace role decides
 *     (`roleMayUseCapability`, the kernel's own predicate). An approval's detail (`get_action`)
 *     and the queue (`list_pending`) are open to the same roles.
 *   - `platformAdmin`: a `#/platform/*` page (`scope:'platform'`, the cookie channel decides).
 *
 * A route that is not listed is open to every member of the workspace.
 */
export type RouteRequirement =
  | { readonly capability: CapabilityName }
  | { readonly platformAdmin: true };

const PLATFORM: RouteRequirement = { platformAdmin: true };

export const ROUTE_REQUIRES: Readonly<Partial<Record<Route['kind'], RouteRequirement>>> = {
  approvals: { capability: 'list_pending' },
  // C-017: 审批中心's 我发起的 — every member follows their own requests; an auditor has none.
  myActionRequests: { capability: 'list_my_action_requests' },
  members: { capability: 'list_principals' },
  // Batch 5: another member's agent is an owner's to read and change (the kernel's own rule for
  // `get_agent_profile` / `set_agent_profile` on a different principal); `set_principal_role` is
  // the owner-only capability of the same page.
  memberAgent: { capability: 'set_principal_role' },
  audit: { capability: 'audit_query' },
  evaluation: { capability: 'list_eval_suites' },
  // S11 TR2b: 定时任务 — an auditor cannot list them (not on its read allowlist).
  triggers: { capability: 'list_triggers' },
  // C-036: 通知 — an auditor has no notifications (not on its read allowlist).
  notifications: { capability: 'list_notifications' },
  // Console redesign batch 2: 设置 · 连接 is where a person enters their own credential on each
  // system (and an owner issues their own Handle) — an auditor does neither.
  connections: { capability: 'issue_gate_credential_token' },
  platformOverview: PLATFORM,
  platformUsers: PLATFORM,
  platformWorkspaces: PLATFORM,
  platformIntegrations: PLATFORM,
  platformAdminProposals: PLATFORM,
  platformAdminAgent: PLATFORM,
  platformModules: PLATFORM,
  platformModels: PLATFORM,
  platformSettings: PLATFORM,
  platformRuntime: PLATFORM,
  platformStatus: PLATFORM,
  platformAudit: PLATFORM,
  platformResidue: PLATFORM,
};

/** The requirement of the route an in-app `#/…` href opens (`undefined`: open to every member;
 *  an href outside the hash router, like `/explorer/`, is not this table's to judge). */
export function routeRequirement(href: string): RouteRequirement | undefined {
  if (!href.startsWith('#/')) return undefined;
  return ROUTE_REQUIRES[routeFromHash(href).kind];
}

/** Whether a known workspace role clears an href's role requirement (the sidebar's check; a
 *  component with a caller asks `hooks/useCanOpen`). A platform route is the platform role's to
 *  decide, not this one's. */
export function roleMayOpen(role: Role, href: string): boolean {
  const requirement = routeRequirement(href);
  return (
    requirement === undefined ||
    !('capability' in requirement) ||
    roleMayUseCapability(role, getCapability(requirement.capability))
  );
}

/** Where a nav item leads a reader with this role: its own page, else the part of it their role
 *  opens (`memberHref`), else nowhere — the item is not shown. */
export function navHrefFor(
  role: Role,
  item: { readonly href: string; readonly memberHref?: string },
): string | null {
  if (roleMayOpen(role, item.href)) return item.href;
  return item.memberHref !== undefined && roleMayOpen(role, item.memberHref)
    ? item.memberHref
    : null;
}
