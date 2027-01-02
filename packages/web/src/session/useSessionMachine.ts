import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type MeResult,
  type SessionResult,
  type WireMembership,
  type WireUser,
  logout as apiLogout,
  getMe,
  getMeRetrying,
  isSignedOutError,
  setWorkspaceCookie,
} from '../lib/auth-api.js';
import { clearDrafts, keepDraftsOf } from '../lib/drafts.js';
import { HttpClient } from '../lib/http-client.js';
import { clearRecentWorkspaces, keepRecentWorkspacesOf } from '../lib/recent-workspaces.js';
import { hrefs, navigate } from '../lib/router.js';
import {
  clearApiKey,
  clearSignOutPending,
  isSignOutPending,
  loadApiKey,
  loadSelectedWorkspaceId,
  markSignOutPending,
  saveApiKey,
  saveSelectedWorkspaceId,
} from '../lib/session.js';
import { WsClient, isSessionRefusal } from '../lib/ws-client.js';
import { wsUrl } from '../lib/ws-url.js';
import { isDefaultLanding } from '../routes.js';
import type { PreSessionState, Session } from './types.js';

/** Legacy 1249 (design round 4, 「平台连不上」): how often the unreachable page asks again by itself. */
const UNREACHABLE_RETRY_MS = 10_000;

/** R-64: a workspace switch that did not happen — the current session is still the one shown.
 *  `seq` changes per failure so the same workspace failing twice is announced twice; `generation`
 *  is the session it happened in, so a later session never announces it again. */
export interface WorkspaceSwitchFailure {
  readonly seq: number;
  readonly generation: number;
  readonly workspaceId: string;
  readonly workspaceName: string | undefined;
  /** Where the switch would have landed (Legacy 649: a reload into the workspace lands there). */
  readonly destination: string;
  readonly error: unknown;
}

/** How one `openCookieSession` attempt ended. `superseded`: a later attempt, a logout or a newer
 *  session took over first (nothing to report). `kept`: it failed, and — asked to — left the
 *  session it was replacing published (R-64). `fellBack`: it failed and the machine fell back to
 *  a pre-session state. */
type OpenCookieSessionOutcome =
  | { readonly kind: 'opened' }
  | { readonly kind: 'superseded' }
  | { readonly kind: 'kept'; readonly error: unknown }
  | { readonly kind: 'fellBack' };

/** What `App` renders from and wires into the login / pre-session / routed pages. */
export interface SessionMachine {
  readonly session: Session | null;
  readonly preSession: PreSessionState;
  readonly apiKeyConnecting: boolean;
  readonly apiKeyError: unknown | null;
  readonly switchingWorkspace: boolean;
  /** R-64: the last workspace switch that failed (the current session stayed), or `null`. */
  readonly workspaceSwitchFailure: WorkspaceSwitchFailure | null;
  /** `LoginPage`'s API-key channel. */
  readonly connectApiKey: (apiKey: string) => Promise<void>;
  /** `LoginPage`'s password channel and every other cookie entry (`/api/auth/*` result). */
  readonly proceedAfterCookieAuth: (
    user: WireUser,
    memberships: readonly WireMembership[],
  ) => Promise<void>;
  /** "Forget key" (API-key session) — closes the socket, clears the stored key. */
  readonly forgetKey: () => void;
  /** "Sign out" (cookie session or pre-session) — closes the socket, revokes server-side. */
  readonly cookieLogout: () => Promise<void>;
  readonly switchWorkspace: (workspaceId: string, destination?: string) => Promise<void>;
  /** R-64: re-reads `GET /api/auth/me` into the published cookie session's `user`/`memberships` —
   *  after the signed-in user's own memberships changed (an admin delegating themselves owner, a
   *  workspace created with them as its owner) or a switch failed. The membership list is
   *  otherwise a login-time snapshot. */
  readonly refreshMemberships: () => Promise<void>;
  readonly userChanged: (user: WireUser) => void;
  readonly keyBound: (result: MeResult) => void;
  readonly claimed: (result: SessionResult) => void;
  readonly passwordChanged: (user: WireUser) => void;
  /** Legacy 868: the `unreachable` page's 「立即重试」 and 「去登录」. */
  readonly retryBoot: () => Promise<void>;
  readonly leaveUnreachable: () => Promise<void>;
}

export interface SessionMachineOptions {
  /** Re-reads the hash into the route state *synchronously* — called right after a `navigate`
   *  whose landing must be visible to the very next `setSession` (see `proceedAfterCookieAuth`).
   *  `App` passes `useHashRoute`'s own `syncRoute`. */
  readonly syncRoute: () => void;
}

/**
 * session/useSessionMachine: the session + connection state machine `App.tsx` used to inline
 * (C23 split, console-completion-plan §5.8; design doc §7.6, §7.11; S1.8, S2.10, S4.1). Owns the
 * single `WsClient` (§7.6 "一个 WebSocket") and the single `HttpClient` — every page receives
 * them through `Session`, never constructs its own.
 *
 * Two independent credential channels reach the same shell: the pre-existing API key
 * (`lib/session.ts` sessionStorage, re-used on reload to reconnect) and, S4.1, the console session
 * cookie (HttpOnly — this module never reads it, only `GET /api/auth/me`'s response). Boot sequence
 * (P-A1 revised — no setup token/page any more; the kernel pre-creates `admin`, design doc §4):
 *   1. `GET /api/auth/me`. 200 → cookie session (`proceedAfterCookieAuth` below decides
 *      changePassword / noWorkspace / platform-only / open-a-workspace from there). 401 → `login`,
 *      also trying the stored API key auto-connect — the two channels are independent. Legacy
 *      868: any other failure (a network error, a proxy's page, a 5xx) is tried again a few
 *      times first; still not reached → `unreachable` (never `login`: a network blip during a
 *      reload no longer looks like being signed out). R-15: when
 *      this browser's last sign-out never reached the kernel (`lib/session.ts`
 *      `isSignOutPending`), boot retries `POST /api/auth/logout` instead and goes to `login`
 *      without asking `/me` — a cookie the user signed out of is never resumed.
 *   2. Workspace selection (`proceedAfterCookieAuth`): auto-select when there is exactly one
 *      active membership; else the last-selected workspace from this tab's sessionStorage if it is
 *      still a membership; else (deviation from a literal "none" — there is no separate workspace-
 *      chooser screen in this task's scope) the first membership, with the Sidebar's switcher
 *      (`>1` membership) covering the rest. Zero memberships: `platformRole === 'admin'` opens a
 *      platform-only session (`openPlatformOnlySession`) landing on `#/platform/overview`;
 *      `platformRole === 'user'` sees `NoWorkspacePage`.
 */
export function useSessionMachine({ syncRoute }: SessionMachineOptions): SessionMachine {
  const [session, setSession] = useState<Session | null>(null);
  const [preSession, setPreSession] = useState<PreSessionState>({ kind: 'boot' });
  const [apiKeyConnecting, setApiKeyConnecting] = useState(false);
  const [apiKeyError, setApiKeyError] = useState<unknown | null>(null);
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const [workspaceSwitchFailure, setWorkspaceSwitchFailure] =
    useState<WorkspaceSwitchFailure | null>(null);
  const switchFailureSeq = useRef(0);
  const generation = useRef(0);
  // Fence for every in-flight connect/authenticate continuation (review finding, S4.1): each
  // attempt takes the next number, and only a continuation whose number is still current may
  // publish a session. A logout, a "Forget key", or a newer attempt bumps the counter, so the
  // loser of a race closes its own socket instead of leaking it or resurrecting a signed-out
  // shell. `preSessionRef` mirrors `preSession` for callbacks that fire after an await.
  const attempt = useRef(0);
  const preSessionRef = useRef<PreSessionState>({ kind: 'boot' });
  preSessionRef.current = preSession;
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

  /** The published session numbered `gen`, or `undefined` once another one (or none) replaced it
   *  — the fence every R-16 transition below checks before acting on a late event. */
  const currentSession = useCallback((gen: number): Session | undefined => {
    const current = sessionRef.current;
    return current && current.generation === gen && generation.current === gen
      ? current
      : undefined;
  }, []);

  /** R-16: the kernel says the published session's credential is gone — WS `-32001` or HTTP
   *  `unauthorized`. Back to login, with no reconnect loop; an API key that no longer
   *  authenticates is forgotten, so a reload does not try it again. */
  const sessionInvalid = useCallback(
    (gen: number): void => {
      const current = currentSession(gen);
      if (!current) return;
      sessionRef.current = null;
      attempt.current += 1;
      current.ws.close();
      setSession(null);
      if (current.authMode === 'apiKey') clearApiKey();
      else setWorkspaceCookie(null);
      // Legacy 658: sign-in says why it is back, and the drafts this tab keeps (`lib/drafts.ts`)
      // stay for the same caller to find once signed in again — this is not a sign-out.
      setPreSession({
        kind: 'login',
        reason: current.authMode === 'apiKey' ? 'keyInvalid' : 'sessionExpired',
      });
    },
    [currentSession],
  );

  const connectApiKey = useCallback(
    async (apiKey: string): Promise<void> => {
      setApiKeyConnecting(true);
      setApiKeyError(null);
      const myAttempt = ++attempt.current;
      const ws = new WsClient({ url: wsUrl() });
      try {
        await ws.connect();
        await ws.authenticate({ token: apiKey });
        if (attempt.current !== myAttempt) {
          ws.close();
          return;
        }
        saveApiKey(apiKey);
        generation.current += 1;
        const gen = generation.current;
        setSession({
          ws,
          http: new HttpClient({
            auth: { kind: 'apiKey', apiKey },
            onUnauthorized: () => sessionInvalid(gen),
            roleGate: true,
          }),
          generation: gen,
          authMode: 'apiKey',
          apiKey,
        });
      } catch (err) {
        ws.close();
        if (attempt.current !== myAttempt) return;
        clearApiKey();
        setApiKeyError(err);
      } finally {
        setApiKeyConnecting(false);
      }
    },
    [sessionInvalid],
  );

  /** Opens a workspace-scoped WS + HTTP session for an already-authenticated cookie user. Sets
   *  the `nexttime_workspace` selector cookie (Explorer, `lib/auth-api.ts`) *before* `setSession`
   *  so any capability call a just-rendered page fires (or a same-tab Explorer navigation) always
   *  sees it. `replacing` is the previous session's socket on a workspace switch: it stays open
   *  (pages still hold it) until the new one is authenticated, then is closed — on success or
   *  failure — by whichever continuation is still current. R-64: with `keepReplacedOnFailure` (a
   *  user's own workspace switch) a failure closes only the new socket and leaves the session that
   *  owns `replacing` published; the caller reports the error. */
  const openCookieSession = useCallback(
    async (
      user: WireUser,
      memberships: readonly WireMembership[],
      workspaceId: string,
      replacing?: WsClient,
      keepReplacedOnFailure = false,
    ): Promise<OpenCookieSessionOutcome> => {
      const myAttempt = ++attempt.current;
      const ws = new WsClient({ url: wsUrl() });
      try {
        await ws.connect();
        await ws.authenticate({ workspaceId });
        if (attempt.current !== myAttempt) {
          ws.close();
          return { kind: 'superseded' };
        }
        replacing?.close();
        setWorkspaceCookie(workspaceId);
        saveSelectedWorkspaceId(workspaceId);
        generation.current += 1;
        const gen = generation.current;
        setSession({
          ws,
          http: new HttpClient({
            auth: { kind: 'cookie', workspaceId },
            onUnauthorized: () => sessionInvalid(gen),
            roleGate: true,
          }),
          generation: gen,
          authMode: 'cookie',
          user,
          memberships,
          selectedWorkspaceId: workspaceId,
        });
        return { kind: 'opened' };
      } catch (err) {
        ws.close();
        if (attempt.current !== myAttempt) return { kind: 'superseded' };
        if (keepReplacedOnFailure && replacing && sessionRef.current?.ws === replacing) {
          // R-64: the session being switched away from is still valid — keep it, and say why
          // the switch did not happen, instead of signing a working session out.
          return { kind: 'kept', error: err };
        }
        replacing?.close();
        // The named membership disappeared, or some other race lost the cookie session between
        // GET /api/auth/me and this WS authenticate — fall back to an always-renderable state
        // rather than a blank screen.
        console.warn('openCookieSession: authenticate failed', err);
        setSession(null);
        if (memberships.length === 0) {
          setPreSession({ kind: 'noWorkspace', user, memberships });
        } else if (isSessionRefusal(err)) {
          setPreSession({ kind: 'login' });
        } else {
          // Legacy 1249: HTTP answers and the WebSocket does not yet (the platform has just come
          // back). The login is fine, so it is asked again rather than taken for signed out.
          setPreSession({ kind: 'unreachable', error: err, retrying: false });
        }
        return { kind: 'fellBack' };
      }
    },
    [sessionInvalid],
  );

  /** Opens a session for a cookie-authenticated platform admin with zero workspace memberships —
   *  the normal state before anyone else exists / has been added anywhere (design doc §4 "平台管
   *  理员在业务工作区没有任何数据权限"). There is no workspace to open a WS session against — the
   *  kernel's `authenticate {workspaceId}` always requires one and throws `WorkspaceRequiredError`
   *  otherwise (`resolve-caller.ts`) — so unlike `openCookieSession` this never calls `connect()`/
   *  `authenticate()` at all: the `WsClient` stays `closed` (the Sidebar honestly shows
   *  "Disconnected"), and every page this session can reach (`platform_overview`,
   *  `platform_audit_query`, ...) calls over `http` only, never `session.ws.call()`. `http` uses
   *  `workspaceId: null` — `scope:'platform'` capabilities ignore the workspace header entirely
   *  (`resolvePlatformCaller`), so this degrades cleanly. `replacing` mirrors `openCookieSession`'s
   *  own — the previous socket, closed once this session publishes. */
  const openPlatformOnlySession = useCallback(
    (user: WireUser, memberships: readonly WireMembership[], replacing?: WsClient): void => {
      attempt.current += 1;
      replacing?.close();
      setWorkspaceCookie(null);
      generation.current += 1;
      const gen = generation.current;
      setSession({
        ws: new WsClient({ url: wsUrl() }),
        http: new HttpClient({
          auth: { kind: 'cookie', workspaceId: null },
          onUnauthorized: () => sessionInvalid(gen),
          roleGate: true,
        }),
        generation: gen,
        authMode: 'cookie',
        user,
        memberships,
        selectedWorkspaceId: undefined,
      });
    },
    [sessionInvalid],
  );

  const proceedAfterCookieAuth = useCallback(
    async (
      user: WireUser,
      memberships: readonly WireMembership[],
      replacing?: WsClient,
    ): Promise<void> => {
      // R-15: a fresh sign-in (login, claim) replaced the cookie a failed sign-out left behind.
      clearSignOutPending();
      // Legacy 658 (#501 P3-1 on #1023): this user's drafts stay, anyone else's left on this tab
      // by a session that expired go — an API-key session does the same in `AppShell`.
      keepDraftsOf(memberships.map((m) => m.principalId));
      // Legacy 1024: the same for the palette's recent workspaces, kept on this browser.
      keepRecentWorkspacesOf(user.id);
      // Landing on a pre-session state while a session is still published (C1: the claim form
      // runs inside a live API-key session, and the claimed user may have no membership yet, or
      // a temporary password) must tear that session down, or `App`'s render switch — which
      // prefers `session` — would keep showing the old shell over the new state.
      const landPreSession = (state: PreSessionState): void => {
        if (replacing) {
          attempt.current += 1;
          replacing.close();
          setSession(null);
        }
        setPreSession(state);
      };
      if (user.mustChangePassword) {
        landPreSession({ kind: 'changePassword', user, memberships });
        return;
      }
      // Administrators land on the platform plane, everyone else on chats (design doc §6.7:
      // "概览是管理员的落地页；普通用户落在对话页"). Only when the hash carries no deliberate
      // destination — a reload on `#/work/chats`, a bookmarked `#/govern/audit`, and the
      // `#/platform/overview` this very function is re-entered with after a bind (below) are all
      // left exactly where they are. `syncRoute` is called alongside `navigate` because the
      // `hashchange` event is asynchronous and `openPlatformOnlySession` right below is not: a
      // session published against the *old* route would otherwise be redirected by `Routed`'s own
      // stale-`#/login` effect before the hash change ever arrives.
      if (user.platformRole === 'admin' && isDefaultLanding(window.location.hash)) {
        navigate(hrefs.platformOverview());
        syncRoute();
      }
      if (memberships.length === 0) {
        if (user.platformRole === 'admin') {
          openPlatformOnlySession(user, memberships, replacing);
          return;
        }
        landPreSession({ kind: 'noWorkspace', user, memberships });
        return;
      }
      const stored = loadSelectedWorkspaceId();
      const firstMembership = memberships[0];
      if (!firstMembership) {
        landPreSession({ kind: 'noWorkspace', user, memberships });
        return;
      }
      const chosen =
        memberships.length === 1
          ? firstMembership.workspaceId
          : stored && memberships.some((m) => m.workspaceId === stored)
            ? stored
            : firstMembership.workspaceId;
      await openCookieSession(user, memberships, chosen, replacing);
    },
    [openCookieSession, openPlatformOnlySession, syncRoute],
  );

  const bootUnauthenticated = useCallback(async (): Promise<void> => {
    setPreSession({ kind: 'login' });
    const stored = loadApiKey();
    if (stored) void connectApiKey(stored);
  }, [connectApiKey]);

  /** R-15: this browser signed out but the kernel never confirmed it — retry the revoke, and never
   *  resume the cookie it may still hold, whether or not the retry gets through. Every read of
   *  `/api/auth/me` that may open a session asks this before it and again once it has answered.
   *  True: it was so, and the sign-in page is where it went. */
  const finishedPendingSignOut = useCallback(async (): Promise<boolean> => {
    if (!isSignOutPending()) return false;
    const myAttempt = attempt.current;
    try {
      await apiLogout();
      clearSignOutPending();
    } catch {
      // Still pending: the next load retries again.
    }
    // A sign-in or API-key connect started meanwhile owns what is shown now.
    if (attempt.current === myAttempt) await bootUnauthenticated();
    return true;
  }, [bootUnauthenticated]);

  /** R-16: the login is fine but its membership in this workspace is gone (WS `-32002`). Re-read
   *  `/api/auth/me` and choose a workspace again through `proceedAfterCookieAuth` — another
   *  membership, the no-workspace page, or the platform plane; login only if `/me` itself is now
   *  refused. An API-key session has no login to fall back on, so it goes to login. */
  const membershipGone = useCallback(
    async (gen: number): Promise<void> => {
      const current = currentSession(gen);
      if (!current) return;
      if (current.authMode !== 'cookie') {
        sessionInvalid(gen);
        return;
      }
      let me: MeResult;
      try {
        // Legacy 868: a network blip while re-reading is tried again before giving up.
        me = await getMeRetrying(() => getMe());
      } catch {
        sessionInvalid(gen);
        return;
      }
      if (!currentSession(gen)) return;
      if (isSignOutPending()) {
        sessionInvalid(gen);
        await finishedPendingSignOut();
        return;
      }
      await proceedAfterCookieAuth(me.user, me.memberships, current.ws);
    },
    [currentSession, sessionInvalid, proceedAfterCookieAuth, finishedPendingSignOut],
  );

  // R-16: the published session's socket reports the kernel ending it for good.
  useEffect(() => {
    if (!session) return;
    const gen = session.generation;
    return session.ws.onSessionEnded((reason) => {
      if (reason === 'membership_gone') void membershipGone(gen);
      else sessionInvalid(gen);
    });
  }, [session, sessionInvalid, membershipGone]);

  /** Legacy 868: reads `/api/auth/me` (tried again on a failure that is not a signed-out answer)
   *  and goes on from it. Only the kernel's 401 lands on sign-in; still not reached after the
   *  tries → `unreachable`, which offers {@link retryBoot}. */
  const bootFromMe = useCallback(async (): Promise<void> => {
    if (await finishedPendingSignOut()) return;
    const myAttempt = attempt.current;
    let me: MeResult;
    try {
      me = await getMeRetrying(() => getMe(), {
        // Legacy 868 (UX on #1504): the blank boot frame says it is connecting once a try failed.
        onRetry: () => {
          if (preSessionRef.current.kind === 'boot' && attempt.current === myAttempt) {
            setPreSession({ kind: 'boot', reconnecting: true });
          }
        },
      });
    } catch (err) {
      // A sign-in or API-key connect started meanwhile owns what is shown now.
      if (attempt.current !== myAttempt) return;
      if (isSignedOutError(err)) await bootUnauthenticated();
      else setPreSession({ kind: 'unreachable', error: err, retrying: false });
      return;
    }
    if (attempt.current !== myAttempt) return;
    if (await finishedPendingSignOut()) return;
    try {
      await proceedAfterCookieAuth(me.user, me.memberships);
    } catch {
      await bootUnauthenticated();
    }
  }, [proceedAfterCookieAuth, bootUnauthenticated, finishedPendingSignOut]);

  // `bootAttempted` guards React 18 StrictMode's dev-only double effect invocation from firing
  // GET /api/auth/me (and, transitively, opening a second WS) twice — same pattern S1.8's own
  // API-key auto-connect always used.
  const bootAttempted = useRef(false);
  useEffect(() => {
    if (bootAttempted.current) return;
    bootAttempted.current = true;
    void bootFromMe();
  }, [bootFromMe]);

  /** Legacy 868: the unreachable page's 「立即重试」 — the same read and tries as boot. */
  const retryBoot = useCallback(async (): Promise<void> => {
    if (preSessionRef.current.kind !== 'unreachable' || preSessionRef.current.retrying) return;
    setPreSession({ ...preSessionRef.current, retrying: true });
    await bootFromMe();
  }, [bootFromMe]);

  /** Legacy 1249: while the unreachable page is open, `/api/auth/me` is asked once every
   *  {@link UNREACHABLE_RETRY_MS}. Nothing on the page changes until a session opens, so the reader is
   *  not interrupted every ten seconds; a 「立即重试」 or 「去登录」 pressed meanwhile wins. */
  // The WebSocket may take longer than the interval to open: one try at a time, or each would
  // replace the one before it.
  const opening = useRef(false);
  const recheckBoot = useCallback(async (): Promise<void> => {
    if (opening.current) return;
    const myAttempt = attempt.current;
    const waiting = () =>
      attempt.current === myAttempt &&
      preSessionRef.current.kind === 'unreachable' &&
      !preSessionRef.current.retrying;
    if (await finishedPendingSignOut()) return;
    let me: MeResult;
    try {
      me = await getMe();
    } catch (err) {
      if (waiting() && isSignedOutError(err)) await bootUnauthenticated();
      return;
    }
    if (!waiting() || preSessionRef.current.kind !== 'unreachable') return;
    if (await finishedPendingSignOut()) return;
    opening.current = true;
    try {
      await proceedAfterCookieAuth(me.user, me.memberships);
    } catch {
      await bootUnauthenticated();
    } finally {
      opening.current = false;
    }
  }, [proceedAfterCookieAuth, bootUnauthenticated, finishedPendingSignOut]);

  const waitingForPlatform =
    session === null && preSession.kind === 'unreachable' && !preSession.retrying;
  useEffect(() => {
    if (!waitingForPlatform) return;
    const timer = setInterval(() => void recheckBoot(), UNREACHABLE_RETRY_MS);
    return () => clearInterval(timer);
  }, [waitingForPlatform, recheckBoot]);

  /** Legacy 868: the unreachable page's 「去登录」 — sign in anyway (or with the stored API key). */
  const leaveUnreachable = useCallback(async (): Promise<void> => {
    if (preSessionRef.current.kind !== 'unreachable') return;
    attempt.current += 1;
    await bootUnauthenticated();
  }, [bootUnauthenticated]);

  const forgetKey = useCallback((): void => {
    attempt.current += 1;
    session?.ws.close();
    setSession(null);
    clearApiKey();
    clearDrafts();
    clearRecentWorkspaces();
    setApiKeyError(null);
    window.location.hash = '';
  }, [session]);

  const cookieLogout = useCallback(async (): Promise<void> => {
    attempt.current += 1;
    session?.ws.close();
    setSession(null);
    setWorkspaceCookie(null);
    clearDrafts();
    clearRecentWorkspaces();
    setPreSession({ kind: 'login' });
    // R-15: signed out here at once, whatever the request below does. The session cookie is
    // HttpOnly — only the kernel's logout response can clear it — so until that response arrives
    // the browser is marked: if it never does, the next load retries the revoke instead of
    // resuming the cookie (boot, above).
    markSignOutPending();
    try {
      await apiLogout();
      clearSignOutPending();
    } catch {
      // Left pending on purpose — see above.
    }
  }, [session]);

  const refreshMemberships = useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    if (!current || current.authMode !== 'cookie') return;
    const gen = current.generation;
    let me: MeResult;
    try {
      me = await getMe();
    } catch {
      // The snapshot stays; a session the kernel ended is R-16's to handle, not this read's.
      return;
    }
    if (!currentSession(gen)) return;
    setSession((s) =>
      s && s.generation === gen ? { ...s, user: me.user, memberships: me.memberships } : s,
    );
  }, [currentSession]);

  /** `destination` is where to land *after* the new workspace is authenticated — the shell passes
   *  the page the reader is on when their role there opens it, else 今天 (the default, batch 1b);
   *  P-A2's "打开工作区配置" passes `#/govern/members`.
   *  It has to be navigated here rather than by the caller: the caller's `navigate` would run
   *  while the old session is still published and this function would then overwrite it. */
  const switchWorkspace = useCallback(
    async (workspaceId: string, destination: string = hrefs.today()): Promise<void> => {
      if (!session || session.authMode !== 'cookie' || !session.user || !session.memberships)
        return;
      if (workspaceId === session.selectedWorkspaceId || switchingWorkspace) return;
      setSwitchingWorkspace(true);
      setWorkspaceSwitchFailure(null);
      try {
        // The old socket is handed over, not closed here: pages keep a working `ws` until the
        // new workspace is authenticated (or the switch fails), and a switch that loses to a
        // later attempt never publishes.
        const outcome = await openCookieSession(
          session.user,
          session.memberships,
          workspaceId,
          session.ws,
          true,
        );
        if (outcome.kind === 'opened') {
          navigate(destination);
        } else if (outcome.kind === 'kept') {
          // R-64: still in the current workspace — say so, and re-read the membership list (the
          // usual cause is a membership removed or a workspace disabled since sign-in).
          switchFailureSeq.current += 1;
          setWorkspaceSwitchFailure({
            seq: switchFailureSeq.current,
            generation: session.generation,
            workspaceId,
            workspaceName: session.memberships.find((m) => m.workspaceId === workspaceId)
              ?.workspaceName,
            destination,
            error: outcome.error,
          });
          void refreshMemberships();
        }
      } finally {
        setSwitchingWorkspace(false);
      }
    },
    [session, switchingWorkspace, openCookieSession, refreshMemberships],
  );

  const userChanged = useCallback((user: WireUser): void => {
    setSession((s) => (s && s.authMode === 'cookie' ? { ...s, user } : s));
    setPreSession((p) =>
      p.kind === 'noWorkspace' || p.kind === 'changePassword' ? { ...p, user } : p,
    );
  }, []);

  /** `BindApiKeyForm` (platform overview, or 我的账户 in cookie mode — C1) just folded an existing
   *  API key's membership into this account (`POST /api/auth/bind-api-key` answers with the
   *  caller's refreshed `{user, memberships}`). Route it through the same `proceedAfterCookieAuth`
   *  the change-password path uses, handing over the current socket: a platform-only admin (no
   *  memberships, no WS at all) is thereby upgraded to a real workspace session and can open the
   *  workspace it just bound without reloading the page. */
  const keyBound = useCallback(
    (result: MeResult): void => {
      void proceedAfterCookieAuth(result.user, result.memberships, session?.ws);
    },
    [proceedAfterCookieAuth, session],
  );

  /** `ClaimPasswordCard` (`AccountPage`, API-key mode) just set a login + password on this key's
   *  own identity and the kernel installed the console session cookie (`POST /api/auth/claim`,
   *  C1). Swap the API-key session for that cookie session through the same
   *  `proceedAfterCookieAuth` every other cookie entry uses, handing over the current socket. The
   *  stored key is cleared first: the holder now signs in by password, and leaving it in
   *  `sessionStorage` would let a later cookie logout + reload silently re-sign them in over the
   *  key channel (`bootUnauthenticated`'s auto-connect). */
  const claimed = useCallback(
    (result: SessionResult): void => {
      clearApiKey();
      void proceedAfterCookieAuth(result.user, result.memberships, session?.ws);
    },
    [proceedAfterCookieAuth, session],
  );

  const passwordChanged = useCallback(
    (user: WireUser): void => {
      // Read the *current* state, not the render this callback was created in: a "Sign out"
      // clicked while the change-password request was in flight has already moved us to `login`,
      // and the late success must not reopen a session on a cookie that is being revoked.
      const current = preSessionRef.current;
      if (current.kind !== 'changePassword') return;
      void proceedAfterCookieAuth(user, current.memberships);
    },
    [proceedAfterCookieAuth],
  );

  return {
    session,
    preSession,
    apiKeyConnecting,
    apiKeyError,
    switchingWorkspace,
    workspaceSwitchFailure,
    connectApiKey,
    proceedAfterCookieAuth,
    forgetKey,
    cookieLogout,
    switchWorkspace,
    refreshMemberships,
    userChanged,
    keyBound,
    claimed,
    passwordChanged,
    retryBoot,
    leaveUnreachable,
  };
}
