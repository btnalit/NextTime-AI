import { GateChangeScopeAnswerSchema, internalAuthorizationHeader } from '@nexttime/shared';
import { loadInternalToken } from './announce.js';

/**
 * change-scope: how a packaged gate learns which targets its change Operations may act on (legacy
 * 1153). A platform administrator sets the list on the gate instance; the gate reads it from the
 * kernel (`GET /internal/gates/:gateId/change-scope`, the credential it announces with) before
 * every change and refuses whatever is not on it.
 *
 * Read every time, never remembered: a name an administrator takes off the list is off it at the
 * next call, and a kernel that cannot be asked means no change rather than the last answer. This
 * module only fetches the list; what is refused, and how it reads, is the gate's.
 */

const REQUEST_TIMEOUT_MS = 5_000;

/** The list could not be read; `message` says why, without the token. The caller refuses the
 *  change. */
export class ChangeScopeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChangeScopeUnavailableError';
  }
}

export interface ChangeScopeReaderOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}

/** The names allowed now, or `null` when an administrator has set none yet. */
export type ChangeScopeReader = () => Promise<readonly string[] | null>;

export function createChangeScopeReader(options: ChangeScopeReaderOptions = {}): ChangeScopeReader {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const gateId = env.GATE_ID?.trim();
  const kernelUrl = env.KERNEL_URL?.trim().replace(/\/$/, '');

  return async () => {
    if (!gateId || !kernelUrl) {
      throw new ChangeScopeUnavailableError(
        'this gate is not registered with the platform (GATE_ID / KERNEL_URL not set), so no administrator can have allowed it anything',
      );
    }
    let token: string;
    try {
      token = loadInternalToken(env);
    } catch {
      throw new ChangeScopeUnavailableError(
        'this gate cannot read the credential it asks the platform with (GATE_INTERNAL_TOKEN_FILE)',
      );
    }
    let response: Response;
    try {
      response = await fetchImpl(
        `${kernelUrl}/internal/gates/${encodeURIComponent(gateId)}/change-scope`,
        {
          headers: { authorization: internalAuthorizationHeader(token) },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
    } catch {
      throw new ChangeScopeUnavailableError('the platform could not be reached');
    }
    if (!response.ok) {
      throw new ChangeScopeUnavailableError(
        response.status === 404
          ? `the platform knows no gate instance "${gateId}"`
          : `the platform answered with status ${response.status}`,
      );
    }
    const body = (await response.json().catch(() => null)) as { result?: unknown } | null;
    const answer = GateChangeScopeAnswerSchema.safeParse(body?.result);
    if (!answer.success || answer.data.gateId !== gateId) {
      throw new ChangeScopeUnavailableError('the platform sent an answer this gate cannot read');
    }
    return answer.data.allowed;
  };
}
