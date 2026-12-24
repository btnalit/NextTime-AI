import type { EvaluationStartRefusal, Role, TurnNotStartedReason } from '@nexttime/shared';
import { AGENT_HOST_SPAWN_TIMEOUT_MS, AGENT_HOST_TURN_STARTUP_MS } from '@nexttime/shared';
import type {
  AgentHostToKernelFrame,
  AgentRuntimeEventWire,
  KernelToAgentHostFrame,
} from '@nexttime/shared';
import type { CryptoKey } from 'jose';
import type { PoolLike } from '../../adapters/db/pool.js';
import { withWorkspace } from '../../adapters/db/pool.js';
import type { EffectiveAgentProfile } from '../../governance/agent-profile/index.js';
import {
  entryTurnModel,
  readAgentPolicy,
  readAgentProfile,
  resolveEffectiveAgentProfile,
} from '../../governance/agent-profile/index.js';
import {
  HandleIssuanceError,
  type SenderSession,
  entryScope,
  issueHandle,
  listActiveGrantResourceScopes,
} from '../../governance/capability/index.js';
import { GATEKEEPER_RESOURCE_SCOPE_KEY } from '../../governance/policy/index.js';
import {
  ADMIN_AGENT_HANDLE_MAX_TTL_SECONDS,
  AdminAgentRefused,
  AdminAgentSessionEndedError,
  adminAgentRefusal,
  issueAdminAgentHandle,
  loadAdminAgentSystemPrompt,
  requireLiveAdminAgentSession,
} from '../admin-agent/index.js';
import {
  hasActiveSealHold,
  recordEvaluationWithheld,
  recordProbeHoldRefusal,
  sealWithholds,
} from '../eval-seal/index.js';
import { entryGatekeeperIds, readExecuteAccess } from '../gates/index.js';
import {
  composeSystemPrompt,
  readInstanceInstructions,
} from '../platform/instance-instructions.js';
import { resolveActiveRuntimeImage } from '../platform/runtime.js';
import {
  definitionModel,
  getPublishedEntryDefinition,
  listPublishedSkillIds,
  renderSkillMarkdownFile,
  resolvePublishedSkills,
} from '../worker/index.js';
import type {
  AgentRuntime,
  AgentRuntimeEvent,
  AgentRuntimeEventSink,
  StartTurnInput,
} from './agent-runtime.js';

/**
 * application/host-bridge/agent-host-runtime: `AgentHostRuntime`, the real `AgentRuntime`
 * implementation over agent-host's WebSocket (design doc §7.2, §7.10 "pi 是唯一计划的实现";
 * docs/development-tasks.md S1.5, second half). Wired by `packages/kernel/src/index.ts` when
 * `AGENT_RUNTIME=agent-host`; `FakeAgentRuntime` (fake-runtime.ts) remains the default and stays
 * fully functional.
 *
 * Transport split (mirrors why `FakeAgentRuntime` needs no transport at all): this class owns
 * every piece of *protocol* state — which turns are in flight, which are waiting on a
 * `turnAccepted`/`turnRejected` acknowledgement, the entry Handle cache — but never touches a
 * socket itself. `interfaces/ws/agent-host.ts` (interfaces layer) owns the one raw WebSocket
 * connection agent-host makes to `/internal/agent-host`, parses/validates every inbound frame
 * (zod, `@nexttime/shared`'s `AgentHostToKernelFrameSchema`) before calling `handleFrame` here,
 * and implements `AgentHostLink.send` as a thin `socket.send(JSON.stringify(frame))`. This keeps
 * the dependency direction the six-layer rule already requires (interfaces -> application, never
 * the reverse — .dependency-cruiser.cjs `kernel-application-may-not-depend-on-interfaces`): this
 * file exports the `AgentHostLink` port `interfaces/ws/agent-host.ts` implements, the same way
 * `agent-runtime.ts` exports `AgentRuntimeEventSink` for `application/chat` to implement.
 *
 * Entry session + Handle bootstrap (architecture point 2): `startTurn` ensures a `kind='entry'`
 * session for the calling principal (mirrors application/gateway/auth.ts's
 * `createOrReuseWebSession` one level down — see `ensureEntrySession`'s own doc comment for the
 * "no separate agent Principal" assumption) and issues/reuses an entry Capability Handle
 * (`governance/capability/handles.ts` `issueHandle` + `entryScope()`) via a per-principal
 * in-memory cache, reissuing once less than 10% of its ttl remains. The Handle travels to
 * agent-host only inside the `startTurn` command frame and is never logged by this class (every
 * structured log line below carries `turnId`/`principalId`/a reason string, never `handle`).
 *
 * Failure contract (matches `AgentRuntime.startTurn`'s own doc comment): `startTurn` never
 * throws. No agent-host connected or a Handle/session bootstrap failure are resolved synchronously
 * (before the command frame would even exist to send) and reported via one `turnEnded
 * {status:'failed'}` event before `startTurn` returns; a `link.send` failure is the same. A
 * `turnAccepted` timeout or an explicit `turnRejected`, by contrast, are *not* awaited by
 * `startTurn` itself (lane-4 P2 fix, docs/development-tasks.md — see `sendStartTurnFrame`'s own
 * doc comment for why) — `startTurn` resolves as soon as the command frame is sent, and the same
 * `turnEnded {status:'failed'}` event is emitted later, asynchronously, once the accept/reject/
 * timeout outcome is known. Either way, `application/host-bridge/turn-started-consumer.ts`'s
 * caller still has exactly one path to observe a Turn's outcome, per the port's own contract —
 * only the *timing* relative to `startTurn`'s own resolution has changed.
 *
 * agent-host restart vs. a mere reconnect (design doc §13 "agent-host 重启 | 入口容器不受影响；事件桥
 * 重连并从最后确认的事件续读；对话在 Postgres 无损"): agent-host is a single Node process with no
 * durable memory of its own turn bookkeeping — a WebSocket reconnect from the *same* live process
 * (e.g. a network blip) should not disturb turns this runtime still considers active, since
 * agent-host's own attached container streams and turn tracking survived; a reconnect after a
 * genuine process *restart* means agent-host has lost all of that and will never report on those
 * turns again. The two are told apart by `instanceId` on the `hello` frame (a `randomUUID()`
 * agent-host generates once per process, not per connection, per agent-host-protocol.ts's own doc
 * comment) — see `handleHello`.
 */

const DEFAULT_ENTRY_HANDLE_TTL_SECONDS = 24 * 60 * 60;
/** R-55: agent-host's own spawn budget plus pi's startup (`@nexttime/shared`'s constants) — it used
 *  to equal the spawn budget alone, so a slow spawn that succeeded had its Turn marked `failed` and
 *  then answered anyway. */
export const DEFAULT_TURN_ACCEPTED_TIMEOUT_MS =
  AGENT_HOST_SPAWN_TIMEOUT_MS + AGENT_HOST_TURN_STARTUP_MS;
/** R-55: how many not-yet-started turnIds a `stopTurn` is remembered for (see `stopTurn`). Only
 *  the window between a Turn's `send_chat_message` and its `TurnStarted` delivery matters. */
const STOPPED_BEFORE_START_LIMIT = 256;
/** Reissue a cached entry Handle once less than this fraction of its total ttl remains
 *  (architecture point 2: "reissue when < 10% left"). */
const HANDLE_REISSUE_THRESHOLD = 0.1;

/** The port `interfaces/ws/agent-host.ts` implements for the one currently-connected agent-host
 *  WebSocket — see this module's own doc comment for why the split exists. */
export interface AgentHostLink {
  send(frame: KernelToAgentHostFrame): void;
  /** Asks the transport to confirm this link is still alive and to close it if it is not. Called
   *  on the registered link when `connect` refuses a second one, so a half-open socket left by a
   *  crashed agent-host blocks its replacement only until the probe times out. Optional: test
   *  fakes and a transport with nothing to probe omit it. */
  probe?(): void;
}

export interface AgentHostRuntimeDeps {
  readonly pool: PoolLike;
  readonly sink: AgentRuntimeEventSink;
  /** The kernel's own Handle-signing private key (governance/capability/keys.ts
   *  `loadHandleKeyPair`) — this runtime only ever issues Handles, never verifies one, so it
   *  never needs the public half. */
  readonly privateKey: CryptoKey;
  /** Forwarded verbatim as every `startTurn` command's `kernelLlmUrl` — the kernel already knows
   *  the configured `KERNEL_LLM_URL`; agent-host does not form its own opinion about it. */
  readonly kernelLlmUrl: string;
  readonly entryHandleTtlSeconds?: number;
  /** S11 AA4c-2: an admin agent's Handle ttl — at most, and by default,
   *  `ADMIN_AGENT_HANDLE_MAX_TTL_SECONDS` (an hour). */
  readonly adminAgentHandleTtlSeconds?: number;
  /** S11 AA4c-2: the admin agent's system prompt — `ontology/admin-agent.yaml` by default
   *  (`loadAdminAgentSystemPrompt`); tests supply their own. A rejection fails the Turn. */
  readonly adminAgentSystemPrompt?: () => Promise<string>;
  readonly turnAcceptedTimeoutMs?: number;
  readonly now?: () => number;
  /** Structured logger for warnings/failures only — never receives a Handle token or prompt text.
   *  Defaults to `console.error`. */
  readonly log?: (line: string) => void;
}

interface ActiveTurn {
  readonly workspaceId: string;
  readonly chatId: string;
  readonly principalId: string;
  /** S11 AA4c-2: an admin agent's Turn — agent-host keeps its container apart from the person's
   *  entry container, so every frame about it names the kind. */
  readonly agentKind?: 'admin_agent';
  /** R-55: `stopTurn` was called for this Turn. Before its `startTurn` frame went out, `startTurn`
   *  then ends it `interrupted` instead of sending it; after, a rejected or timed-out accept ends
   *  it `interrupted` rather than `failed`. */
  stopRequested: boolean;
  /** R-55: the `startTurn` frame has been sent — only then does agent-host have anything to stop. */
  sent: boolean;
}

interface CachedHandle {
  readonly token: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  /** W5.5 (STATUS leftover 18): the principal's `role` the cached Handle's ceiling was narrowed
   *  by (`entryScope({ role })`). Re-read on every `ensureEntryHandle` call and compared, so a
   *  `set_principal_role` change reissues on the very next Turn. */
  readonly role: Role | undefined;
  /** The cached Handle's own `jti`, so `ensureEntryHandle` can ask the database whether it has
   *  been revoked since it was cached (W5.5 review): a value comparison alone (role, gates,
   *  profile) misses any revocation that leaves the compared values unchanged — e.g. a role
   *  changed and changed back between two Turns, which revoked this token DB-side both times. */
  readonly jti: string;
  /** The `resources.gatekeeper` ids baked into this cached Handle at issuance (S2.13) — compared
   *  against a fresh `listActiveGrantResourceScopes` read on every `ensureEntryHandle` call
   *  (authority-tightening fix, review job 652a4abc item 4: "Grant changes become visible") so a
   *  Grant made/revoked since this Handle was minted is picked up on this principal's very next
   *  Turn, not only once the cached Handle is close enough to its ttl to reissue anyway. Order-
   *  independent — compared via `sameGatekeeperScope` below, not array equality. Since S3.13 this
   *  is already the *narrowed* set (Grants ∩ AgentProfile.effective.enabledGatekeepers, see
   *  `ensureEntryHandle`), so a Profile-driven narrowing of the gate set is caught by this same
   *  comparison without any extra logic. */
  readonly gatekeeperIds: readonly string[];
  /** S3.13: `agent_profiles.updated_at`/`agent_policies.updated_at`, joined into one comparable
   *  string (`ResolvedAgentProfile.versionKey` below) — catches a Profile/Policy change that does *not*
   *  alter `gatekeeperIds` (a model/Skill-set/promptAddendum/autoApproveLow edit) so this
   *  in-memory cache never keeps serving a token minted under stale settings merely because the
   *  DB-side `revokeEntrySessionHandles` call (`application/gateway/agent-profile-handlers.ts`)
   *  already invalidated the underlying `capability_handles` row — the *cache* itself would
   *  otherwise never notice and hand back the now-revoked token on the caller's very next Turn. */
  readonly profileVersionKey: string;
}

/** S11 AA4c-2: an admin agent's cached Handle — per person and trial workspace, under the
 *  session its Turns run under. Reused while that session is the Turn's, the Handle is not
 *  revoked (`stop_admin_agent`, a demotion), the person's role and gate Grants and the trial
 *  workspace's allowed models are unchanged and more than 10% of its (at most one hour) life is
 *  left. */
interface CachedAdminHandle {
  readonly token: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly role: Role | undefined;
  readonly jti: string;
  readonly sessionId: string;
  /** S11 AA5a-1: the `resources.gatekeeper` ids baked in at issuance — the person's active gate
   *  Grants in this trial workspace, compared on every Turn as `CachedHandle.gatekeeperIds` is, so
   *  a Grant made or revoked since is picked up on the next Turn. */
  readonly gatekeeperIds: readonly string[];
  /** M1: the models the Handle may call (`IssuedHandle.models`, `[]` when its workspace allowed
   *  every model), compared on every Turn with the trial workspace's allowed list: a changed list
   *  reissues the Handle, so the model this Turn resolves (`agentProfile.effective.model`) is never
   *  refused by llm-proxy on a Handle minted under the old list. The entry agent's cache catches the
   *  same change through `CachedHandle.profileVersionKey`. */
  readonly models: readonly string[];
}

/** What a Turn is started with — the `startTurn` frame's fields beyond the Turn's own ids, from
 *  the entry agent's preparation (`prepareEntryTurn`) or an admin agent's (`prepareAdminTurn`). */
interface TurnLaunch {
  readonly handle: string;
  readonly systemPrompt: string | undefined;
  readonly model: string | undefined;
  /** Not `readonly string[]` — assigned straight into the outbound frame's zod-inferred array. */
  readonly egressDeny: string[] | undefined;
  readonly skillsInline: SkillInlineMount[];
  readonly image: string | undefined;
}

/** Order-independent set equality for two `resources.gatekeeper` id lists — used by
 *  `ensureEntryHandle` to decide whether a Grant change since the cached Handle's issuance
 *  requires reissuing it early (item 4 fix, see `CachedHandle.gatekeeperIds`'s own doc comment). */
function sameGatekeeperScope(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((id) => setA.has(id));
}

/** M1: whether two model lists allow the same models (order and repeats aside). */
function sameModelSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  return setA.size === setB.size && [...setB].every((model) => setA.has(model));
}

/** Legacy 1180: what a Turn's message was sent with, and whether it was taken back since. */
interface SentIn {
  readonly session: SenderSession;
  readonly revoked: boolean;
}

function assertSentInLive(sentIn: SentIn | undefined): void {
  if (!sentIn?.revoked) return;
  throw new HandleIssuanceError(
    'the access this message was sent with was revoked since',
    'credential_revoked',
  );
}

/** S3.13: resolved AgentProfile/AgentPolicy for one principal, alongside a version key derived
 *  from both rows' own `updated_at` (see `CachedHandle.profileVersionKey`'s own doc comment for
 *  why a timestamp comparison — not a content hash — is the right freshness signal here: any
 *  committed `set_agent_profile`/`set_agent_policy` write always bumps its own row's `updated_at`,
 *  so a distinct key reliably means "something changed since this was last read"). */
interface ResolvedAgentProfile {
  readonly effective: EffectiveAgentProfile;
  readonly versionKey: string;
}

/** One Skill mounted by content — the same shape `KernelStartTurnCommandSchema`'s own
 *  `skillsInline` field expects (`agent-host-protocol.ts`). Not `readonly`/a `readonly[]` — matches
 *  that schema's zod-inferred mutable array exactly (`egressDeny` above already follows the same
 *  convention on this same outbound frame), since values of this shape are assigned straight into
 *  it. */
interface SkillInlineMount {
  name: string;
  files: Record<string, string>;
}

/**
 * S3.13: appends `addendum` (the caller's own `effective.promptAddendum`) to `systemPrompt` as a
 * clearly delimited final section — strictly append-only, so a user-configured addendum can never
 * precede or otherwise override the platform's own prompt content above it (S3.13's own runtime-
 * projection instruction: "append-only, bounded"). A missing/empty addendum returns `systemPrompt`
 * unchanged (including `undefined`, when no entry WorkerDefinition has published one either — the
 * addendum alone is never enough to invent a system prompt where none otherwise exists, matching
 * `entrypoint.sh`'s own write-if-missing fallback still applying in that case).
 */

/** S2.6: what `resolveEntryDefinition` extracts from the published entry WorkerDefinition's
 *  `definition` jsonb — either field may be `undefined` (no entry definition published yet, or
 *  the published one has no `model` set — `packages/shared/src/worker-definition.ts`'s `model` is
 *  optional). `egressDeny` (feat/egress-definition-lists) is `undefined` under the same
 *  circumstances, or when the published definition declares no list. */
interface ResolvedEntryDefinition {
  readonly systemPrompt: string | undefined;
  readonly model: string | undefined;
  /** Not `readonly string[]` — matches `KernelStartTurnCommandSchema`'s zod-inferred `string[]`
   *  exactly (`agent-host-protocol.ts`), since this is assigned straight into the outbound frame
   *  below. */
  readonly egressDeny: string[] | undefined;
}

type AcceptOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly alreadyEnded?: false;
      /** R-55: no answer within `turnAcceptedTimeoutMs` — agent-host may still be starting it. */
      readonly timedOut?: true;
      /** Legacy 1180: refused only because the resident is still on this other Turn. */
      readonly busyTurnId?: string;
    }
  /** The Turn ended (a `turnEnded` runtime event arrived) before agent-host ever accepted it —
   *  e.g. the entry container exited during startup and agent-host reported `interrupted`. The
   *  sink already has that `turnEnded`; the accept wait must not add a second, later
   *  `{status:'failed'}` on top (W8, STATUS leftover 29: "turn not accepted" 30 s after the
   *  Turn was already `interrupted`). */
  | { readonly ok: false; readonly reason: string; readonly alreadyEnded: true };

interface PendingAccept {
  resolve(outcome: AcceptOutcome): void;
}

export class AgentHostRuntime implements AgentRuntime {
  private readonly pool: PoolLike;
  private readonly sink: AgentRuntimeEventSink;
  private readonly privateKey: CryptoKey;
  private readonly kernelLlmUrl: string;
  private readonly entryHandleTtlSeconds: number;
  private readonly adminAgentHandleTtlSeconds: number;
  private readonly adminAgentSystemPrompt: () => Promise<string>;
  private readonly turnAcceptedTimeoutMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private link: AgentHostLink | undefined;
  private lastHelloInstanceId: string | undefined;
  /** R-56: the highest agent-host frame `seq` handled for `lastHelloInstanceId` — a frame agent-host
   *  sends again after a reconnect (it was not yet acknowledged) is handled once. */
  private lastSeq = 0;
  private readonly activeTurns = new Map<string, ActiveTurn>();
  /** R-55: turnIds `stopTurn` was asked to stop before `startTurn` ever saw them — see `stopTurn`.
   *  Insertion-ordered, capped at `STOPPED_BEFORE_START_LIMIT`. */
  private readonly stoppedBeforeStart = new Set<string>();
  private readonly pendingAccepts = new Map<string, PendingAccept>();
  private readonly handleCache = new Map<string, CachedHandle>();
  /** S11 AA4c-2: admin agents' Handles, by `workspaceId:principalId` (a trial workspace's person). */
  private readonly adminHandleCache = new Map<string, CachedAdminHandle>();
  /** Turn-end ordering: the tail of each Turn's sink chain — see `sinkInOrder`. An entry exists
   *  only while that Turn has sink work queued or running. */
  private readonly turnSinkChains = new Map<string, Promise<void>>();
  private readonly readyListeners = new Set<() => void>();

  constructor(deps: AgentHostRuntimeDeps) {
    this.pool = deps.pool;
    this.sink = deps.sink;
    this.privateKey = deps.privateKey;
    this.kernelLlmUrl = deps.kernelLlmUrl;
    this.entryHandleTtlSeconds = deps.entryHandleTtlSeconds ?? DEFAULT_ENTRY_HANDLE_TTL_SECONDS;
    this.adminAgentHandleTtlSeconds = Math.min(
      deps.adminAgentHandleTtlSeconds ?? ADMIN_AGENT_HANDLE_MAX_TTL_SECONDS,
      ADMIN_AGENT_HANDLE_MAX_TTL_SECONDS,
    );
    this.adminAgentSystemPrompt =
      deps.adminAgentSystemPrompt ?? (() => loadAdminAgentSystemPrompt());
    this.turnAcceptedTimeoutMs = deps.turnAcceptedTimeoutMs ?? DEFAULT_TURN_ACCEPTED_TIMEOUT_MS;
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? ((line) => console.error(line));
  }

  // -------------------------------------------------------------------------------------------
  // interfaces/ws/agent-host.ts calls these — see this module's doc comment for the split.
  // -------------------------------------------------------------------------------------------

  /** Registers `link` as the agent-host link and returns `true` — unless another link is still
   *  registered, in which case `link` is refused (`false`) and the registered one is probed
   *  (R-03: a second connection used to *replace* the first, so whoever opened it received every
   *  user's next `startTurn`, prompt and entry Handle included). The legitimate reconnect after an
   *  agent-host restart still lands: the old socket's `close` has already run `disconnect`, or —
   *  for a half-open socket — the probe closes it and agent-host's own reconnect loop retries. A
   *  later `startTurn`/`stopTurn` sends through whichever link is registered at call time. */
  connect(link: AgentHostLink): boolean {
    const current = this.link;
    if (current !== undefined && current !== link) {
      this.log(
        JSON.stringify({
          level: 'warn',
          msg: 'agent-host-runtime: refused a second agent-host link while one is registered — probing the registered link',
        }),
      );
      current.probe?.();
      return false;
    }
    this.link = link;
    return true;
  }

  /** Unregisters `link` — a no-op unless `link` is the registered one (a refused second
   *  connection's own `close` event must not clear the link it was refused in favour of). */
  disconnect(link: AgentHostLink): void {
    if (this.link === link) this.link = undefined;
  }

  /** Handles one already-validated inbound frame. R-56: a numbered frame is acknowledged (`ack`,
   *  cumulative) as soon as it arrives, and one at or below the highest `seq` already handled —
   *  agent-host sending again what it had not seen acknowledged — is acknowledged and skipped. */
  handleFrame(frame: AgentHostToKernelFrame): void {
    if (frame.type !== 'hello' && frame.seq !== undefined) {
      const duplicate = frame.seq <= this.lastSeq;
      if (!duplicate) this.lastSeq = frame.seq;
      this.sendAck(this.lastSeq);
      if (duplicate) return;
    }
    switch (frame.type) {
      case 'hello':
        this.handleHello(frame.instanceId);
        return;
      case 'turnAccepted':
        this.resolvePendingAccept(frame.turnId, { ok: true });
        return;
      case 'turnRejected':
        // Legacy 1180: busy with this very Turn — it got the message before, and has it.
        if (frame.busyTurnId === frame.turnId) {
          this.resolvePendingAccept(frame.turnId, { ok: true });
          return;
        }
        this.resolvePendingAccept(frame.turnId, {
          ok: false,
          reason: frame.reason,
          ...(frame.busyTurnId === undefined ? {} : { busyTurnId: frame.busyTurnId }),
        });
        return;
      case 'runtimeEvent':
        void this.handleRuntimeEvent(frame.event);
        return;
      case 'turnUnknown':
        this.handleTurnUnknown(frame.turnId);
        return;
    }
  }

  // -------------------------------------------------------------------------------------------
  // AgentRuntime port
  // -------------------------------------------------------------------------------------------

  async startTurn(input: StartTurnInput): Promise<void> {
    // R-55: `stop_agent` already ended this Turn (`stopTurn` found it untracked) while its
    // TurnStarted was on the way here — starting it now would run the agent after the Stop.
    if (this.stoppedBeforeStart.delete(input.turnId)) {
      this.log(
        JSON.stringify({
          level: 'info',
          msg: 'agent-host-runtime: Turn was stopped before it started — not starting it',
          turnId: input.turnId,
        }),
      );
      return;
    }

    if (!this.link) {
      this.log(
        JSON.stringify({
          level: 'error',
          msg: 'agent-host-runtime: startTurn with no agent-host connected',
          turnId: input.turnId,
        }),
      );
      await this.emitEnded(input, 'failed', 'agent_unavailable');
      return;
    }

    // R-55: tracked from here — not only once the frame is about to go out — so a `stopTurn`
    // arriving during the reads below finds it and the frame is never sent.
    const turn: ActiveTurn = {
      workspaceId: input.workspaceId,
      chatId: input.chatId,
      principalId: input.principalId,
      ...(input.agentKind === 'admin_agent' ? { agentKind: input.agentKind } : {}),
      stopRequested: false,
      sent: false,
    };
    this.activeTurns.set(input.turnId, turn);

    // S11 AA4c-2: an admin agent's Turn runs in its own container with its own prompt and Handle
    // (`prepareAdminTurn`); everything after the preparation is the same for both agents.
    const launch =
      input.agentKind === 'admin_agent'
        ? await this.prepareAdminTurn(input, turn)
        : await this.prepareEntryTurn(input, turn);
    if (launch === undefined) return; // ended already — the preparation said why
    await this.launchTurn(input, turn, launch);
  }

  /** The entry agent's Turn: its Handle, its workspace's published entry WorkerDefinition, the
   *  person's AgentProfile and Skills, the platform's instructions and runtime image. `undefined`
   *  when the Turn could not be prepared — it has been ended, `failed` (or `interrupted` when
   *  stopped meanwhile).
   *
   *  Legacy 434: all or nothing. Each read below is fresh per Turn (publish is rare; the extra
   *  read is cheap and rules out a stale-cache class of bug), and a read that fails ends the Turn
   *  here instead of launching it with that part missing. "Could not read it" is not "there is
   *  none": the frame would carry no prompt, no egress list, the whole Grant-derived gate set
   *  instead of the profile's, no platform instructions, no Skills or no image, and
   *  worker-supervisor reads each absence as the workspace's choice — it removes the written
   *  prompt on a recreate, applies the (empty) egress list live on a reuse and recreates the
   *  container without the Skills. Every Task and Worker container (`application/task`) already
   *  fails its start on the same reads. The Handle is issued after them (legacy 751), so a Turn
   *  that ends here issues none. */
  private async prepareEntryTurn(
    input: StartTurnInput,
    turn: ActiveTurn,
  ): Promise<TurnLaunch | undefined> {
    const { workspaceId, principalId, turnId } = input;
    let step = 'the AgentProfile/AgentPolicy';
    try {
      // S3.13: the caller's own AgentProfile/AgentPolicy — computed once and threaded through
      // `ensureEntryHandle` (gate narrowing + cache freshness), the model/prompt-addendum merge and
      // the Skill-mount resolution below, so nothing re-reads `agent_profiles`/`agent_policies`.
      const agentProfile = await this.resolveAgentProfile(workspaceId, principalId);
      // S2.6: the entry container's system prompt/model/egress list, from the workspace's currently
      // published `kind='entry'` WorkerDefinition (`undefined` when none is published —
      // `entrypoint.sh`'s static prompt and pi's default model then apply).
      step = 'the published entry WorkerDefinition';
      const entryDefinition = await this.resolveEntryDefinition(workspaceId, principalId);
      // S3.13: the caller's own `effective.enabledSkills`, rendered into mountable content the same
      // way `application/task/definition-content.ts`'s `resolveSkillsInline` does for the Task path.
      step = 'the enabled Skills';
      const skillsInline = await this.resolveSkillsInline(
        workspaceId,
        principalId,
        agentProfile.effective,
      );
      // P-A2: the administrator's platform-wide addendum (docs/platform-admin-design.md §6.6).
      step = 'the platform instructions';
      const instanceInstructions = await this.resolveInstanceInstructions(workspaceId, principalId);
      // S7-E (P-C §6.5 决定 E1): the platform's active runtime image (`undefined` when unset —
      // worker-supervisor's own `WORKER_IMAGE` env default applies).
      step = 'the active runtime image';
      const image = await this.resolveActiveRuntimeImage(workspaceId, principalId);
      // Legacy 751: the Handle last, once every read has answered — a Turn that ends on a read
      // above issues none (nor caches one for the next Turn).
      step = 'the entry session/Handle';
      const handleToken = await this.ensureEntryHandle(input, agentProfile);

      // P-A2: definition prompt → platform `instanceInstructions` → user addendum, in that order
      // (`application/platform`'s `composeSystemPrompt`, the same function the Worker path uses).
      const systemPrompt = composeSystemPrompt({
        base: entryDefinition?.systemPrompt,
        instanceInstructions,
        promptAddendum: agentProfile.effective.promptAddendum,
      });

      // S3.13: the person's AgentProfile `model` wins when set; otherwise the published entry
      // WorkerDefinition's (see `sendStartTurnFrame`).
      const model = entryTurnModel(agentProfile.effective.model, entryDefinition?.model);

      return {
        handle: handleToken,
        systemPrompt,
        model,
        egressDeny: entryDefinition?.egressDeny,
        skillsInline,
        image,
      };
    } catch (err) {
      const accessRevoked = await this.accessTakenBack(input, err);
      this.activeTurns.delete(turnId);
      this.log(
        JSON.stringify({
          level: accessRevoked ? 'warn' : 'error',
          msg: accessRevoked
            ? 'agent-host-runtime: the access the message was sent with was revoked since — the entry turn was not started'
            : `agent-host-runtime: could not read ${step} — the entry turn was not started`,
          turnId,
          workspaceId,
          principalId,
          error: String(err),
        }),
      );
      await this.emitNotStarted(
        input,
        turn,
        accessRevoked ? 'access_revoked' : 'agent_start_failed',
      );
      return undefined;
    }
  }

  /**
   * S11 AA4c-2 (the AA4c plan's D8): an admin agent's Turn. Its prompt is `ontology/admin-agent.yaml`
   * and the platform's instructions — never the entry WorkerDefinition's, nor the person's entry
   * prompt addendum, nor their Skills; its model is the one the person's entry agent uses in this
   * trial workspace (their AgentProfile, else the published entry WorkerDefinition's). Its Handle
   * is an admin agent's (`ensureAdminAgentHandle`), issued after the reads (legacy 751): the
   * authority is checked as it is issued (I-A3 — a Turn queued before the switch went off or the
   * person was demoted does not start), and the Handle is issued under the session the Turn was
   * recorded under, which must still be live. No egress list
   * is sent: worker-supervisor gives an admin container none at all. `undefined` when the Turn
   * could not be prepared — it has been ended, `failed` (or `interrupted` when stopped meanwhile).
   */
  private async prepareAdminTurn(
    input: StartTurnInput,
    turn: ActiveTurn,
  ): Promise<TurnLaunch | undefined> {
    const { workspaceId, principalId } = input;
    try {
      const basePrompt = await this.adminAgentSystemPrompt();
      // Legacy 434: as for the entry agent (`prepareEntryTurn`), a read that fails ends the Turn.
      const agentProfile = await this.resolveAgentProfile(workspaceId, principalId);
      const entryDefinition = agentProfile.effective.model
        ? undefined
        : await this.resolveEntryDefinition(workspaceId, principalId);
      const instanceInstructions = await this.resolveInstanceInstructions(workspaceId, principalId);
      const image = await this.resolveActiveRuntimeImage(workspaceId, principalId);
      // Legacy 751: the Handle (and the authority check it makes) last, once every read has
      // answered — a Turn that ends on a read above issues none.
      const handleToken = await this.ensureAdminAgentHandle(input);
      return {
        handle: handleToken,
        systemPrompt: composeSystemPrompt({ base: basePrompt, instanceInstructions }),
        model: entryTurnModel(agentProfile.effective.model, entryDefinition?.model),
        egressDeny: undefined,
        skillsInline: [],
        image,
      };
    } catch (err) {
      const accessRevoked = await this.accessTakenBack(input, err);
      this.activeTurns.delete(input.turnId);
      this.log(
        JSON.stringify({
          level: accessRevoked || err instanceof AdminAgentRefused ? 'warn' : 'error',
          msg: 'agent-host-runtime: the admin agent turn could not be prepared — not started',
          turnId: input.turnId,
          principalId,
          ...(err instanceof AdminAgentRefused ? { reason: err.reason } : {}),
          error: String(err),
        }),
      );
      await this.emitNotStarted(
        input,
        turn,
        accessRevoked
          ? 'access_revoked'
          : err instanceof AdminAgentRefused || err instanceof AdminAgentSessionEndedError
            ? 'not_allowed'
            : 'agent_start_failed',
      );
      return undefined;
    }
  }

  /** What every Turn does once prepared: the evaluation seal, a last look for a stop, then the
   *  `startTurn` frame through whichever link is registered now. */
  private async launchTurn(
    input: StartTurnInput,
    turn: ActiveTurn,
    launch: TurnLaunch,
  ): Promise<void> {
    const { systemPrompt, skillsInline } = launch;

    // S10 E3-1c (review #493 of #813): what the agent would start with goes through the evaluation
    // seal, as a Worker's start does (`spawnWorkerRun`) — the person's message itself was checked
    // when it was sent (`sendChatMessage`). S11 AA4c-2: an admin agent's too, and a seal hold on
    // its person stops it like their entry agent.
    const withheld = await this.startWithheld(input, systemPrompt, skillsInline);
    if (withheld !== null) {
      this.activeTurns.delete(input.turnId);
      // Legacy 515: the chat is told why — unless a stop came first (the person ended it). A check
      // that could not run found nothing: the agent just could not be started.
      await this.emitNotStarted(
        input,
        turn,
        withheld === 'unchecked' ? 'agent_start_failed' : withheld,
      );
      return;
    }

    if (turn.stopRequested) {
      // R-55: stopped while the reads above ran — agent-host never hears of it.
      this.activeTurns.delete(input.turnId);
      await this.emitEnded(input, 'interrupted');
      return;
    }

    // R-56: whichever link is registered *now* — the one seen at the top may have been replaced by
    // an agent-host reconnect during the reads above.
    const link = this.link;
    if (!link) {
      this.activeTurns.delete(input.turnId);
      this.log(
        JSON.stringify({
          level: 'error',
          msg: 'agent-host-runtime: agent-host disconnected while the turn was being prepared',
          turnId: input.turnId,
        }),
      );
      await this.emitEnded(input, 'failed', 'agent_unavailable');
      return;
    }

    const sent = this.sendStartTurnFrame(link, input, launch);
    if (!sent.ok) {
      this.activeTurns.delete(input.turnId);
      this.log(
        JSON.stringify({
          level: 'error',
          msg: 'agent-host-runtime: failed to send startTurn to agent-host',
          turnId: input.turnId,
          reason: sent.reason,
        }),
      );
      await this.emitEnded(input, 'failed', 'agent_unavailable');
      return;
    }
    turn.sent = true;

    // Do not await `sent.wait` — see this class's own doc comment / agent-runtime.ts's
    // `startTurn` doc comment (lane-4 P2 fix): resolving here, right after the frame is sent,
    // is the whole point — this call runs inside the outbox dispatcher's single-row transaction
    // (application/host-bridge/turn-started-consumer.ts), and awaiting up to
    // `turnAcceptedTimeoutMs` here would stall every other outbox event behind this one Turn.
    // The accept/reject/timeout outcome is instead handled asynchronously: a negative outcome
    // still produces exactly one `turnEnded {status:'failed'}` event (`interrupted` when the Turn
    // was stopped meanwhile), just later.
    void sent.wait.then((outcome) => {
      if (outcome.ok) return;
      this.activeTurns.delete(input.turnId);
      if (outcome.alreadyEnded) return; // the sink already saw this Turn end — nothing to add
      // R-55: agent-host may still be starting it — tell it to stop, or it answers after the Turn
      // is already `failed` (any later frame for it is dropped, untracked, either way).
      if (outcome.timedOut) this.sendStopFrame(input.turnId, input.principalId, input.agentKind);
      if (outcome.busyTurnId !== undefined && !turn.stopRequested) {
        this.handBackBusyTurn(input, outcome.busyTurnId);
        return;
      }
      this.log(
        JSON.stringify({
          level: 'error',
          msg: 'agent-host-runtime: turn not accepted',
          turnId: input.turnId,
          reason: outcome.reason,
        }),
      );
      void this.emitNotStarted(input, turn, 'agent_start_failed');
    });
  }

  /** Legacy 1180: agent-host is still on `busyTurnId` and did not take `input`'s Turn, which goes
   *  back to the queue. One this runtime no longer tracks has ended for the kernel — a restart of
   *  the kernel, an accept timeout — and nothing it does is recorded any more
   *  (`handleRuntimeEvent`), so it is told to stop: the agent must not run on under a Turn that says
   *  it ended (R-55), and the person's next message is waiting for it. */
  private handBackBusyTurn(input: StartTurnInput, busyTurnId: string): void {
    const stop = !this.activeTurns.has(busyTurnId);
    this.log(
      JSON.stringify({
        level: 'warn',
        msg: 'agent-host-runtime: agent-host is still on another turn — this one goes back to the queue',
        turnId: input.turnId,
        busyTurnId,
        stoppingBusyTurn: stop,
      }),
    );
    if (stop) this.sendStopFrame(busyTurnId, input.principalId, input.agentKind);
    void this.sinkInOrder({
      type: 'agentBusy',
      workspaceId: input.workspaceId,
      chatId: input.chatId,
      turnId: input.turnId,
      principalId: input.principalId,
      startAttempt: input.startAttempt ?? 1,
    });
  }

  /** Idempotent (port contract): stopping an unknown, already-ended, or never-accepted `turnId`
   *  is a no-op — there is nothing running for agent-host to abort. Resolves with whether this
   *  runtime had any record of `turnId` at all (lane-4 P1 fix — see `AgentRuntime.stopTurn`'s own
   *  doc comment): `false` only when `turnId` is not tracked as active at all (unknown, or
   *  already ended from this runtime's own point of view) — a caller gets `true` even when
   *  agent-host is not currently connected (`!this.link`), because the Turn is still tracked and
   *  will eventually resolve one way or another (a future `runtimeEvent`, or `abandonAllActive
   *  Turns` on the next `hello` if agent-host restarted) — only a *fully unknown* `turnId` means
   *  this runtime will never independently report a `turnEnded` for it.
   *
   *  R-55: an untracked `turnId` is also remembered (bounded) — its `TurnStarted` may still be on the
   *  way, and the caller is about to end the Turn itself, so a later `startTurn` for it must start
   *  nothing. A tracked Turn whose `startTurn` frame has not gone out yet is only marked: `startTurn`
   *  ends it `interrupted` instead of sending it.
   *
   *  R-56: `true` is never a dead end. A stop that could not reach agent-host (no link, or a link
   *  that died under it) is sent again after the next `hello`, and agent-host answers a stop for a
   *  Turn it has no record of with `turnUnknown`, which ends the Turn `interrupted` here
   *  (`handleTurnUnknown`) — so a Turn whose `turnEnded` was lost no longer wedges its chat. */
  async stopTurn(turnId: string): Promise<boolean> {
    const turn = this.activeTurns.get(turnId);
    if (!turn) {
      this.rememberStoppedBeforeStart(turnId);
      return false;
    }
    turn.stopRequested = true;
    if (turn.sent) this.sendStopFrame(turnId, turn.principalId, turn.agentKind);
    return true;
  }

  // -------------------------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------------------------

  /** Best-effort `stopTurn` frame through whichever link is registered now — none connected, or a
   *  send that throws, is logged and otherwise ignored (the caller's own bookkeeping decides what
   *  happens to the Turn). */
  private sendStopFrame(turnId: string, principalId: string, agentKind?: 'admin_agent'): void {
    if (!this.link) return;
    try {
      this.link.send({
        type: 'stopTurn',
        turnId,
        principalId,
        ...(agentKind === undefined ? {} : { agentKind }),
      });
    } catch (err) {
      this.log(
        JSON.stringify({
          level: 'warn',
          msg: 'agent-host-runtime: failed to send stopTurn to agent-host',
          turnId,
          error: String(err),
        }),
      );
    }
  }

  private rememberStoppedBeforeStart(turnId: string): void {
    this.stoppedBeforeStart.add(turnId);
    if (this.stoppedBeforeStart.size > STOPPED_BEFORE_START_LIMIT) {
      const oldest = this.stoppedBeforeStart.values().next().value;
      if (oldest !== undefined) this.stoppedBeforeStart.delete(oldest);
    }
  }

  /** R-56: best effort — a link that is closing drops it, and agent-host then sends the frames
   *  again after reconnecting (they are deduplicated by `seq`). */
  private sendAck(seq: number): void {
    try {
      this.link?.send({ type: 'ack', seq });
    } catch {
      // Not open any more — see above.
    }
  }

  /** R-56: agent-host has no record of a Turn this runtime asked it to stop — it ended there and
   *  the `turnEnded` never arrived here, or its `startTurn` never reached agent-host. Nothing will
   *  ever report on it, so it ends `interrupted` now (the user asked to stop it). */
  private handleTurnUnknown(turnId: string): void {
    const turn = this.activeTurns.get(turnId);
    if (!turn || !turn.sent) return; // already ended here, or not sent yet (startTurn owns it)
    this.activeTurns.delete(turnId);
    this.resolvePendingAccept(turnId, {
      ok: false,
      reason: 'agent-host has no record of this turn',
      alreadyEnded: true,
    });
    this.log(
      JSON.stringify({
        level: 'warn',
        msg: 'agent-host-runtime: agent-host has no record of a stopped turn — ending it interrupted',
        turnId,
      }),
    );
    void this.sinkInOrder({
      type: 'turnEnded',
      status: 'interrupted',
      workspaceId: turn.workspaceId,
      chatId: turn.chatId,
      turnId,
      principalId: turn.principalId,
    });
  }

  /**
   * Sends the `startTurn` command frame and returns immediately (`{ok: true, wait}`) — `wait` is
   * a separate Promise the caller may observe *without* blocking on it (lane-4 P2 fix; see
   * `startTurn`'s own body for why it is not awaited there). `{ok: false, reason}` is returned
   * only for a failure known synchronously (the `link.send` call itself throwing, e.g. a closed
   * socket) — a `turnAccepted` timeout or an explicit `turnRejected` are reported later, through
   * `wait` resolving with `{ok: false, reason}` on its own schedule.
   *
   * What the frame carries beyond the Turn's own ids is `launch`, already resolved by the
   * preparation (`prepareEntryTurn` / `prepareAdminTurn`), so the evaluation seal checked exactly
   * what is sent. For the entry agent (S3.13): `model` is the person's AgentProfile `model` when
   * non-empty (`EffectiveAgentProfile.model` is always a concrete `string`, `''` meaning "nothing
   * configured anywhere" — `governance/agent-profile/resolve.ts`'s own doc comment), otherwise the
   * published entry WorkerDefinition's; `systemPrompt` is that WorkerDefinition's, followed by the
   * platform's `instanceInstructions` (P-A2, 平台设置) and then the AgentProfile's
   * `promptAddendum` as clearly delimited sections (`composeSystemPrompt`, application/platform) —
   * strictly *after* the platform's own prompt, so neither can precede or otherwise override it.
   */
  private sendStartTurnFrame(
    link: AgentHostLink,
    input: StartTurnInput,
    launch: TurnLaunch,
  ): { ok: true; wait: Promise<AcceptOutcome> } | { ok: false; reason: string } {
    const { handle, systemPrompt, model, egressDeny, skillsInline, image } = launch;
    let resolveWait!: (outcome: AcceptOutcome) => void;
    const wait = new Promise<AcceptOutcome>((resolve) => {
      resolveWait = resolve;
    });

    const timeoutHandle = setTimeout(() => {
      this.pendingAccepts.delete(input.turnId);
      resolveWait({
        ok: false,
        reason: 'agent-host did not accept the turn in time',
        timedOut: true,
      });
    }, this.turnAcceptedTimeoutMs);
    timeoutHandle.unref?.();

    this.pendingAccepts.set(input.turnId, {
      resolve: (outcome) => {
        clearTimeout(timeoutHandle);
        resolveWait(outcome);
      },
    });

    try {
      link.send({
        type: 'startTurn',
        workspaceId: input.workspaceId,
        chatId: input.chatId,
        turnId: input.turnId,
        principalId: input.principalId,
        prompt: input.prompt,
        handle,
        kernelLlmUrl: this.kernelLlmUrl,
        // S11 AA4c-2: named only for an admin agent's Turn — an agent-host from before AA4c-2
        // refuses the field, so the entry agent's frames stay as they were.
        ...(input.agentKind === 'admin_agent' ? { agentKind: input.agentKind } : {}),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(egressDeny !== undefined ? { egressDeny } : {}),
        ...(skillsInline.length > 0 ? { skillsInline } : {}),
        ...(image !== undefined ? { image } : {}),
        // C-005 AT3: the images the message gives the model, named only when it gives one.
        ...(input.images !== undefined && input.images.length > 0
          ? { images: [...input.images] }
          : {}),
      });
    } catch (err) {
      this.pendingAccepts.delete(input.turnId);
      clearTimeout(timeoutHandle);
      return { ok: false, reason: `failed to send startTurn to agent-host: ${String(err)}` };
    }
    return { ok: true, wait };
  }

  private resolvePendingAccept(turnId: string, outcome: AcceptOutcome): void {
    const pending = this.pendingAccepts.get(turnId);
    if (!pending) return; // late/duplicate frame for a turn we are no longer waiting on — ignore
    this.pendingAccepts.delete(turnId);
    pending.resolve(outcome);
  }

  private async handleRuntimeEvent(event: AgentRuntimeEventWire): Promise<void> {
    // R-55: a frame for a Turn this runtime does not track is dropped — one that already ended
    // here (stopped before it was sent, an accept timeout, agent-host's own earlier `turnEnded`),
    // or one an earlier kernel process started (startup recovery marked it `interrupted`).
    // Persisting it would attach output, or a second terminal status, to a Turn that has ended.
    if (!this.activeTurns.has(event.turnId)) {
      if (event.type === 'turnEnded' || event.type === 'message') {
        this.log(
          JSON.stringify({
            level: 'info',
            msg: 'agent-host-runtime: dropped a runtime event for a Turn that is not active here',
            turnId: event.turnId,
            eventType: event.type,
          }),
        );
      }
      return;
    }
    // Untracked *before* the (possibly slow) sink call below — a stopTurn racing in for a turn
    // that has, from agent-host's point of view, already ended must see it as gone immediately,
    // not only once the sink has finished persisting it.
    if (event.type === 'turnEnded') {
      this.activeTurns.delete(event.turnId);
      // A Turn can end before it was ever accepted (entry container died during startup):
      // settle its accept wait now so the accept timeout does not later report the same Turn
      // as `failed` a second time.
      this.resolvePendingAccept(event.turnId, {
        ok: false,
        reason: `turn ended (${event.status}) before agent-host accepted it`,
        alreadyEnded: true,
      });
    }
    // AgentRuntimeEventWire (agent-host-protocol.ts, @nexttime/shared) is a hand-kept structural
    // mirror of AgentRuntimeEvent (agent-runtime.ts) — see the former's own doc comment for why
    // this package cannot import the latter directly.
    await this.sinkInOrder(event as AgentRuntimeEvent);
  }

  private handleHello(instanceId: string): void {
    this.reconcileInstance(instanceId);
    for (const listener of this.readyListeners) listener();
  }

  private reconcileInstance(instanceId: string): void {
    const isRestart =
      this.lastHelloInstanceId !== undefined && this.lastHelloInstanceId !== instanceId;
    // R-56: a new agent-host process numbers its frames from 1 again.
    if (this.lastHelloInstanceId !== instanceId) this.lastSeq = 0;
    this.lastHelloInstanceId = instanceId;
    if (!isRestart) {
      // R-56: the same process reconnected — a stop sent while the link was down (or into a link
      // that died) never reached it; say it again. agent-host stops the Turn or answers
      // `turnUnknown`, and a repeat is harmless either way.
      for (const [turnId, turn] of this.activeTurns) {
        if (turn.stopRequested && turn.sent) {
          this.sendStopFrame(turnId, turn.principalId, turn.agentKind);
        }
      }
      return;
    }

    this.log(
      JSON.stringify({
        level: 'warn',
        msg: 'agent-host-runtime: agent-host reconnected with a new instanceId — treating it as a restart and abandoning turns left active from before',
        abandonedTurnCount: this.activeTurns.size,
      }),
    );
    this.abandonAllActiveTurns();
  }

  /** A fresh agent-host process remembers nothing about any turn started before it restarted
   *  (see this module's doc comment) — every turn this runtime still considers active is
   *  reported `interrupted` (design doc §5.5 Turn states; §13's general "crashed mid-flight"
   *  handling), and every still-pending `startTurn` acceptance wait is failed outright rather than
   *  left to time out. */
  private abandonAllActiveTurns(): void {
    // A turn still waiting on turnAccepted is tracked in *both* maps (startTurn populates
    // activeTurns before it ever awaits the accept/reject outcome — see startTurn's own body).
    // Failing its pending accept below already makes startTurn's own continuation delete it from
    // activeTurns and emit exactly one turnEnded {status:'failed'} — excluded here so it does not
    // *also* get an `interrupted` event from the loop below (one terminal event per turn, never
    // two).
    const pendingTurnIds = new Set(this.pendingAccepts.keys());
    for (const pending of this.pendingAccepts.values()) {
      pending.resolve({ ok: false, reason: 'agent-host restarted before accepting this turn' });
    }
    this.pendingAccepts.clear();

    const abandoned = [...this.activeTurns.entries()].filter(
      ([turnId]) => !pendingTurnIds.has(turnId),
    );
    for (const [turnId] of abandoned) this.activeTurns.delete(turnId);
    for (const [turnId, turn] of abandoned) {
      void this.sinkInOrder({
        type: 'turnEnded',
        status: 'interrupted',
        workspaceId: turn.workspaceId,
        chatId: turn.chatId,
        turnId,
        principalId: turn.principalId,
      });
    }
  }

  /**
   * S10 E3-1c: whether what this Turn would start the entry agent with — its system prompt and the
   * Skills it mounts — carries evaluation content (`application/eval-seal`), read as the person in
   * their workspace like the reads above. The person's message too (legacy 1180): it was checked
   * when it was sent, which for a queued Turn may be a while ago. A refusal is audited (`entry_start`), saying for whom
   * and nothing of what. Fails closed: a check that cannot run counts as withheld, logged with its
   * reason and none of the content, and audited as nothing (nothing was found).
   *
   * S10 E3-2c (legacy 514): first, whether the person's agents are paused by the seal — then the
   * Turn is not started either (audited as a refusal under the pause). `sendChatMessage` refused a
   * new message already; this covers a Turn on its way here when the pause opened.
   *
   * Legacy 515: says why it is not started — `evaluation_paused`, `evaluation_withheld`, or
   * `unchecked` for a check that could not run — and `null` when it starts.
   */
  private async startWithheld(
    input: StartTurnInput,
    systemPrompt: string | undefined,
    skillsInline: SkillInlineMount[],
  ): Promise<EvaluationStartRefusal | 'unchecked' | null> {
    const { workspaceId, principalId } = input;
    let withheld: boolean;
    let held = false;
    try {
      withheld = await withWorkspace(this.pool, { workspaceId, principalId }, async (client) => {
        held = await hasActiveSealHold(client, workspaceId, principalId);
        return (
          held ||
          sealWithholds(client, workspaceId, { message: input.prompt, systemPrompt, skillsInline })
        );
      });
    } catch (err) {
      this.log(
        JSON.stringify({
          level: 'error',
          msg: 'agent-host-runtime: could not check what the turn starts with for content reserved for evaluation — not started',
          turnId: input.turnId,
          error: String(err),
        }),
      );
      return 'unchecked';
    }
    if (!withheld) return null;
    if (held) {
      this.log(
        JSON.stringify({
          level: 'warn',
          msg: 'agent-host-runtime: the agents acting for this person are paused by the evaluation seal — not started',
          turnId: input.turnId,
        }),
      );
      await recordProbeHoldRefusal(this.pool, { workspaceId, principalId, path: 'entry_start' });
      return 'evaluation_paused';
    }
    this.log(
      JSON.stringify({
        level: 'warn',
        msg: 'agent-host-runtime: what the turn starts with carries content reserved for evaluation — not started',
        turnId: input.turnId,
      }),
    );
    await recordEvaluationWithheld(this.pool, { workspaceId, principalId, where: 'entry_start' });
    return 'evaluation_withheld';
  }

  private async emitEnded(
    input: StartTurnInput,
    status: 'failed' | 'interrupted',
    notStarted?: TurnNotStartedReason,
  ): Promise<void> {
    await this.sinkInOrder({
      type: 'turnEnded',
      status,
      ...(notStarted ? { notStarted } : {}),
      workspaceId: input.workspaceId,
      chatId: input.chatId,
      turnId: input.turnId,
      principalId: input.principalId,
    });
  }

  /** Ends a Turn whose agent never got the message: `failed`, its chat told `reason` (legacy 1180) —
   *  or `interrupted` when the person had asked to stop it, who needs no telling. */
  private emitNotStarted(
    input: StartTurnInput,
    turn: ActiveTurn,
    reason: TurnNotStartedReason,
  ): Promise<void> {
    return turn.stopRequested
      ? this.emitEnded(input, 'interrupted')
      : this.emitEnded(input, 'failed', reason);
  }

  /** `AgentRuntime.ready`: an agent-host is connected. */
  ready(): boolean {
    return this.link !== undefined;
  }

  /** `AgentRuntime.onReady`: after agent-host's `hello`, by when the Turns a previous process of it
   *  left are dealt with. */
  onReady(listener: () => void): void {
    this.readyListeners.add(listener);
  }

  /** `AgentRuntime.ownsTurnEnd`: this runtime still carries `turnId`, or still has events for it
   *  queued for the sink — its terminal status will come through the sink, after its messages. */
  ownsTurnEnd(turnId: string): boolean {
    return this.activeTurns.has(turnId) || this.turnSinkChains.has(turnId);
  }

  /**
   * Turn-end ordering: hands `event` to the sink after every event already handed over for the
   * same Turn has finished — the sink's own contract ("one event at a time, in emission order",
   * agent-runtime.ts). `handleFrame` does not wait for one frame's sink call before taking the
   * next, and a `message` (its own transaction, insert under the chat's sequence lock) is slower
   * than a `turnEnded` (one UPDATE), so without this the Turn could commit `completed` — and a
   * client read the history — before its answer was stored. Different Turns still run
   * concurrently. Tracking (`activeTurns`, accept waits) stays synchronous at frame arrival in the
   * callers; only the sink work is ordered here.
   */
  private sinkInOrder(event: AgentRuntimeEvent): Promise<void> {
    const { turnId } = event;
    const previous = this.turnSinkChains.get(turnId) ?? Promise.resolve();
    // `safeSinkHandle` never rejects, so the chain never breaks on one failed event.
    const next = previous.then(() => this.safeSinkHandle(event));
    this.turnSinkChains.set(turnId, next);
    void next.then(() => {
      if (this.turnSinkChains.get(turnId) === next) this.turnSinkChains.delete(turnId);
    });
    return next;
  }

  /** `AgentRuntimeEventSink.handle` is caller-supplied (application/chat's event sink in
   *  production) — never let it throw into a fire-and-forget call site (`handleFrame`'s
   *  `runtimeEvent` case, `abandonAllActiveTurns`) and become an unhandled rejection. */
  private async safeSinkHandle(event: AgentRuntimeEvent): Promise<void> {
    try {
      await this.sink.handle(event);
    } catch (err) {
      this.log(
        JSON.stringify({
          level: 'error',
          msg: 'agent-host-runtime: AgentRuntimeEventSink.handle threw',
          turnId: event.turnId,
          eventType: event.type,
          error: String(err),
        }),
      );
    }
  }

  /**
   * S2.6: resolves `{systemPrompt, model}` from the workspace's currently published `kind='entry'`
   * WorkerDefinition (`application/worker`'s `getPublishedEntryDefinition`) — a read-only
   * `withWorkspace` query, principled the same way `ensureEntrySession`'s own lookup is (RLS-scoped
   * to `workspaceId`), scoped to `principalId` itself only for the RLS session variable (I1) —
   * `worker_definitions` carries no `principal_id` column (see `application/worker/definitions.ts`'s
   * own doc comment: the entry WorkerDefinition is workspace-wide, not per-user). `undefined` when
   * none is published; a published one without a `systemPrompt`/`model` leaves that field
   * `undefined`. A failed read throws (legacy 434) — `prepareEntryTurn`'s doc comment has why.
   *
   * feat/egress-definition-lists: also resolves `egressDeny` off the same definition read — no
   * second query (a missing/malformed `egressDeny` is `undefined`, exactly like a missing `model`).
   */
  private async resolveEntryDefinition(
    workspaceId: string,
    principalId: string,
  ): Promise<ResolvedEntryDefinition | undefined> {
    const definition = await withWorkspace(this.pool, { workspaceId, principalId }, (client) =>
      getPublishedEntryDefinition(client, workspaceId),
    );
    if (!definition) return undefined;

    const content = definition.definition as {
      systemPrompt?: unknown;
      egressDeny?: unknown;
    };
    const systemPrompt =
      typeof content.systemPrompt === 'string' && content.systemPrompt.length > 0
        ? content.systemPrompt
        : undefined;
    const model = definitionModel(definition);
    const egressDeny = Array.isArray(content.egressDeny)
      ? content.egressDeny.filter((d): d is string => typeof d === 'string')
      : undefined;
    return { systemPrompt, model, egressDeny };
  }

  /**
   * S2.13: flows every `connect_gatekeeper`/`grant_capability{resourceType:'gatekeeper'}` Grant this
   * principal holds into the entry Handle's own `resources.gatekeeper` scope
   * (governance/capability/handles.ts's own "Known seam for S2.4/S2.13" note — this is that seam,
   * closed). Item 4 fix (authority-tightening, review job 652a4abc: "Grant changes become
   * visible"): the principal's current Grant coverage is now read on **every** call — not only
   * when the cached Handle is already close enough to its ttl to reissue anyway — and compared
   * (`sameGatekeeperScope`) against what the cached Handle was actually minted with; a difference
   * forces an early reissue regardless of remaining ttl. `grants.ts`'s `grantCapability`/
   * `revokeCapabilityGrant` independently `revokeSession` the principal's entry session on the
   * same kind of change (belt: closes the window immediately, for any Handle verifier, not only
   * this cache) — this comparison is the suspenders: even if a `startTurn` races a Grant change
   * that already revoked the cached token, this method mints a fresh one instead of returning the
   * (now-revoked) cached one blindly.
   *
   * S3.13 addition: `agentProfile` (the caller's own resolved AgentProfile/AgentPolicy, computed
   * once in `startTurn`) narrows the Grant-derived `gatekeeperIds` down to
   * `effective.enabledGatekeepers` when the profile sets one (`null` = no restriction beyond the
   * Grant ceiling above — S3.13's own core invariant, "Profile 是 Grant 的子集投影，永不扩权": this
   * can only ever remove ids from the Grant-derived list, never add one that is not already
   * there). The cache-freshness comparison also now includes the profile's `versionKey` alongside
   * `sameGatekeeperScope`, so a Profile/Policy change that does not itself alter the gate set
   * (model, Skills, promptAddendum, autoApproveLow) still forces a fresh mint on the caller's very
   * next Turn — see `CachedHandle.profileVersionKey`'s own doc comment for why the in-memory cache
   * needs this in addition to the DB-side `revokeEntrySessionHandles` call.
   *
   * R-05 (review 2026-10-02): refuses — throws, so `startTurn` fails the Turn — when the principal
   * is disabled or its platform user is, before an entry session is even ensured and whether or
   * not a cached Handle exists. A Turn queued just before a disable (or a socket that slipped past
   * the WS recheck) never gets a fresh Handle for the LLM.
   *
   * Legacy 1180: refuses too (`credential_revoked`) once the session the Turn's message was sent in
   * (`metadata.sentInSessionId`, application/chat `sendChatMessage`) is revoked, or the API key it
   * came with (`sentWithApiKeyId`) replaced — a message can wait an hour, and what the person's
   * access was when they sent it may have been taken back and given anew meanwhile. Read before the
   * cached Handle is considered, which may be from after that, and again under the issuance locks.
   * A role change is no such thing: it leaves that session alone. The admin agent's Handle is held
   * to the same (`ensureAdminAgentHandle`).
   */
  private async ensureEntryHandle(
    { workspaceId, principalId, turnId }: StartTurnInput,
    agentProfile: ResolvedAgentProfile,
  ): Promise<string> {
    const cached = this.handleCache.get(principalId);
    const { role, disabled, cachedRevoked, sentIn } = await this.readHandleFreshness(
      workspaceId,
      principalId,
      cached?.jti,
      turnId,
    );
    assertSentInLive(sentIn);
    if (disabled || role === undefined) {
      this.handleCache.delete(principalId);
      throw new Error(
        `ensureEntryHandle: principal ${principalId} ${role === undefined ? 'not found' : 'or its user is disabled'}`,
      );
    }

    const sessionId = await this.ensureEntrySession(workspaceId, principalId);

    const grantedGatekeeperIds = await withWorkspace(
      this.pool,
      { workspaceId, principalId },
      (client) =>
        listActiveGrantResourceScopes(client, workspaceId, {
          principalId,
          resourceType: GATEKEEPER_RESOURCE_SCOPE_KEY,
        }),
    );
    const enabledGatekeepers = agentProfile.effective.enabledGatekeepers;
    const gatekeeperIds = enabledGatekeepers
      ? grantedGatekeeperIds.filter((id) => enabledGatekeepers.includes(id))
      : grantedGatekeeperIds;
    const profileVersionKey = agentProfile.versionKey;

    if (
      cached &&
      !cachedRevoked &&
      sameGatekeeperScope(cached.gatekeeperIds, gatekeeperIds) &&
      cached.profileVersionKey === profileVersionKey &&
      cached.role === role
    ) {
      const totalTtlMs = cached.expiresAtMs - cached.issuedAtMs;
      const remainingMs = cached.expiresAtMs - this.now();
      if (totalTtlMs <= 0 || remainingMs > totalTtlMs * HANDLE_REISSUE_THRESHOLD) {
        return cached.token;
      }
    }

    const issued = await withWorkspace(this.pool, { workspaceId, principalId }, (client) =>
      issueHandle(client, {
        sessionId,
        scope: entryScope(
          gatekeeperIds.length > 0 ? { resources: { gatekeeper: gatekeeperIds } } : {},
          { role },
        ),
        ttlSeconds: this.entryHandleTtlSeconds,
        privateKey: this.privateKey,
        // Legacy 702: issued only while the role this scope was computed from is still the
        // Principal's, and nothing above them is disabled, under governance 0043's locks — a
        // change committed since `readHandleFreshness` fails this Turn; the next one reads it.
        // Legacy 712, 1180: a Turn is not the request that sent its message, whose credential is
        // not asked for again, but the session it was sent in must not be revoked. A Turn from
        // before that was recorded names none.
        basis: {
          kind: 'role',
          role,
          credential: sentIn?.session ?? null,
        },
      }),
    );
    this.handleCache.set(principalId, {
      token: issued.token,
      issuedAtMs: issued.issuedAt.getTime(),
      expiresAtMs: issued.expiresAt.getTime(),
      gatekeeperIds,
      profileVersionKey,
      role,
      jti: issued.jti,
    });
    return issued.token;
  }

  /** Legacy 1180: whether a Turn's Handle was refused because what its message was sent with was
   *  taken back. A reset revokes every session of the person's, so one that lands while the
   *  Handle is prepared may be refused for the entry session first (`session_revoked`), and a
   *  disable for the Principal: what the message was sent with is then read again. */
  private async accessTakenBack(input: StartTurnInput, err: unknown): Promise<boolean> {
    if (!(err instanceof HandleIssuanceError) && !(err instanceof AdminAgentSessionEndedError)) {
      return false;
    }
    if (err.code === 'credential_revoked') return true;
    try {
      const { workspaceId, principalId, turnId } = input;
      const { sentIn } = await this.readHandleFreshness(
        workspaceId,
        principalId,
        undefined,
        turnId,
      );
      return sentIn?.revoked === true;
    } catch {
      return false; // Not known: reported as the failure to start it is.
    }
  }

  /**
   * S11 AA4c-2: the admin agent's Handle for this Turn — in one transaction of its trial workspace,
   * the authority (`adminAgentRefusal`, refusing with {@link AdminAgentRefused}), then the cached
   * Handle while it is still good (see {@link CachedAdminHandle}) and its session live, else a new one
   * (`issueAdminAgentHandle`, at most an hour) under the session the Turn was recorded under —
   * refused once that session has ended (`AdminAgentSessionEndedError`). As for the entry agent, a
   * message sent with access taken back since is refused first (legacy 1192). The token never
   * leaves this class but in the `startTurn` frame.
   *
   * S11 AA5a-1 (the AA5 plan's D1, "试跑 Worker（写动作照常审批）"): the Handle carries, as
   * `resources.gatekeeper`, the gate set the entry agent's Handle carries — the person's active
   * gate Grants in this trial workspace minus their own My Agent exclusions, capped by the
   * workspace AgentPolicy (`entryGatekeeperIds`, R-37 / D-20; what `issue_handle` mints with). It
   * is what lets a Worker the admin agent starts with `invoke_worker` ask for actions on those gates
   * (`computeChildHandleScope`'s delegated `request_action`, every action still decided by policy
   * or a person), and a WorkerDefinition naming a gate outside it is refused at `invoke_worker`
   * (`InvokeWorkerAttenuationError`), as it is for the entry agent, rather than only when its action
   * is decided. The admin agent's own Handle never holds `request_action` (its ceiling excludes
   * execute-class capabilities). Grants are read in this workspace only (`readExecuteAccess` filters
   * by it, and the authority check above refuses any workspace that is not a trial one), so a Grant
   * the person holds in another workspace is never carried. The gate set is read every Turn and a
   * cached Handle is reused only for the same set, so a policy or exclusion change reaches the next
   * Turn; within a Turn, `request_action` narrows the same way again when it decides.
   */
  private async ensureAdminAgentHandle(input: StartTurnInput): Promise<string> {
    const { workspaceId, principalId, sessionId, turnId } = input;
    if (sessionId === undefined) {
      throw new Error('ensureAdminAgentHandle: an admin agent Turn without its session');
    }
    const key = `${workspaceId}:${principalId}`;
    const cached = this.adminHandleCache.get(key);
    const { role, disabled, cachedRevoked, sentIn } = await this.readHandleFreshness(
      workspaceId,
      principalId,
      cached?.jti,
      turnId,
    );
    assertSentInLive(sentIn);
    if (disabled) {
      this.adminHandleCache.delete(key);
      throw new Error(`ensureAdminAgentHandle: principal ${principalId} or its user is disabled`);
    }
    return withWorkspace(this.pool, { workspaceId, principalId }, async (client) => {
      const refusal = await adminAgentRefusal(client, workspaceId, principalId);
      if (refusal !== null) {
        this.adminHandleCache.delete(key);
        throw new AdminAgentRefused(refusal, principalId);
      }
      const gatekeeperIds = entryGatekeeperIds(
        await readExecuteAccess(client, workspaceId, principalId),
      );
      const { allowedModels } = await readAgentPolicy(client, workspaceId);
      if (
        cached &&
        !cachedRevoked &&
        cached.sessionId === sessionId &&
        cached.role === role &&
        sameGatekeeperScope(cached.gatekeeperIds, gatekeeperIds) &&
        sameModelSet(cached.models, allowedModels) &&
        cached.expiresAtMs - this.now() >
          (cached.expiresAtMs - cached.issuedAtMs) * HANDLE_REISSUE_THRESHOLD
      ) {
        // #941 review (#493): the session may have ended while its Handle stayed live (see
        // `requireLiveAdminAgentSession`) — a cache hit is refused then, as a new issue would be.
        try {
          await requireLiveAdminAgentSession(client, workspaceId, principalId, sessionId);
        } catch (err) {
          this.adminHandleCache.delete(key);
          throw err;
        }
        return cached.token;
      }
      const issued = await issueAdminAgentHandle(client, {
        workspaceId,
        principalId,
        sessionId,
        ...(sentIn ? { sentIn: sentIn.session } : {}),
        ...(gatekeeperIds.length > 0 ? { resources: { gatekeeper: gatekeeperIds } } : {}),
        ttlSeconds: this.adminAgentHandleTtlSeconds,
        privateKey: this.privateKey,
      });
      this.adminHandleCache.set(key, {
        token: issued.token,
        issuedAtMs: issued.issuedAt.getTime(),
        expiresAtMs: issued.expiresAt.getTime(),
        role,
        jti: issued.jti,
        sessionId,
        gatekeeperIds,
        models: issued.models ?? [],
      });
      return issued.token;
    });
  }

  /**
   * One round trip for the two DB-side freshness signals `ensureEntryHandle` needs (W5.5, see
   * `CachedHandle.role` / `CachedHandle.jti`): the principal's current `role`, and whether the
   * cached Handle (if any) has been revoked since it was cached. `role` is `undefined` only if the
   * principals row is gone — `entryScope` then falls back to the full ceiling and the Handle is
   * refused downstream anyway (`handle-auth.ts` treats a missing on-behalf-of principal as
   * disabled). `cachedRevoked` is `true` when the jti is unknown *or* revoked — either way the
   * cache entry is not to be trusted. Same inline role query `application/task/handle-mint.ts`
   * uses. R-05: the same read also yields `disabled` — the principal's `disabled_at`, or its
   * platform user's `status` (the workspace transaction may read its own members' `users` rows,
   * migration core 0021 `users_workspace_members`). Legacy 1180: with a `turnId`, also `sentIn`:
   * the session its message was sent in, with the API key it came with, and whether either was
   * taken back — one that cannot be found counts as taken back; `undefined` for a Turn that
   * records none.
   */
  private async readHandleFreshness(
    workspaceId: string,
    principalId: string,
    cachedJti: string | undefined,
    turnId?: string,
  ): Promise<{
    readonly role: Role | undefined;
    readonly disabled: boolean;
    readonly cachedRevoked: boolean;
    readonly sentIn: SentIn | undefined;
  }> {
    return withWorkspace(this.pool, { workspaceId, principalId }, async (client) => {
      const roleResult = await client.query<{ role: Role; disabled: boolean }>(
        `select p.role, (p.disabled_at is not null or coalesce(u.status, 'active') <> 'active') as disabled
           from principals p
           left join users u on u.id = p.user_id
          where p.workspace_id = $1 and p.id = $2`,
        [workspaceId, principalId],
      );
      let cachedRevoked = false;
      if (cachedJti !== undefined) {
        const handleResult = await client.query<{ live: boolean }>(
          'select (revoked_at is null) as live from capability_handles where workspace_id = $1 and jti = $2',
          [workspaceId, cachedJti],
        );
        cachedRevoked = handleResult.rows[0]?.live !== true;
      }
      let sentIn: SentIn | undefined;
      if (turnId !== undefined) {
        const sentResult = await client.query<{
          session_id: string;
          api_key_id: string | null;
          revoked: boolean;
        }>(
          `select a.metadata ->> 'sentInSessionId' as session_id,
                  a.metadata ->> 'sentWithApiKeyId' as api_key_id,
                  coalesce(s.status = 'revoked', true)
                    or (a.metadata ? 'sentWithApiKeyId' and not exists (
                          select 1 from principals p
                           where p.workspace_id = a.workspace_id and p.id = a.started_by
                             and p.api_key_id = (a.metadata ->> 'sentWithApiKeyId')::uuid)
                       ) as revoked
             from activities a
             left join sessions s on s.workspace_id = a.workspace_id and s.kind = 'web'
              and s.id = (a.metadata ->> 'sentInSessionId')::uuid
            where a.workspace_id = $1 and a.id = $2 and a.metadata ? 'sentInSessionId'`,
          [workspaceId, turnId],
        );
        const sent = sentResult.rows[0];
        if (sent) {
          sentIn = {
            session: {
              kind: 'web_session',
              sessionId: sent.session_id,
              ...(sent.api_key_id === null ? {} : { apiKeyId: sent.api_key_id }),
            },
            revoked: sent.revoked,
          };
        }
      }
      const row = roleResult.rows[0];
      return { role: row?.role, disabled: row?.disabled === true, cachedRevoked, sentIn };
    });
  }

  /** P-A2: `PlatformSettings.instanceInstructions`, `''` when unset. A failed read throws
   *  (legacy 434, same as `resolveEntryDefinition`). */
  private async resolveInstanceInstructions(
    workspaceId: string,
    principalId: string,
  ): Promise<string> {
    return withWorkspace(this.pool, { workspaceId, principalId }, (client) =>
      readInstanceInstructions(client),
    );
  }

  /** S7-E (P-C §6.5 决定 E1): `PlatformSettings.activeRuntimeImage`, `undefined` when unset —
   *  worker-supervisor's own `WORKER_IMAGE` env default then applies. A failed read throws
   *  (legacy 434, same as `resolveEntryDefinition`): an unreadable setting is not an unset one. */
  private async resolveActiveRuntimeImage(
    workspaceId: string,
    principalId: string,
  ): Promise<string | undefined> {
    return withWorkspace(this.pool, { workspaceId, principalId }, (client) =>
      resolveActiveRuntimeImage(client),
    );
  }

  /**
   * S3.13: resolves the caller's own AgentProfile/AgentPolicy and applies the pure resolution rule
   * (`governance/agent-profile`'s `resolveEffectiveAgentProfile`) — a read-only `withWorkspace`
   * query, resolved fresh on every startTurn like `resolveEntryDefinition`. No profile row is "no
   * override"; a failed read throws (legacy 434) — the Handle would otherwise carry every
   * Grant-derived gate instead of the profile's narrower set, and the prompt addendum, model and
   * Skills the person chose would be missing.
   *
   * `available.publishedSkillIds`/`grantedGatekeeperIds` are resolved here too — `governance/
   * agent-profile/resolve.ts`'s own doc comment has the full rationale: a `null` (inherit)
   * `enabledSkills`/`enabledGatekeepers` resolves to "every currently available resource", not
   * "nothing" — matching the already-shipped web console's own reading of the same contract (its
   * `EffectivePanel` renders `effective.enabledSkills`/`enabledGatekeepers` as always-concrete
   * lists). `grantedGatekeeperIds` here is a second `listActiveGrantResourceScopes` call,
   * independent of `ensureEntryHandle`'s own — this method runs *before* that one (its result
   * feeds `ensureEntryHandle`'s own gate-narrowing), so there is no already-computed value to
   * reuse yet; the extra read is cheap and keeps the two methods independently callable/testable.
   */
  private async resolveAgentProfile(
    workspaceId: string,
    principalId: string,
  ): Promise<ResolvedAgentProfile> {
    return withWorkspace(this.pool, { workspaceId, principalId }, async (client) => {
      // S5.5 leftover 34: one client, one query at a time (pg@9 rejects concurrent queries).
      const profile = await readAgentProfile(client, workspaceId, principalId);
      const policy = await readAgentPolicy(client, workspaceId);
      const publishedSkillIds = await listPublishedSkillIds(client, workspaceId);
      const grantedGatekeeperIds = await listActiveGrantResourceScopes(client, workspaceId, {
        principalId,
        resourceType: GATEKEEPER_RESOURCE_SCOPE_KEY,
      });
      return {
        effective: resolveEffectiveAgentProfile(profile, policy, {
          publishedSkillIds,
          grantedGatekeeperIds,
          // No consumer in this class reads `enabledWorkerDefinitions` — entry Turns never
          // mount/select a WorkerDefinition of their own — so the ceiling is left empty rather
          // than paying for a third query (`listWorkerDefinitions`) purely to fill a field
          // nothing here inspects.
          publishedWorkerDefinitionIds: [],
        }),
        versionKey: `${profile?.updatedAt?.getTime() ?? 0}:${policy.updatedAt?.getTime() ?? 0}`,
      };
    });
  }

  /**
   * S3.13: renders the caller's own `effective.enabledSkills` into mountable content — same
   * `resolvePublishedSkills` + `renderSkillMarkdownFile` pair `application/task/
   * definition-content.ts`'s `resolveSkillsInline` already uses for the Task path, applied here to
   * the entry container instead. `effective.enabledSkills` is already fully resolved by
   * `resolveAgentProfile` above (never `null` — "every published Skill" when the principal's own
   * AgentProfile sets no explicit selection, `governance/agent-profile/resolve.ts`'s own doc
   * comment), so this method only ever renders whatever concrete list it is given; an empty list
   * mounts nothing. A failed read throws (legacy 434), as the Task path's does.
   */
  private async resolveSkillsInline(
    workspaceId: string,
    principalId: string,
    agentProfile: EffectiveAgentProfile,
  ): Promise<SkillInlineMount[]> {
    const refs = agentProfile.enabledSkills;
    if (!refs || refs.length === 0) return [];
    return withWorkspace(this.pool, { workspaceId, principalId }, async (client) => {
      const skills = await resolvePublishedSkills(client, workspaceId, refs);
      return skills.map((skill) => ({
        name: skill.name,
        files: { 'SKILL.md': renderSkillMarkdownFile(skill) },
      }));
    });
  }

  /**
   * Finds or creates a `kind='entry'` session for `principalId` (`on_behalf_of = principalId`,
   * I13 — design doc S1.5b architecture point 2: "find or create a `sessions` row `kind='entry'`
   * for the principal"). Mirrors application/gateway/auth.ts's `createOrReuseWebSession`
   * (`kind='web'`) one level down.
   *
   * Assumption (see PR body "假设"): `principal_id` on this session row is the calling human
   * Principal itself, the same way a `web` session's `principal_id` is — not a separate synthetic
   * `kind='agent'` Principal representing "this user's entry-agent instance". `packages/
   * shared/src/enums.ts`'s own comment describes `agent` Principal kind as "one WorkerRun or one
   * entry agent instance", which would be the more literal reading of §5.1.1 — but minting one
   * such Principal per user (with its own `role`, its own creation lifecycle, and — per I13 — a
   * new `on_behalf_of` distinction between "acting as the agent" and "acting as the human") is a
   * modeling decision no S1 task has made yet, and doing it unilaterally here would be exactly the
   * kind of foundational-ontology change §A3 of the operator's own methodology says to raise, not
   * assume. The `sessions.kind` column alone already distinguishes "this human's web channel" from
   * "this human's entry-agent channel" without a second Principal identity — sufficient for I13's
   * actual requirement (`on_behalf_of` traces to the human) and for every consumer this task
   * touches (audit, Handle issuance, `chat`'s existing `principalId`-keyed Turn ownership). Left
   * for a future task to revisit if a real need for a distinct entry-agent identity emerges.
   */
  private async ensureEntrySession(workspaceId: string, principalId: string): Promise<string> {
    return withWorkspace(this.pool, { workspaceId, principalId }, async (client) => {
      const existing = await client.query<{ id: string }>(
        `select id from sessions
         where workspace_id = $1 and principal_id = $2 and kind = 'entry' and on_behalf_of = $2
           and status <> 'revoked' and (expires_at is null or expires_at > now())
         order by created_at desc, id desc
         limit 1`,
        [workspaceId, principalId],
      );
      const existingRow = existing.rows[0];
      if (existingRow) return existingRow.id;

      const inserted = await client.query<{ id: string }>(
        `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
         values ($1, $2, 'entry', $2, 'starting')
         returning id`,
        [workspaceId, principalId],
      );
      const row = inserted.rows[0];
      if (!row) throw new Error('ensureEntrySession: INSERT ... RETURNING produced no row');
      return row.id;
    });
  }
}
