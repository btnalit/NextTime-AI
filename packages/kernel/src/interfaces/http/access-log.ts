import { type FastifyRequest, type FastifyServerOptions, LogController } from 'fastify';

/**
 * interfaces/http/access-log: what Fastify's own access log keeps of a request's URL.
 *
 * The kernel's stdout log is readable from inside the platform: a gate's log-reading Operation
 * (`container.logs_tail`) reads the platform service containers' logs (legacy 109 D-04), so what the
 * log keeps can reach an agent and its model. A query string carries free text — the file name of
 * an upload (`POST /api/attachments?chatId=…&filename=…`, checked for credentials only once the
 * request is through), the Explorer's search — and Fastify logs `req.url` whole in the
 * `incoming request` line, before any route, hook or check runs, and in the `Route … not found`
 * line. So the log keeps the path and each query parameter's name, and every value becomes
 * `REDACTED` — the Caddy access log's rule (deploy/caddy/Caddyfile, legacy 236), applied for every
 * route at once, so a query parameter added later is covered without anyone remembering it.
 */

const REDACTED = 'REDACTED';

/** `url` as the access log keeps it: the path whole; in the query, each parameter's name, with
 *  `=REDACTED` for its value when it has one; no fragment. */
export function loggedUrl(url: string): string {
  const cut = url.search(/[?#]/);
  if (cut === -1) return url;
  const path = url.slice(0, cut);
  if (url[cut] === '#') return path;
  const hash = url.indexOf('#', cut);
  const query = url.slice(cut + 1, hash === -1 ? undefined : hash);
  const kept = query
    .split('&')
    .map((part) => {
      const equals = part.indexOf('=');
      return equals === -1 ? part : `${part.slice(0, equals)}=${REDACTED}`;
    })
    .join('&');
  return `${path}?${kept}`;
}

/** What a log line is handed under `req`: Fastify's request (every line Fastify writes itself), or
 *  a raw Node one. */
interface LoggedRequestSource {
  readonly method?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
  readonly host?: string;
  readonly ip?: string;
  readonly socket?: { readonly remotePort?: number } | null;
}

/** The request as a log line keeps it: the fields of Fastify's own serializer
 *  (lib/logger-pino.js), with the URL as `loggedUrl` keeps it. */
export function loggedRequest(req: LoggedRequestSource): {
  method?: string;
  url?: string;
  version?: string;
  host?: string;
  remoteAddress?: string;
  remotePort?: number;
} {
  const version = req.headers?.['accept-version'];
  return {
    method: req.method,
    url: req.url === undefined ? undefined : loggedUrl(req.url),
    version: typeof version === 'string' ? version : undefined,
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/** Fastify's `logger` option with the `req` serializer above in place of its own: every line that
 *  logs `{ req }` (`incoming request`, a 5xx from the default error handler) keeps the URL as
 *  `loggedUrl` does. `false` stays off. */
export function accessLogOptions(
  logger: FastifyServerOptions['logger'],
): FastifyServerOptions['logger'] {
  if (logger === false || logger === undefined) return false;
  const options = logger === true ? {} : logger;
  return { ...options, serializers: { ...options.serializers, req: loggedRequest } };
}

/** Fastify's log lines, but `Route … not found` names the URL as `loggedUrl` does — its default
 *  writes `request.raw.url` into the message itself, where no serializer reaches. */
export class AccessLogController extends LogController {
  override routeNotFound(request: FastifyRequest): void {
    if (this.isLogDisabled(request)) return;
    request.log.info(`Route ${request.raw.method}:${loggedUrl(request.raw.url ?? '')} not found`);
  }
}
