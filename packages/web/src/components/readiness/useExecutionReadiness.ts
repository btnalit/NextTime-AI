import type { ExecutionReadinessWire, GateHealthWire } from '@nexttime/shared';
import { useEffect, useMemo } from 'react';
import { useCapability } from '../../hooks/useCapability.js';
import type { Resource } from '../../hooks/useResource.js';
import type { CapabilityCaller } from '../../lib/clients.js';

/** The window event `announceReadinessChange` fires; every mounted readiness read reloads on it. */
const READINESS_CHANGED_EVENT = 'nexttime:execution-readiness-changed';

/**
 * Console audit P1-4: a page that changes what readiness is computed from — publishing or
 * deprecating a Worker definition or an Operation — calls this so a readiness read already on
 * screen (能力目录's Workers tab, 系统与授权) re-reads instead of still saying "publish a Worker"
 * after one was published. Pages without one need nothing: a mount re-reads anyway.
 *
 * The cached read is kept, not dropped: a mounted read reloads in the background (the current
 * data stays on screen, marked refreshing), so a grant or a revoke on 系统与授权 — whose whole
 * list is drawn from this read — does not blank the page and close the drawer it was made from.
 * Every session shares the one window event; `http` drops a read of it still in flight, which
 * began before the change and must not answer the reloads that follow it (legacy 245).
 */
export function announceReadinessChange(http: CapabilityCaller): void {
  inFlight.delete(http);
  window.dispatchEvent(new Event(READINESS_CHANGED_EVENT));
}

/** Legacy 245: the read in flight per session. A page can mount more than one readiness read, and
 *  each reloads on the event above — they share one `execution_readiness` call instead of asking
 *  twice for the same answer. */
const inFlight = new WeakMap<CapabilityCaller, Promise<ExecutionReadinessWire>>();

function readShared(caller: CapabilityCaller): Promise<ExecutionReadinessWire> {
  const pending = inFlight.get(caller);
  if (pending !== undefined) return pending;
  const read = caller.call<ExecutionReadinessWire>('execution_readiness', {});
  inFlight.set(caller, read);
  const settle = () => {
    if (inFlight.get(caller) === read) inFlight.delete(caller);
  };
  read.then(settle, settle);
  return read;
}

/**
 * components/readiness/useExecutionReadiness: the one `execution_readiness` read the J1 surface
 * (`ExecutionReadinessCard`) calls. No `principalId` is ever passed —
 * every mount reads the signed-in caller's own readiness (the capability's own default), matching
 * this lane's scope decision to skip the optional operator "check another member" picker (see the
 * PR report). `http` only: `execution_readiness` is `group:'governance'`, not `chat` — the `ws`
 * client only carries `chat`-group capabilities (`lib/clients.ts`'s own doc comment).
 */
export function useExecutionReadiness(
  http: CapabilityCaller,
  options: { readonly enabled?: boolean } = {},
): Resource<ExecutionReadinessWire> {
  const readiness = useCapability<ExecutionReadinessWire>(
    http,
    'execution_readiness',
    {},
    {
      ...options,
      load: ({ caller }) => readShared(caller),
    },
  );
  const { reload } = readiness;
  useEffect(() => {
    const onChange = () => void reload();
    window.addEventListener(READINESS_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(READINESS_CHANGED_EVENT, onChange);
  }, [reload]);
  return readiness;
}

/**
 * Legacy 253: how each gate stands right now — `execution_readiness` with `includeGateHealth`, a
 * read of its own next to `useExecutionReadiness` (as 我的智能体 reads its gates' health apart from
 * the profile, legacy 816), so a probe of a slow self-connected gate (up to 3 s) only delays the
 * health, never the strip or the cards. Gate id → health; empty until that read is back, and when
 * it fails — no health is then said, as before. Only the health is taken from it: the reachability
 * on screen stays the one `useExecutionReadiness` read, reloaded on every change.
 */
export function useReadinessGateHealth(
  http: CapabilityCaller,
  options: { readonly enabled?: boolean } = {},
): ReadonlyMap<string, GateHealthWire> {
  const read = useCapability<ExecutionReadinessWire>(
    http,
    'execution_readiness',
    { includeGateHealth: true },
    options,
  );
  return useMemo(() => {
    const byGate = new Map<string, GateHealthWire>();
    if (read.state.status === 'ready') {
      for (const gate of read.state.data.gates) {
        if (gate.health !== undefined) byGate.set(gate.gateId, gate.health);
      }
    }
    return byGate;
  }, [read.state]);
}

/** Legacy 253: a gate that answered "not up" (`unreachable`) or refused the platform's credentials
 *  (`unauthorized`) — calls to it fail now, whatever its reachability says. `unknown` (a catalog
 *  gate that has not announced yet) and no health at all say nothing. */
export function gateHealthDown(
  health: GateHealthWire | string | undefined,
): health is 'unreachable' | 'unauthorized' {
  return health === 'unreachable' || health === 'unauthorized';
}

/** The systems the agent can use now — itself or through a Worker, of a gate that answers — and the
 *  ones it cannot. 今天's card and the line over a chat's message box count with this one rule. */
export function splitByUsable(
  gates: ExecutionReadinessWire['gates'],
  health: ReadonlyMap<string, GateHealthWire>,
): {
  readonly usable: ExecutionReadinessWire['gates'];
  readonly unusable: ExecutionReadinessWire['gates'];
} {
  const works = (gate: ExecutionReadinessWire['gates'][number]) =>
    gate.status !== 'unreachable' && !gateHealthDown(health.get(gate.gateId));
  return { usable: gates.filter(works), unusable: gates.filter((gate) => !works(gate)) };
}
