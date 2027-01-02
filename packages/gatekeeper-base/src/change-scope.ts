import { GateChangeScopeAnswerSchema } from '@nexttime/shared';
import {
  type ScopeListReader,
  type ScopeListReaderOptions,
  createScopeListReader,
} from './scope-list.js';

/**
 * change-scope: how a packaged gate learns which targets its change Operations may act on (legacy
 * 1153). A platform administrator sets the list on the gate instance; the gate reads it from the
 * kernel (`scope-list.ts`) before every change and refuses whatever is not on it.
 */

/** The list could not be read; `message` says why, without the token. The caller refuses the
 *  change. */
export class ChangeScopeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChangeScopeUnavailableError';
  }
}

export type ChangeScopeReaderOptions = ScopeListReaderOptions;

/** The names allowed now, or `null` when an administrator has set none yet. */
export type ChangeScopeReader = ScopeListReader;

export function createChangeScopeReader(options: ChangeScopeReaderOptions = {}): ChangeScopeReader {
  return createScopeListReader(
    {
      route: 'change-scope',
      parse: (result) => GateChangeScopeAnswerSchema.safeParse(result).data ?? null,
      notFound: (gateId) => `the platform knows no gate instance "${gateId}"`,
      unavailable: (message) => new ChangeScopeUnavailableError(message),
    },
    options,
  );
}
