import { GateLogScopeAnswerSchema } from '@nexttime/shared';
import {
  type ScopeListReader,
  type ScopeListReaderOptions,
  createScopeListReader,
} from './scope-list.js';

/**
 * log-scope: how a packaged gate learns which of the platform's own services it may read the log
 * of (legacy 1164). A platform administrator names them on the gate instance; the gate reads the
 * list from the kernel (`scope-list.ts`) before it asks for such a log and refuses the rest.
 */

/** The list could not be read; `message` says why, without the token. The caller refuses the
 *  read. */
export class LogScopeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogScopeUnavailableError';
  }
}

export type LogScopeReaderOptions = ScopeListReaderOptions;

/** The services named now, or `null` when an administrator has named none yet. */
export type LogScopeReader = ScopeListReader;

export function createLogScopeReader(options: LogScopeReaderOptions = {}): LogScopeReader {
  return createScopeListReader(
    {
      route: 'log-scope',
      parse: (result) => GateLogScopeAnswerSchema.safeParse(result).data ?? null,
      // A kernel from before this list has no such route, and answers 404 as well.
      notFound: (gateId, code) =>
        code === 'gate_not_found'
          ? `the platform knows no gate instance "${gateId}"`
          : 'the platform is older than this gate and keeps no such list yet',
      unavailable: (message) => new LogScopeUnavailableError(message),
    },
    options,
  );
}
