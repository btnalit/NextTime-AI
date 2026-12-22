import {
  FactNotOwnOriginError,
  type FactRetireAuthority,
  FactRulingReasonRequiredError,
  SupersedeNarrowsVisibilityError,
} from '../../substrate/graph/index.js';
import { CapabilityCallRefusedError } from './authorize.js';
import type { CapabilityHandlerContext } from './capability-handler.js';
import { servesPerson } from './credential-presence.js';
import { InvalidCapabilityParamsError } from './invalid-params.js';

/**
 * application/gateway/fact-retire: who may retire whose Facts (legacy 1127, I5), for the three
 * capabilities that do — `supersede_fact`, `invalidate_fact`, `resolve_conflict`. The rule itself
 * is the graph store's (`FactRetireAuthority`, checked with the Fact's row locked); this says which
 * authority a call has, and answers what the store refuses the way every other call is refused.
 */

/** A person's own call rules between origins. Every other caller withdraws its own word only: a
 *  Handle, and a service's API key — which arrives on the human channel too, so the channel alone
 *  does not tell. */
export function factRetireAuthorityOf(
  ctx: CapabilityHandlerContext | undefined,
): FactRetireAuthority {
  return servesPerson(ctx) ? 'ruling' : 'own_origin';
}

/** Runs one store call that may retire a Fact for `capability` (an `assertFact` does when the
 *  caller's own value changed), with the store's refusals as the caller gets them: 403 with a
 *  {@link CapabilityCallRefusedError} (audited for a Handle, naming the Fact), or 400 naming the
 *  param at fault. */
export async function retireFactFor<T>(capability: string, retire: () => Promise<T>): Promise<T> {
  try {
    return await retire();
  } catch (err) {
    if (err instanceof FactNotOwnOriginError) {
      throw new CapabilityCallRefusedError(
        capability,
        'not_fact_origin',
        `${capability}: Fact ${err.factId} is not from this caller's own origin (I5), so only a person can retire it. If you hold a different value, assert_fact it: both stand, and a Conflict is opened for a person to resolve`,
        { type: 'fact', id: err.factId },
      );
    }
    if (err instanceof FactRulingReasonRequiredError) {
      throw retireParamError(
        capability,
        'reason',
        'reason is required to retire a Fact from another origin than your own',
      );
    }
    if (err instanceof SupersedeNarrowsVisibilityError) {
      throw retireParamError(
        capability,
        'activityId',
        'activityId names an Activity that observed a private Source, so fewer people would see the replacement than see the Fact; name one that observed only workspace Sources, or omit it',
      );
    }
    throw err;
  }
}

/** 400 naming the `param` of a retiring call at fault. */
export function retireParamError(capability: string, param: string, message: string): Error {
  return new InvalidCapabilityParamsError(
    capability,
    [{ code: 'custom', path: [param], message }],
    message,
  );
}
