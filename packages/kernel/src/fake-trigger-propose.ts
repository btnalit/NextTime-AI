import { ProposeTriggerResultWireSchema, type Role } from '@nexttime/shared';
import type { CryptoKey } from 'jose';
import { withWorkspace } from './adapters/db/pool.js';
import type { PoolLike } from './adapters/db/pool.js';
import { dispatchCapability, resolveSourceBoundCaller } from './application/gateway/index.js';
import {
  FAKE_TRIGGER_PROPOSE_MARKER,
  type FakeProposeOutcome,
  type StartTurnInput,
  withoutTurnIdMarker,
} from './application/host-bridge/index.js';
import { entryScope, issueHandle } from './governance/capability/index.js';

/**
 * fake-trigger-propose: C-006 TR3c (CI only) — the glue that lets the e2e stack's
 * `AGENT_RUNTIME=fake` kernel exercise a *real* `propose_trigger` from an entry Turn, so the
 * console's proposal card, its confirm and its reject are driven end to end by the kernel the way a
 * real entry agent's proposal would drive them. An entry Turn whose prompt carries
 * `FAKE_TRIGGER_PROPOSE_MARKER` makes `FakeAgentRuntime` call {@link
 * createFakeTriggerProposeHandler}'s hook, which acts as the entry agent's container would:
 *
 *   1. issues the person's entry Handle the way `AgentHostRuntime.ensureEntryHandle` does — under
 *      their live entry session (made as `ensureEntrySession` makes it when there is none), with
 *      `entryScope` for their role as it is now, on the `role` basis (refused for a disabled
 *      Principal, user or workspace, I-H2);
 *   2. presents it the way a container-held Handle is presented (`resolveSourceBoundCaller`), so
 *      the per-call authority recheck runs as it would for the real agent;
 *   3. proposes through the real dispatch (`propose_trigger`: the entry ceiling, the human channel
 *      refused, what the person may make, the switch, the read-only Worker it pins, the credential
 *      check, one waiting proposal, the audit row — and, because the Turn is running, the
 *      `system.trigger_proposal` card in this Turn's chat).
 *
 * What it proposes is fixed but for the sentence: a `prompt` Trigger handing the rest of what the
 * person wrote (the Turn-id marker taken off as the entry extension takes it off, and the fake
 * marker taken out) to the workspace's read-only Worker once a year (`0 3 1 1 *`, UTC — a
 * journey never reaches it), named with part of the Turn id so every run proposes something new.
 * Nothing here grants anything: what the Handle may do is the kernel's to decide on each call, and
 * a refusal ends the Turn `failed` with its message.
 *
 * Not under a layered directory, for the same reason as `fake-invoke-worker.ts`: composition-root
 * glue, imported only by `index.ts`, wired only under `FAKE_INVOKE_WORKER=1` with
 * `AGENT_RUNTIME=fake` and a Handle keypair — never in a real deployment
 * (`scripts/guards/fake-markers.mjs`). The real runtime has no counterpart: pi proposes only what
 * the model writes.
 */

/** The Handle's life: one scripted call, well under an entry Handle's own. */
const FAKE_ENTRY_HANDLE_TTL_SECONDS = 600;

/** When the scripted Trigger would fire: once a year, at a time no journey reaches. */
export const FAKE_TRIGGER_PROPOSAL_CRON = '0 3 1 1 *';

/** The sentence when the prompt carries nothing but the marker. */
const FAKE_TRIGGER_PROPOSAL_DEFAULT_TEXT =
  'Check each host and list anything that needs attention.';

export interface FakeTriggerProposeHandlerDeps {
  readonly pool: PoolLike;
  readonly privateKey: CryptoKey;
  /** `resolveSourceBoundCaller`'s own: omitted in `main()` (the mounted key files); the
   *  integration test passes its own key. */
  readonly loadHandlePublicKey?: () => Promise<CryptoKey>;
}

/** The proposal the hook makes for `suffix` (a few characters of the Turn id) and the prompt as
 *  the runtime is handed it (`withTurnIdMarker`). */
export function fakeTriggerProposal(suffix: string, prompt: string): Record<string, unknown> {
  const text = withoutTurnIdMarker(prompt).replace(FAKE_TRIGGER_PROPOSE_MARKER, '').trim();
  return {
    name: `CI scheduled task ${suffix}`,
    schedule: { kind: 'cron', expression: FAKE_TRIGGER_PROPOSAL_CRON, timezone: 'UTC' },
    action: { kind: 'prompt', text: text === '' ? FAKE_TRIGGER_PROPOSAL_DEFAULT_TEXT : text },
    readOnly: true,
  };
}

/** Step 1: the person's entry Handle, issued as `AgentHostRuntime` issues it. */
async function entryHandleFor(
  deps: FakeTriggerProposeHandlerDeps,
  input: StartTurnInput,
): Promise<string> {
  const { workspaceId, principalId } = input;
  const issued = await withWorkspace(deps.pool, { workspaceId, principalId }, async (client) => {
    const principal = await client.query<{ role: Role }>(
      'select role from principals where workspace_id = $1 and id = $2',
      [workspaceId, principalId],
    );
    const role = principal.rows[0]?.role;
    if (role === undefined) {
      throw new Error(`fake-trigger-propose: no principal ${principalId} in this workspace`);
    }
    const existing = await client.query<{ id: string }>(
      `select id from sessions
        where workspace_id = $1 and principal_id = $2 and kind = 'entry' and on_behalf_of = $2
          and status <> 'revoked' and (expires_at is null or expires_at > now())
        order by created_at desc, id desc
        limit 1`,
      [workspaceId, principalId],
    );
    const sessionId =
      existing.rows[0]?.id ??
      (
        await client.query<{ id: string }>(
          `insert into sessions (workspace_id, principal_id, kind, on_behalf_of, status)
           values ($1, $2, 'entry', $2, 'starting')
           returning id`,
          [workspaceId, principalId],
        )
      ).rows[0]?.id;
    if (sessionId === undefined) throw new Error('fake-trigger-propose: no entry session');
    return issueHandle(client, {
      sessionId,
      scope: entryScope({}, { role }),
      ttlSeconds: FAKE_ENTRY_HANDLE_TTL_SECONDS,
      privateKey: deps.privateKey,
      basis: { kind: 'role', role, credential: null },
    });
  });
  return issued.token;
}

/** Builds the `FakeAgentRuntime.onTriggerPropose` hook — see this module's doc comment. */
export function createFakeTriggerProposeHandler(
  deps: FakeTriggerProposeHandlerDeps,
): (input: StartTurnInput) => Promise<FakeProposeOutcome> {
  return async (input: StartTurnInput): Promise<FakeProposeOutcome> => {
    if (input.agentKind === 'admin_agent') {
      throw new Error('fake-trigger-propose: not an entry Turn');
    }
    const caller = await resolveSourceBoundCaller(await entryHandleFor(deps, input), {
      pool: deps.pool,
      loadHandlePublicKey: deps.loadHandlePublicKey,
    });
    const suffix = input.turnId.replace(/[^a-z0-9]/g, '').slice(0, 8);
    const { trigger, proposal } = ProposeTriggerResultWireSchema.parse(
      await dispatchCapability(
        { pool: deps.pool },
        caller,
        'propose_trigger',
        fakeTriggerProposal(suffix, input.prompt),
      ),
    );
    return { proposalId: trigger.id, title: proposal.name, status: proposal.status };
  };
}
