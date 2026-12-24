import type { HandleClaims, PresentedCredential } from '../../governance/capability/index.js';
import type { PlatformRole } from '../identity/index.js';
import type { PrincipalRow, SessionRow } from './auth.js';

/**
 * application/gateway/caller: the resolved-caller types, in a leaf module so `authorize.ts`
 * (which needs the type) and `resolve-caller.ts` (which needs `authorize.ts`'s `ForbiddenError`
 * for the S4.1 console-session channel) do not form a cycle. See resolve-caller.ts for the
 * channels and how each is resolved.
 */

/** The platform user behind a console-session caller (S4.1) — absent on the API-key path. */
export interface ConsoleUser {
  readonly id: string;
  readonly login: string;
  readonly displayName: string;
  readonly platformRole: PlatformRole;
  readonly mustChangePassword: boolean;
  /** The `user_sessions` row the cookie names — what `POST /api/auth/logout` revokes. */
  readonly consoleSessionId: string;
  /** Legacy 677: when that session ends by itself (`resolveConsoleUser`: the earlier of the row's
   *  `expires_at` and the cookie's `exp`, both fixed at login). From then on the cookie is refused;
   *  a `/ws` socket it opened closes then (interfaces/ws/server.ts `armSessionExpiry`). Absent
   *  only on a caller made without resolving a cookie (tests). */
  readonly sessionExpiresAt?: Date;
}

export type ResolvedCaller =
  | {
      readonly channel: 'human';
      readonly principal: PrincipalRow;
      readonly session: SessionRow;
      readonly user?: ConsoleUser;
      /** Legacy 712: on the API-key path (no `user`), the `principals.api_key_hash` the request's
       *  key hashed to — never the key itself. A Handle issued for the call is issued only while
       *  the Principal's key is still this one (governance/capability/handles.ts
       *  `PresentedCredential`). */
      readonly apiKeyHash?: string;
    }
  | { readonly channel: 'handle'; readonly claims: HandleClaims }
  /** P-A1: a console-session administrator calling a `scope: 'platform'` capability — no
   *  workspace, no Principal; `user.platformRole` is already verified to be `admin`
   *  (resolve-caller.ts `resolvePlatformCaller`). */
  | { readonly channel: 'platform'; readonly user: ConsoleUser };

/** Legacy 712: what a human-channel caller was authenticated with — the cookie's console session,
 *  or (no console login behind it) the API key it presented, by its hash. `undefined` for a caller
 *  made without resolving either (tests). */
export function presentedCredentialOf(
  caller: Extract<ResolvedCaller, { readonly channel: 'human' }>,
): PresentedCredential | undefined {
  if (caller.user) {
    const { id: userId, consoleSessionId } = caller.user;
    return { kind: 'console_session', userId, consoleSessionId };
  }
  if (caller.apiKeyHash === undefined) return undefined;
  return { kind: 'api_key', principalId: caller.principal.id, apiKeyHash: caller.apiKeyHash };
}
