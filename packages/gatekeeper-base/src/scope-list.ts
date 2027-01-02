import { internalAuthorizationHeader } from '@nexttime/shared';
import { loadInternalToken } from './announce.js';

/**
 * scope-list: the one read behind a gate's two lists — what it may change (`change-scope.ts`,
 * legacy 1153) and which platform service's log it may read (`log-scope.ts`, legacy 1164). A
 * platform administrator sets both on the gate instance; the gate reads one from the kernel
 * (`GET /internal/gates/:gateId/<list>`, the credential it announces with) before every call the
 * list decides.
 *
 * Read every time, never remembered: a name an administrator takes off a list is off it at the
 * next call, and a kernel that cannot be asked means refused rather than the last answer. This
 * module only fetches; what is refused, and how it reads, is the gate's.
 */

const REQUEST_TIMEOUT_MS = 5_000;

export interface ScopeListReaderOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}

/** The names on the list now, or `null` when an administrator has set none yet. */
export type ScopeListReader = () => Promise<readonly string[] | null>;

export interface ScopeList {
  /** The last segment of the list's route. */
  readonly route: 'change-scope' | 'log-scope';
  /** An answer's gate and names, or `null` when it is not one this gate can read. */
  readonly parse: (
    result: unknown,
  ) => { readonly gateId: string; readonly allowed: readonly string[] | null } | null;
  /** What a 404 says about gate `gateId`; `code` is the error code it came with, if any. */
  readonly notFound: (gateId: string, code: string | undefined) => string;
  /** The error a list that could not be read throws; `message` says why, without the token. */
  readonly unavailable: (message: string) => Error;
}

export function createScopeListReader(
  list: ScopeList,
  options: ScopeListReaderOptions,
): ScopeListReader {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const gateId = env.GATE_ID?.trim();
  const kernelUrl = env.KERNEL_URL?.trim().replace(/\/$/, '');

  return async () => {
    if (!gateId || !kernelUrl) {
      throw list.unavailable(
        'this gate is not registered with the platform (GATE_ID / KERNEL_URL not set), so no administrator can have allowed it anything',
      );
    }
    let token: string;
    try {
      token = loadInternalToken(env);
    } catch {
      throw list.unavailable(
        'this gate cannot read the credential it asks the platform with (GATE_INTERNAL_TOKEN_FILE)',
      );
    }
    let response: Response;
    try {
      response = await fetchImpl(
        `${kernelUrl}/internal/gates/${encodeURIComponent(gateId)}/${list.route}`,
        {
          headers: { authorization: internalAuthorizationHeader(token) },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
    } catch {
      throw list.unavailable('the platform could not be reached');
    }
    const body = (await response.json().catch(() => null)) as {
      result?: unknown;
      error?: { code?: string };
    } | null;
    if (!response.ok) {
      throw list.unavailable(
        response.status === 404
          ? list.notFound(gateId, body?.error?.code)
          : `the platform answered with status ${response.status}`,
      );
    }
    const answer = list.parse(body?.result);
    if (answer === null || answer.gateId !== gateId) {
      throw list.unavailable('the platform sent an answer this gate cannot read');
    }
    return answer.allowed;
  };
}
