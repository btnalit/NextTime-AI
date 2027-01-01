import {
  DISPLAY_NAME_MAX_LENGTH,
  LOGIN_MAX_LENGTH,
  UnstorableTextError,
  findUnstorableText,
} from '@nexttime/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CryptoKey } from 'jose';
import { z } from 'zod';
import type { ResolveCallerDeps } from '../../application/gateway/index.js';
import {
  PERSON_ACTING_CONTEXT,
  RETIRED_API_KEY_MESSAGE,
  RetiredApiKeyFormat,
  UnauthorizedError,
  isRetiredApiKeyShape,
  loadHandlePrivateKeyFor,
  lookupPrincipalByApiKey,
  publishSessionKick,
  resolveCaller,
  resolveConsoleUser,
  runWithActingContext,
} from '../../application/gateway/index.js';
import type { MembershipRow, UserRow } from '../../application/identity/index.js';
import {
  CONSOLE_SESSION_TTL_SECONDS,
  CSRF_HEADER,
  CSRF_HEADER_VALUE,
  IdentityError,
  bindPrincipalToUser,
  changeOwnPassword,
  checkPassword,
  claimIdentity,
  clearConsoleSessionCookie,
  createUserSession,
  findUserById,
  listActiveMemberships,
  mintConsoleSessionToken,
  revokeUserSession,
  serializeConsoleSessionCookie,
  updateUserDisplayName,
} from '../../application/identity/index.js';

/**
 * interfaces/http/auth-routes: the console login surface (S4.1; design doc §7.11 "登录"). The
 * first administrator is pre-created by the kernel (identity/setup.ts) — there is no setup route.
 * Cookie-only except `claim` (which is *how* a key-only member gets a cookie) — and none of these
 * routes touch a workspace: a user logs in *before* choosing one (`X-Workspace-Id` on the
 * capability calls that follow, `interfaces/http/capability-route.ts`).
 *
 *   POST /api/auth/bind-api-key      cookie + {apiKey} → the key's Principal (workspace membership)
 *                                    now belongs to the calling user; {user, memberships}. How the
 *                                    pre-created `admin` (identity/setup.ts) — or anyone who logs
 *                                    in with a password — picks up the workspaces they already
 *                                    had under pre-S4.1 API keys. Once per key.
 *   POST /api/auth/claim             Authorization: Bearer <API key> + {login, displayName,
 *                                    password} → the key's passwordless user becomes login-able
 *                                    and the browser gets a console session (self-service
 *                                    migration for a member who has only a key; once only)
 *   POST /api/auth/login             {login, password} → cookie + {user, memberships}; 401
 *                                    `bad_credentials` whether the login, the password or a lock
 *                                    is why not, 403 `disabled` after the right password only
 *   POST /api/auth/logout            revoke the cookie's user_sessions row, clear the cookie (on
 *                                    every outcome, R-15)
 *   GET  /api/auth/me                {user, memberships}
 *   PATCH /api/auth/me               {displayName}
 *   POST /api/auth/password          {currentPassword, newPassword} → clears must_change_password;
 *                                    revokes the user's other console sessions, membership API
 *                                    keys and Handles except running Workers' (R-13)
 *
 * Envelope: the same `{ok:true,result}` / `{ok:false,error:{code,message}}` shape as
 * `/api/cap/*` (packages/shared/src/http.ts), so the web client parses one shape. Every
 * state-changing route requires `X-Requested-With: nexttime` (§7.11 CSRF) — including login and
 * setup, so a cross-site form cannot log the browser into an attacker's account either.
 * `Cache-Control: no-store` on everything that carries a user.
 *
 * Legacy 977: every route is registered through {@link personRoutes}, so it runs in the person's
 * acting context and the audit rows these routes write (`user.identity_claimed`,
 * `principal.user_rebound`, `user.password_changed`) act through `person`, as the same person's
 * capability calls do. `user.login_locked` is the platform's own act and says so itself
 * (`auditLoginLock`, identity/users.ts).
 */

export type AuthRouteDeps = ResolveCallerDeps;

const LoginBody = z.object({ login: z.string().min(1), password: z.string().min(1) }).strict();
const BindBody = z.object({ apiKey: z.string().min(1) }).strict();
// Legacy 309: a login and a display name have the caps `create_user` / `update_user` give them.
const ClaimBody = z
  .object({
    login: z.string().min(1).max(LOGIN_MAX_LENGTH),
    displayName: z.string().min(1).max(DISPLAY_NAME_MAX_LENGTH),
    password: z.string().min(1),
  })
  .strict();
const PasswordBody = z
  .object({ currentPassword: z.string().min(1), newPassword: z.string().min(1) })
  .strict();
const ProfileBody = z
  .object({ displayName: z.string().min(1).max(DISPLAY_NAME_MAX_LENGTH) })
  .strict();

interface WireUser {
  readonly id: string;
  readonly login: string;
  readonly displayName: string;
  readonly platformRole: 'admin' | 'user';
  readonly mustChangePassword: boolean;
}

interface WireMembership {
  readonly workspaceId: string;
  readonly workspaceName: string;
  /** Legacy 596: the console marks a trial (`admin_trial`) workspace in its switcher and sidebar. */
  readonly workspacePurpose: string;
  readonly principalId: string;
  readonly role: string;
}

function toWireUser(user: UserRow): WireUser {
  return {
    id: user.id,
    login: user.login,
    displayName: user.displayName,
    platformRole: user.platformRole,
    mustChangePassword: user.mustChangePassword,
  };
}

function toWireMembership(m: MembershipRow): WireMembership {
  return {
    workspaceId: m.workspaceId,
    workspaceName: m.workspaceName,
    workspacePurpose: m.workspacePurpose,
    principalId: m.principalId,
    role: m.role,
  };
}

type Envelope =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } };

function fail(reply: FastifyReply, status: number, code: string, message: string): Envelope {
  reply.code(status);
  return { ok: false, error: { code, message } };
}

/** Legacy 320: a login or display name holding U+0000 cannot be stored or looked up — refused
 *  400 `unstorable_text` before any query, instead of failing inside one as a 500. Legacy 837:
 *  half of a surrogate pair too — a `text` column stores it as U+FFFD, so the account would be
 *  claimed or renamed under a name nobody sent. */
function unstorableField(
  reply: FastifyReply,
  route: string,
  fields: Record<string, string>,
): Envelope | undefined {
  const found = findUnstorableText(fields);
  if (found === undefined) return undefined;
  return fail(
    reply,
    400,
    'unstorable_text',
    new UnstorableTextError(route, found, 'the field').message,
  );
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function hasCsrfHeader(request: FastifyRequest): boolean {
  return firstHeader(request.headers[CSRF_HEADER]) === CSRF_HEADER_VALUE;
}

/** Maps the identity module's typed errors; anything else is a 500 with no detail leaked. */
function mapAuthError(request: FastifyRequest, reply: FastifyReply, err: unknown): Envelope {
  if (err instanceof UnauthorizedError) return fail(reply, 401, 'unauthorized', 'unauthorized');
  if (err instanceof IdentityError) {
    switch (err.kind) {
      case 'login_taken':
        return fail(reply, 409, err.kind, err.message);
      case 'user_not_found':
        return fail(reply, 404, err.kind, err.message);
      case 'invalid_api_key':
        return fail(reply, 401, err.kind, err.message);
      case 'already_claimed':
      case 'already_member':
      case 'bind_contended':
      case 'last_admin':
        return fail(reply, 409, err.kind, err.message);
      default:
        return fail(reply, 400, err.kind, err.message);
    }
  }
  request.log.error({
    route: request.routeOptions.url,
    errorName: err instanceof Error ? err.name : typeof err,
  });
  return fail(reply, 500, 'internal_error', 'internal error');
}

/** Mints the cookie for a fresh `user_sessions` row and installs it on `reply`. */
async function installSession(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AuthRouteDeps,
  privateKey: CryptoKey,
  user: UserRow,
): Promise<Envelope> {
  const session = await createUserSession(deps.pool, user.id, {
    userAgent: firstHeader(request.headers['user-agent']),
  });
  const minted = await mintConsoleSessionToken({
    privateKey,
    userId: user.id,
    sessionId: session.id,
  });
  reply.header(
    'Set-Cookie',
    serializeConsoleSessionCookie(minted.token, CONSOLE_SESSION_TTL_SECONDS),
  );
  const memberships = await listActiveMemberships(deps.pool, user.id);
  return {
    ok: true,
    result: {
      user: toWireUser(user),
      memberships: memberships.map(toWireMembership),
      expiresAt: minted.expiresAt.toISOString(),
    },
  };
}

async function signingKeyOr503(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AuthRouteDeps,
): Promise<CryptoKey | Envelope> {
  try {
    return await loadHandlePrivateKeyFor(deps);
  } catch (err) {
    request.log.error({
      route: request.routeOptions.url,
      errorName: err instanceof Error ? err.name : typeof err,
    });
    return fail(
      reply,
      503,
      'sessions_unavailable',
      'console sessions are not configured on this kernel',
    );
  }
}

function isEnvelope(value: unknown): value is Envelope {
  return typeof value === 'object' && value !== null && 'ok' in value;
}

type AuthRouteHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<Envelope>;

/**
 * Legacy 977: the routes below, each run as the person by hand (substrate/audit/acting-context.ts,
 * its fourth place): whoever signs in, claims a login with their key, binds a key or changes their
 * own password acts through no agent. The context closes when the route settles. The only way this
 * file registers a route, so a route added here cannot leave its audit rows without it.
 */
function personRoutes(app: FastifyInstance) {
  const asPerson =
    (handler: AuthRouteHandler): AuthRouteHandler =>
    (request, reply) =>
      runWithActingContext(PERSON_ACTING_CONTEXT, () => handler(request, reply));
  return {
    get: (url: string, handler: AuthRouteHandler) => app.get(url, asPerson(handler)),
    post: (url: string, handler: AuthRouteHandler) => app.post(url, asPerson(handler)),
    patch: (url: string, handler: AuthRouteHandler) => app.patch(url, asPerson(handler)),
  };
}

export function registerAuthRoutes(server: FastifyInstance, deps: AuthRouteDeps): void {
  const app = personRoutes(server);
  server.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/auth/')) {
      reply.header('Cache-Control', 'no-store');
    }
  });

  app.post('/api/auth/bind-api-key', async (request, reply): Promise<Envelope> => {
    if (!hasCsrfHeader(request)) {
      return fail(
        reply,
        403,
        'csrf_header_required',
        `send X-Requested-With: ${CSRF_HEADER_VALUE}`,
      );
    }
    const body = BindBody.safeParse(request.body ?? {});
    if (!body.success) return fail(reply, 400, 'invalid_params', 'apiKey is required');
    try {
      const consoleUser = await resolveConsoleUser(request.headers.cookie, deps);
      // Legacy 906: a key minted before the `ntk_` prefix is never looked up; say why.
      if (isRetiredApiKeyShape(body.data.apiKey)) {
        return fail(reply, 401, 'invalid_api_key', RETIRED_API_KEY_MESSAGE);
      }
      const principal = await lookupPrincipalByApiKey(deps.pool, body.data.apiKey);
      if (!principal || principal.kind !== 'human') {
        return fail(reply, 401, 'invalid_api_key', 'that API key does not belong to a person');
      }
      await bindPrincipalToUser(deps.pool, {
        userId: consoleUser.id,
        workspaceId: principal.workspaceId,
        principalId: principal.id,
      });
      const user = await findUserById(deps.pool, consoleUser.id);
      if (!user) return fail(reply, 401, 'unauthorized', 'unauthorized');
      const memberships = await listActiveMemberships(deps.pool, user.id);
      return {
        ok: true,
        result: { user: toWireUser(user), memberships: memberships.map(toWireMembership) },
      };
    } catch (err) {
      return mapAuthError(request, reply, err);
    }
  });

  app.post('/api/auth/claim', async (request, reply): Promise<Envelope> => {
    if (!hasCsrfHeader(request)) {
      return fail(
        reply,
        403,
        'csrf_header_required',
        `send X-Requested-With: ${CSRF_HEADER_VALUE}`,
      );
    }
    const body = ClaimBody.safeParse(request.body ?? {});
    if (!body.success)
      return fail(
        reply,
        400,
        'invalid_params',
        `login (at most ${LOGIN_MAX_LENGTH} characters), displayName (at most ${DISPLAY_NAME_MAX_LENGTH}) and password are required`,
      );
    const claimRefused = unstorableField(reply, 'auth/claim', {
      login: body.data.login,
      displayName: body.data.displayName,
    });
    if (claimRefused) return claimRefused;
    // The API key *is* the proof of identity here — never the cookie (a cookie user already has
    // a password and nothing to claim).
    let caller: Awaited<ReturnType<typeof resolveCaller>>;
    try {
      caller = await resolveCaller(request.headers.authorization, deps);
    } catch (err) {
      // Legacy 906: a key minted before the `ntk_` prefix claims nothing; say why.
      const retired = err instanceof UnauthorizedError && err.cause instanceof RetiredApiKeyFormat;
      return fail(
        reply,
        401,
        'unauthorized',
        retired ? RETIRED_API_KEY_MESSAGE : 'send your API key as Authorization: Bearer',
      );
    }
    if (caller.channel !== 'human') {
      return fail(reply, 401, 'unauthorized', 'a Handle cannot claim an identity');
    }
    const key = await signingKeyOr503(request, reply, deps);
    if (isEnvelope(key)) return key;
    try {
      const user = await claimIdentity(deps.pool, {
        workspaceId: caller.principal.workspaceId,
        principalId: caller.principal.id,
        ...body.data,
      });
      return await installSession(request, reply, deps, key, user);
    } catch (err) {
      return mapAuthError(request, reply, err);
    }
  });

  app.post('/api/auth/login', async (request, reply): Promise<Envelope> => {
    if (!hasCsrfHeader(request)) {
      return fail(
        reply,
        403,
        'csrf_header_required',
        `send X-Requested-With: ${CSRF_HEADER_VALUE}`,
      );
    }
    const body = LoginBody.safeParse(request.body ?? {});
    if (!body.success) return fail(reply, 400, 'invalid_params', 'login and password are required');
    const loginRefused = unstorableField(reply, 'auth/login', { login: body.data.login });
    if (loginRefused) return loginRefused;
    const key = await signingKeyOr503(request, reply, deps);
    if (isEnvelope(key)) return key;
    try {
      const check = await checkPassword(deps.pool, body.data.login, body.data.password, 'sign_in');
      if (!check.ok) {
        // `disabled` is only ever said after the right password. Every other refusal is one answer
        // (legacy 1248), worded to be true of each. Whether a lock refused it is in the log here, by
        // the account's id, never what was typed; the lock itself is in the platform audit
        // (`user.login_locked`).
        if (check.reason === 'disabled') {
          return fail(reply, 403, 'disabled', 'this account is disabled');
        }
        if (check.reason === 'locked') {
          request.log.warn({
            event: 'login_refused',
            route: request.routeOptions.url,
            reason: check.reason,
            userId: check.userId,
          });
        }
        return fail(
          reply,
          401,
          'bad_credentials',
          'login or password is incorrect, or there were too many failed attempts; try again in a few minutes',
        );
      }
      return await installSession(request, reply, deps, key, check.user);
    } catch (err) {
      return mapAuthError(request, reply, err);
    }
  });

  app.post('/api/auth/logout', async (request, reply): Promise<Envelope> => {
    if (!hasCsrfHeader(request)) {
      return fail(
        reply,
        403,
        'csrf_header_required',
        `send X-Requested-With: ${CSRF_HEADER_VALUE}`,
      );
    }
    // Review 2026-10-02 R-15: the browser drops the cookie on every outcome from here on — an
    // expired or already-revoked cookie (idempotent 200), and a revocation that failed (500): the
    // user asked to sign out, and keeping the HttpOnly cookie would hand the session to whoever
    // next opens this browser. Set before the attempt so no error path can skip it.
    reply.header('Set-Cookie', clearConsoleSessionCookie());
    try {
      const user = await resolveConsoleUser(request.headers.cookie, deps);
      await revokeUserSession(deps.pool, user.consoleSessionId);
      // R-05: every /ws socket this console session opened closes too (another tab included).
      publishSessionKick({ consoleSessionId: user.consoleSessionId });
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) return mapAuthError(request, reply, err);
    }
    return { ok: true, result: { loggedOut: true } };
  });

  app.get('/api/auth/me', async (request, reply): Promise<Envelope> => {
    try {
      const consoleUser = await resolveConsoleUser(request.headers.cookie, deps);
      const user = await findUserById(deps.pool, consoleUser.id);
      if (!user) return fail(reply, 401, 'unauthorized', 'unauthorized');
      const memberships = await listActiveMemberships(deps.pool, user.id);
      return {
        ok: true,
        result: { user: toWireUser(user), memberships: memberships.map(toWireMembership) },
      };
    } catch (err) {
      return mapAuthError(request, reply, err);
    }
  });

  app.patch('/api/auth/me', async (request, reply): Promise<Envelope> => {
    if (!hasCsrfHeader(request)) {
      return fail(
        reply,
        403,
        'csrf_header_required',
        `send X-Requested-With: ${CSRF_HEADER_VALUE}`,
      );
    }
    const body = ProfileBody.safeParse(request.body ?? {});
    if (!body.success)
      return fail(
        reply,
        400,
        'invalid_params',
        `displayName is required, at most ${DISPLAY_NAME_MAX_LENGTH} characters`,
      );
    const profileRefused = unstorableField(reply, 'auth/me', {
      displayName: body.data.displayName,
    });
    if (profileRefused) return profileRefused;
    try {
      const consoleUser = await resolveConsoleUser(request.headers.cookie, deps);
      const user = await updateUserDisplayName(deps.pool, consoleUser.id, body.data.displayName);
      return { ok: true, result: { user: toWireUser(user) } };
    } catch (err) {
      return mapAuthError(request, reply, err);
    }
  });

  app.post('/api/auth/password', async (request, reply): Promise<Envelope> => {
    if (!hasCsrfHeader(request)) {
      return fail(
        reply,
        403,
        'csrf_header_required',
        `send X-Requested-With: ${CSRF_HEADER_VALUE}`,
      );
    }
    const body = PasswordBody.safeParse(request.body ?? {});
    if (!body.success) {
      return fail(reply, 400, 'invalid_params', 'currentPassword and newPassword are required');
    }
    try {
      const consoleUser = await resolveConsoleUser(request.headers.cookie, deps);
      const outcome = await changeOwnPassword(deps.pool, {
        userId: consoleUser.id,
        consoleSessionId: consoleUser.consoleSessionId,
        currentPassword: body.data.currentPassword,
        newPassword: body.data.newPassword,
      });
      if (!outcome.ok) {
        // R-13: wrong current passwords count toward the login lockout (identity/credentials.ts).
        if (outcome.reason === 'locked') {
          return fail(reply, 423, 'locked', 'too many failed attempts; try again in a few minutes');
        }
        return fail(reply, 401, 'bad_credentials', 'current password is incorrect');
      }
      // R-13: the change revoked the user's other console sessions, the memberships' API keys and
      // their Handles (running Workers' excepted); close the open /ws sockets too — every socket
      // but this console session's own.
      for (const consoleSessionId of outcome.revoked.consoleSessionIds) {
        publishSessionKick({ consoleSessionId });
      }
      publishSessionKick({ apiKeyPrincipalIds: outcome.revoked.principalIds });
      return { ok: true, result: { user: toWireUser(outcome.user) } };
    } catch (err) {
      return mapAuthError(request, reply, err);
    }
  });
}
