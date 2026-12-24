import type {
  CapabilityChannel,
  CapabilityScope,
  HandleClaims,
  PrincipalKind,
  Role,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import type { PoolLike } from '../../adapters/db/pool.js';
import type { PresentedCredential, PublishActor } from '../../governance/capability/index.js';
import type { MessageAccess } from '../chat/service.js';
import type { PlatformRole } from '../identity/index.js';

/**
 * application/gateway/capability-handler: the `CapabilityHandler` shape every capability handler
 * (handlers.ts, request-action-handler.ts, operation-manifest-handlers.ts) implements. Split out
 * of handlers.ts (S2.4) so those other files can depend on the *type* without a circular module
 * import back through handlers.ts's own `CAPABILITY_HANDLERS` map (which imports them) —
 * `.dependency-cruiser.cjs`'s `no-circular` check is a warning, not a hard failure, but there is
 * no reason to carry the cycle when it costs nothing to avoid.
 */

export interface CapabilityHandlerResult {
  readonly result: unknown;
  readonly resourceType?: string;
  readonly resourceId?: string;
  /**
   * Optional post-commit continuation (S2.4 two-phase handler — see dispatch.ts's own doc
   * comment for the full contract). When present, `dispatchCapability` runs it *after* the
   * phase-1 transaction (this handler's own `client`) has committed, passing the same `pool` the
   * capability route was given, and uses its resolved value as the capability's real result
   * instead of `result` above. Exists so a handler whose real outcome depends on state becoming
   * visible to *other* connections (e.g. a human approving an ActionRequest from a different
   * request) never has to hold the phase-1 transaction open across that wait — `request_action`
   * (request-action-handler.ts) is the first user.
   */
  readonly afterCommit?: (pool: PoolLike) => Promise<unknown>;
  /** Fields the handler adds to this call's audit row (`dispatch.ts`), after the params — what the
   *  call's params alone do not say (e.g. the suspected-credential count a `publish_*` caller
   *  confirmed). Never a credential. Workspace and platform calls alike (S11 AA3c-1: what a
   *  platform segment's apply or rollback did beyond its params). */
  readonly auditPayload?: Record<string, unknown>;
  /** The params this call's audit copy starts from in place of the call's own (`dispatch.ts`,
   *  still through the same copy), when the handler found what a param named in a form the audit
   *  must not hold: `read_attachment`'s worksheet, named by its uploader's own name, written by
   *  its place (C-005 AT4c-2, design 7.4 item 5; `ownAuditParams`, audit-copy.ts). */
  readonly auditedParams?: Record<string, unknown>;
}

/**
 * The caller-identity facts a handler needs beyond `(client, workspaceId, params)` — S2.6
 * addition, purely additive (see `CapabilityHandler`'s own doc comment below): `channel` is what
 * `application/gateway/meta-ontology-guard.ts`'s I16 check on the graph write path needs
 * (`assertFactHandler`), which `callerContext()` in dispatch.ts already computes for every call
 * but had no way to hand to a handler before this.
 *
 * `scope` (S2.4 addition, purely additive like `channel` before it): the calling Handle's
 * `CapabilityScope` (`{capabilities, resources}`), `undefined` on the human channel (a human
 * Principal has no Handle at all). `request_action`'s handler is the first caller — it needs the
 * requester's `resources.gatekeeper` list to pass through to `governance/policy`'s coverage check
 * (`governance/policy/engine.ts`'s `GATEKEEPER_RESOURCE_SCOPE_KEY` doc comment) — dispatch.ts's
 * `callerContext()` already has `caller.claims.scope` in hand for a handle caller; this field is
 * just where it is threaded through.
 */
export interface CapabilityHandlerContext {
  readonly channel: CapabilityChannel;
  readonly principalId: string;
  readonly scope?: CapabilityScope;
  /**
   * P-A1: set on a `scope:'platform'` call — the acting administrator (`users.id`, `login`). The
   * handler's `workspaceId` argument is `''` and `principalId` is `''` on that path: there is no
   * workspace and no Principal (dispatch.ts's platform branch, adapters/db/platform-context.ts).
   */
  readonly platformUser?: { readonly id: string; readonly login: string };
  /**
   * S2.7 addition, purely additive alongside `scope` above: the calling Handle's full verified
   * claims (`jti`/`sid`/`exp`/`obo`/`scope`), `undefined` on the human channel.
   * `application/task/invoke.ts`'s child-Handle minting needs more than the bare `scope` —
   * `jti` for `par` lineage, `sid` to look up the caller's own WorkerRun (I18 depth), `exp` for
   * the child Handle's ttl cap.
   */
  readonly claims?: HandleClaims;
  /**
   * S3.11 addition, purely additive alongside `scope`/`claims` above: the resolved calling
   * Principal's own identity (`kind`/`role`/`displayName`), `undefined` on the handle channel (a
   * Handle has no Principal row of its own to project — `principalId` there is the Handle's
   * `obo`). `application/gateway/resolve-caller.ts` already resolves this full row for every
   * human-channel call (I13's own `PrincipalRow`) before authorization even runs; threaded
   * through here so a handler that needs "who am I, what's my role" (`get_workspace`'s own
   * `caller` field — the web console has no other way to learn the calling principal's role
   * without inferring it from which capabilities 403) never has to re-query `principals` by API
   * key a second time.
   */
  readonly principal?: {
    readonly id: string;
    readonly kind: PrincipalKind;
    readonly role: Role;
    readonly displayName: string | null;
  };
  /**
   * S8 W1-C addition (resolve_refs's `workspace` kind — ui-audit S10): the console-session
   * administrator behind this human-channel call, when the caller authenticated with the S4.1
   * cookie (`resolve-caller.ts`'s `caller.user`) — `undefined` on the API-key path (no
   * `ConsoleUser` at all, same as `caller.user` itself) and on the handle channel. Distinct from
   * `platformUser` above: that one is set only on a *`scope:'platform'` call* (no workspace, no
   * Principal); this is set on an ordinary workspace-scoped human call made by a login that is
   * *also* a platform administrator, so a handler can grant that one extra bit of cross-workspace
   * authority (resolve_refs's own `workspace` kind: "the caller's own workspace, or platform
   * admins for others") without threading a whole `ConsoleUser` through.
   */
  readonly consoleUser?: { readonly platformRole: PlatformRole };
  /**
   * S11 AA2: set when the call comes through an admin agent's Handle (an `admin_agent` session,
   * dispatch.ts), after the authority check (I-A3) passed — its session and the platform user it
   * acts for (the administrator; the Principal is `principalId`). What reads the platform for it
   * (`application/admin-agent/platform-state.ts`) opens its platform transaction as this user.
   */
  readonly adminAgent?: { readonly sessionId: string; readonly userId: string };
  /**
   * Legacy 759: on a handle-channel call whose Handle names a session, that session's kind
   * (`sessions.kind`) as dispatch read it in this call's own transaction, before anything else —
   * `null` when this workspace has no session of that id. `undefined` when dispatch did not read
   * one (the human channel, a Handle with no `sid`, a context built outside dispatch): a reader
   * that needs the kind then reads it itself (`callingTurnId`).
   */
  readonly handleSessionKind?: string | null;
  /**
   * Legacy 712: on every human-channel call, the credential it was authenticated with — the
   * console session behind the cookie, or the API key it presented, by its hash (dispatch.ts,
   * from the resolved caller). A handler that issues a Handle for this request names it in the
   * role basis, and `issueHandle` refuses it under the authority locks once it is revoked or the
   * key replaced (`credential_revoked`, governance/capability/handles.ts `PresentedCredential`).
   */
  readonly presentedCredential?: PresentedCredential;
  /** Legacy 1180: on every human-channel call, the caller's `web` session as it was resolved with
   *  the credential above. A message is recorded as sent in it (`requireMessageAccess`). */
  readonly webSessionId?: string;
}

/** Legacy 1180: what a human-channel call sends a message with (application/chat `MessageAccess`).
 *  dispatch.ts sets the session for every human caller, so a missing one is a wiring bug. */
export function requireMessageAccess(
  capability: string,
  ctx: CapabilityHandlerContext | undefined,
): MessageAccess {
  if (ctx?.webSessionId === undefined) {
    throw new Error(
      `${capability}: no web session in context (this capability is channel:"human"-only)`,
    );
  }
  return {
    webSessionId: ctx.webSessionId,
    ...(ctx.presentedCredential ? { credential: ctx.presentedCredential } : {}),
  };
}

/** Legacy 712: the human-channel call's credential, for a handler that issues a Handle on it —
 *  dispatch.ts sets it for every caller resolve-caller.ts builds (a console login, or an API key's
 *  hash), so a missing one is a wiring bug, not a caller to issue for. */
export function requirePresentedCredential(
  capability: string,
  ctx: CapabilityHandlerContext | undefined,
): PresentedCredential {
  if (!ctx?.presentedCredential) {
    throw new Error(
      `${capability}: no presented credential in context (this capability is channel:"human"-only)`,
    );
  }
  return ctx.presentedCredential;
}

/**
 * D-24 (`governance/capability/publish-authority.ts`): the caller of a `publish_*` /
 * `deprecate_*` capability, for the service's proposer-or-owner check. Every one of those is
 * `channel: 'human'`, so dispatch.ts has always resolved the Principal — a missing one is a wiring
 * bug, not a caller to wave through.
 */
export function publishActorOf(
  capability: string,
  ctx: CapabilityHandlerContext | undefined,
): PublishActor {
  if (!ctx?.principal) {
    throw new Error(
      `${capability}: no resolved human principal in context (this capability is channel:"human"-only)`,
    );
  }
  return { principalId: ctx.principal.id, role: ctx.principal.role };
}

/**
 * `ctx` is optional so every handler written before S2.6 — none of which declare a 4th parameter
 * — continues to satisfy this type unchanged (a function of fewer parameters is assignable to a
 * type expecting more, TypeScript's own function-parameter-count contravariance); only
 * `dispatch.ts`'s one call site needs to actually pass it.
 */
export type CapabilityHandler = (
  client: PoolClient,
  workspaceId: string,
  params: unknown,
  ctx?: CapabilityHandlerContext,
) => Promise<CapabilityHandlerResult>;
