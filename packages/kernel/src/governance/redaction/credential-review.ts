import { SECRET_FIELD_MASK, sliceKeepingPairs, storableText } from '@nexttime/shared';
import {
  HIGH_CONFIDENCE_SECRET_PATTERNS,
  type RedactSecretsOptions,
  namesASecretField,
  redactSecrets,
  scrubSecretValues,
} from './secret-values.js';

/**
 * governance/redaction/credential-review: a person confirms suspected credentials before content
 * an agent can write takes effect (maintainer decision 2026-10-09, "二次确认").
 *
 * **What is counted.** The secret-looking values in the content a decision makes take effect: an
 * ActionRequest's `params` on `approve`, a draft's content on `publish_*`. The detector is this
 * module's own `secret-values.ts` — the same patterns that scrub a Turn's live stream, its stored
 * tool calls and reply (#520), the audit copy of every call's params and a Worker's report — so
 * "suspected" means one thing everywhere; the count is that redactor's own walk (`redactSecrets`),
 * so it counts exactly what a scrub replaces, at any depth, inside a JSON string's `"apiKey": "…"`
 * pairs included. Call arguments also count every string or number under a field whose name names
 * a secret (`password`, `apiKey0`, `x-api-key`, `tokenValue` — `@nexttime/shared`'s
 * `namesASecretField`, which keeps `maxTokens` / `tokenCount` / `tokenizer` out), at any depth,
 * but a governance setting's value (`credentialMode: "shared"`, `passwordMinLength: 12` —
 * `isGovernanceSettingValue`, legacy 194): that is the rule the console masks by (`maskSecretFields`), so every `[redacted]` an approver
 * sees is a counted value. A draft does not, because a draft's field names are declarations (a
 * JSON Schema's `properties.password`), not values. Both count the literals a schema carries for a
 * secret-named property (`default`, `const`, `enum`, `examples`, `example` under
 * `properties.apiKey`, an object or array literal walked into).
 *
 * **Limits.** Over-counting is the accepted failure mode, as for the scrubs: a value that only
 * looks like a secret asks for one extra tick. An encoded secret (`base64`, split characters), or a
 * bare one inside free text no pattern knows (a CLI template's `mysql -phunter2`), is not counted —
 * pattern matching cannot tell it from other text; see `secret-values.ts`.
 *
 * **What is enforced.** Counting happens on the server at decision time, on the row or draft the
 * decision reads under its own lock or transaction — never a count the client sent. With N > 0
 * the call must carry `credentialsReviewed: true` (`CredentialReviewRequiredError` otherwise), and
 * the audit row records N with the confirmation (`credentialReviewAudit`). Nothing is rewritten:
 * replacing a value would change what runs.
 *
 * **The same rule elsewhere.** The audit copy of every capability call's params, on every channel,
 * is the content with exactly these values replaced (`redactSuspectedSecrets`, call-argument rule;
 * `application/gateway/dispatch.ts`'s `auditParams`). An observe-class Operation's params, which
 * no decision reads, are reviewed when the call is made (`reviewObserveParams`, legacy 175): a
 * value that is almost certainly a credential is refused, every other suspected value is recorded
 * in the audit row.
 */

export interface SuspectedSecretsOptions {
  /** Also count every secret value under a field whose name names a secret — for call
   *  arguments, which fill fields. Leave off for a document, which declares them. */
  readonly secretFields?: boolean;
  /** `RedactSecretsOptions.tailCheck`: false only for the scrub report's reading of a stored row
   *  without the tail check. */
  readonly tailCheck?: boolean;
}

/** At most this many paths go on the wire — the count stays exact. */
const MAX_PATHS = 20;
const MAX_SEGMENT_CHARS = 64;

/** A path segment as the console shows it. Field names come from the content (an agent's call
 *  arguments), so a name that itself looks like a secret is scrubbed and a long one cut. A path
 *  goes into jsonb, which stores no U+0000 and no half of a surrogate pair, so the cut never
 *  splits a pair (review #501 on #1452: half an emoji there lost the audit row a refused call
 *  leaves, and failed an observe call whose row records the paths, `credentialReview`). A name
 *  holding either is made storable too (`storableText`, review #493 on #1452): most calls' params
 *  are refused for them before the review runs (legacy 837, `findUnstorableText` in dispatch.ts),
 *  but not a report whose content is kept (`HANDLERS_SETTLING_UNSTORABLE_TEXT`), and not every
 *  caller's input came through a call. */
function segment(key: string): string {
  const scrubbed = storableText(scrubSecretValues(key).value);
  return scrubbed.length > MAX_SEGMENT_CHARS
    ? `${sliceKeepingPairs(scrubbed, MAX_SEGMENT_CHARS)}…`
    : scrubbed;
}

/** What the detector found: the exact count, and where (dot paths, `[i]` for array items, at most
 *  20) — the field names only, never a fragment of a value. */
export interface SuspectedSecrets {
  readonly count: number;
  readonly paths: readonly string[];
  /** Of `count`, the values the tail check hid to the end of their line, and the characters those
   *  tails hid (`Scrubbed.redactedTails`); present only when above 0. */
  readonly redactedTails?: number;
  readonly redactedTailChars?: number;
}

/** One walk of the redactor (`redactSecrets`) with `rule`, keeping where values were replaced.
 *  Every function below is this walk, so a count, its paths and a redacted copy of the same
 *  content always agree. Callers pass content already bounded by its schema (capability params, a
 *  stored draft), so the walk is unbounded. */
function detect(
  value: unknown,
  rule: Pick<RedactSecretsOptions, 'isSecretKey' | 'schemaLiterals' | 'patterns' | 'tailCheck'>,
): SuspectedSecrets & { readonly value: unknown } {
  const paths: string[] = [];
  const redacted = redactSecrets(value, {
    ...rule,
    maxNodes: Number.POSITIVE_INFINITY,
    pathKey: segment,
    onRedacted: (path) => {
      if (paths.length < MAX_PATHS && !paths.includes(path)) paths.push(path);
    },
  });
  return {
    value: redacted.value,
    count: redacted.redactedValues,
    paths,
    ...tailCountsOf(redacted),
  };
}

/** The tail counts of `found`, as an audit payload or a record carries them: only when above 0. */
export function tailCountsOf(found: {
  readonly redactedTails?: number;
  readonly redactedTailChars?: number;
}): { readonly redactedTails?: number; readonly redactedTailChars?: number } {
  return (found.redactedTails ?? 0) > 0
    ? { redactedTails: found.redactedTails, redactedTailChars: found.redactedTailChars ?? 0 }
    : {};
}

function suspectedSecretsRule(
  options: SuspectedSecretsOptions,
): Pick<RedactSecretsOptions, 'isSecretKey' | 'jsonTextFields' | 'schemaLiterals' | 'tailCheck'> {
  return {
    ...(options.secretFields === true ? { isSecretKey: namesASecretField } : {}),
    // A string that is JSON text — a gate's or a program's JSON output inside a field — read as
    // JSON text: its escaped strings decoded, and the field rule over its keys (legacy 1011) —
    // with `secretFields` or without: a value decoded is read without the name before it, so the
    // name is read as a key instead (the value patterns read `"password": "…"` in text by it).
    jsonTextFields: namesASecretField,
    schemaLiterals: true,
    ...(options.tailCheck !== undefined ? { tailCheck: options.tailCheck } : {}),
  };
}

/** The secret-looking values `value` carries, and where. It is the redactor's own walk
 *  (`redactSecrets`), so what is counted is exactly what a scrub of the same content replaces —
 *  and, with `secretFields`, every value the console masks (`maskSecretFields`, the same
 *  `namesASecretField` rule). */
export function findSuspectedSecrets(
  value: unknown,
  options: SuspectedSecretsOptions = {},
): SuspectedSecrets {
  const { value: _redacted, ...found } = detect(value, suspectedSecretsRule(options));
  return found;
}

/** `value` with every suspected secret `findSuspectedSecrets` counts (same options) replaced by
 *  `[redacted]`, its shape kept — the copy a record keeps when the original must not be: the audit
 *  copy of every capability call's params (`application/gateway/dispatch.ts`). The count and the
 *  paths are those of the same walk. */
export function redactSuspectedSecrets(
  value: unknown,
  options: SuspectedSecretsOptions = {},
): SuspectedSecrets & { readonly value: unknown } {
  return detect(value, suspectedSecretsRule(options));
}

/** `redactSuspectedSecrets` (the same rule, the same options) for a value nothing has bounded — a
 *  gate's result, as large as the gate sent it (legacy 808): only its first `maxChars` characters
 *  (keys and values, `redactSecrets`'s `maxChars`) are read, and objects and arrays up to
 *  `MAX_WALK_NODES`; past either bound the rest is cut (`…`, never in the start of a secret —
 *  `scrubbedCut`) or left out unread (`[…]`), and `omitted` says so. The redactor runs on the
 *  kernel's event loop, so a caller that keeps only a preview of the copy reads just past what it
 *  keeps, by a margin longer than any secret replaced whole (application/task/gate-observation.ts,
 *  as application/chat/tool-call-record.ts's `SECRET_MARGIN_CHARS`). */
export function redactSuspectedSecretsUpTo(
  value: unknown,
  maxChars: number,
  options: SuspectedSecretsOptions = {},
): { readonly value: unknown; readonly omitted: boolean } {
  const redacted = redactSecrets(value, { ...suspectedSecretsRule(options), maxChars });
  return { value: redacted.value, omitted: redacted.omitted };
}

/** The audit copy of caller-supplied fields an audit row carries outside its `params` — a
 *  person's approve / reject reason, a chat's old and new title, a connection request's target —
 *  under the same rule as the `params` copy (`redactSuspectedSecrets`, call-argument rule). Pass
 *  only those fields, never a whole payload: a payload's own fields (`credentialReview`,
 *  `suspectedSecretValues`) are named after secrets and would be replaced. */
export function redactedForAudit(
  fields: Record<string, unknown>,
  options: Pick<SuspectedSecretsOptions, 'tailCheck'> = {},
): Record<string, unknown> {
  return redactSuspectedSecrets(fields, { ...options, secretFields: true }).value as Record<
    string,
    unknown
  >;
}

/** Only the values that are almost certainly a credential themselves, whatever field holds them
 *  (`HIGH_CONFIDENCE_SECRET_PATTERNS`: a PEM private key, a JWT, a vendor key, a platform API key
 *  with its `ntk_` prefix, an issued-looking `Bearer` / `Authorization: token` value, a `Basic` user:password, a URL's literal password),
 *  with no field-name rule. For refusing content
 *  outright: a field's name alone (`pageToken`, `accessKeyId`) is too often an ordinary cursor or
 *  id, and the other value patterns hit ordinary query text (`|= "Authorization: failed"`,
 *  `token=expired`, `--password=$VAR`). Whatever this finds, `findSuspectedSecrets` finds too. */
export function findCredentialValues(value: unknown): SuspectedSecrets {
  const { count, paths } = detect(value, { patterns: HIGH_CONFIDENCE_SECRET_PATTERNS });
  return { count, paths };
}

/** How many secret-looking values `value` carries. */
export function countSuspectedSecrets(
  value: unknown,
  options: SuspectedSecretsOptions = {},
): number {
  return findSuspectedSecrets(value, options).count;
}

/** What a decision makes take effect, for the error message and the console's copy. */
export type CredentialReviewSubject =
  | 'action_request'
  | 'operation'
  | 'skill'
  | 'procedure'
  | 'worker_definition'
  /** S11 AA3b-2: what an admin proposal's segment writes when its target's owner applies it. */
  | 'admin_proposal_segment'
  /** S11 AA3c: what an admin proposal's platform segment writes when an administrator applies it. */
  | 'platform_segment';

/**
 * A decision whose content carries suspected credentials (N > 0), sent without
 * `credentialsReviewed: true`. Maps to HTTP 400 / WS invalid-params with
 * `code = 'credentials_review_required'` and
 * `details: { subject, suspectedSecretValues, suspectedSecretPaths }`
 * (interfaces/http/capability-route.ts, interfaces/ws/rpc.ts), so the console can show the count
 * and the confirmation even where it did not know N beforehand.
 */
export class CredentialReviewRequiredError extends Error {
  readonly code = 'credentials_review_required' as const;
  readonly details: {
    readonly subject: CredentialReviewSubject;
    readonly suspectedSecretValues: number;
    readonly suspectedSecretPaths: readonly string[];
  };
  constructor(subject: CredentialReviewSubject, id: string, found: SuspectedSecrets) {
    super(
      `${subject} ${id} carries ${found.count} suspected credential value(s) — confirm with credentialsReviewed: true`,
    );
    this.name = 'CredentialReviewRequiredError';
    this.details = {
      subject,
      suspectedSecretValues: found.count,
      suspectedSecretPaths: found.paths,
    };
  }
}

/** Throws `CredentialReviewRequiredError` when N > 0 and the caller did not confirm. */
export function assertCredentialsReviewed(
  subject: CredentialReviewSubject,
  id: string,
  found: SuspectedSecrets,
  credentialsReviewed: boolean | undefined,
): void {
  if (found.count > 0 && credentialsReviewed !== true) {
    throw new CredentialReviewRequiredError(subject, id, found);
  }
}

/** The audit payload fields of a confirmed review — empty when there was nothing to confirm, so
 *  an ordinary decision's audit row is unchanged. The actor is the audit row's own actor. With the
 *  review's `found` (an approval's), the values the tail check hid to the end of their line are
 *  counted in it too (`redactedTails`, `redactedTailChars`; only when above 0). */
export function credentialReviewAudit(
  suspectedSecretValues: number,
  found?: Pick<SuspectedSecrets, 'redactedTails' | 'redactedTailChars'>,
): Record<string, unknown> {
  return suspectedSecretValues > 0
    ? {
        credentialReview: {
          suspectedSecretValues,
          ...(found !== undefined ? tailCountsOf(found) : {}),
          confirmed: true,
        },
      }
    : {};
}

/** `publish_*`: counts a draft's suspected credentials and requires the publisher's confirmation.
 *  Only a person's call is checked (`actor` present) — internal callers publish content the
 *  kernel wrote itself (a workspace's default entry definition) and have nobody to confirm.
 *  Returns the count, for the caller's audit row. */
export function assertDraftCredentialsReviewed(
  subject: CredentialReviewSubject,
  id: string,
  content: unknown,
  actor: { readonly credentialsReviewed?: boolean } | undefined,
  options: SuspectedSecretsOptions = {},
): number {
  if (actor === undefined) return 0;
  const found = findSuspectedSecrets(content, options);
  assertCredentialsReviewed(subject, id, found, actor.credentialsReviewed);
  return found.count;
}

/**
 * S11 GO5b (review #493 on #680): free text written into a goal's durable record — a revision's
 * reason, the note given with an outcome or a finding, a goal's statement (S11 GO5c) — that
 * carries suspected credentials (`findSuspectedSecrets`, the values every read of it redacts).
 * Such text is kept as written — every read masks it (legacy 420), but the record keeps the value
 * — so it is refused and nothing is written. Over-refusing is the accepted failure mode, as for
 * the scrubs: text that only looks like a `name=value` or `Authorization: …` form is rephrased.
 * S11 GO5c: also a goal's plan, a JSON document whose values every read masks — `paths` then says
 * where (field names only, at most 20). Maps to HTTP 400 / WS invalid-params with
 * `code = 'credentials_in_text'` and `details: { field, suspectedSecretValues,
 * suspectedSecretPaths? }` — never a fragment of the text.
 */
export class TextCarriesCredentialsError extends Error {
  readonly code = 'credentials_in_text' as const;
  readonly details: {
    readonly field: string;
    readonly suspectedSecretValues: number;
    readonly suspectedSecretPaths?: readonly string[];
  };
  /** For a JSON document (`paths` given), `field` is the first place in it and `paths` every place
   *  (at most 20), all spelled from the document's own name (`plan.steps.0.input.password`). */
  constructor(field: string, suspectedSecretValues: number, paths?: readonly string[]) {
    const document = field.split('.')[0];
    super(
      paths === undefined
        ? `${field}: the text carries ${suspectedSecretValues} suspected credential value(s) (a token, key or password value, a Bearer, Authorization or name=value form) — refused, nothing was written. Say what happened without the value ("the token expired"), never the value itself.`
        : `the ${document} carries ${suspectedSecretValues} suspected credential value(s) at ${paths.join(', ')} — refused, nothing was written. A gate authenticates with the credentials configured on it, never with one written into a ${document}; leave the value out.`,
    );
    this.name = 'TextCarriesCredentialsError';
    this.details = {
      field,
      suspectedSecretValues,
      ...(paths !== undefined ? { suspectedSecretPaths: paths } : {}),
    };
  }
}

/** Throws {@link TextCarriesCredentialsError} when `text` carries a suspected credential. */
export function refuseCredentialText(field: string, text: string | undefined): void {
  if (text === undefined) return;
  const found = findSuspectedSecrets(text);
  if (found.count > 0) throw new TextCarriesCredentialsError(field, found.count);
}

/**
 * Legacy 420: text sent back still holding the mark every read puts where a suspected credential
 * stood (`SECRET_FIELD_MASK`) — a copy read from a masked surface, such as an Operation's
 * description its edit dialog opens on, saved without rewriting that part. Storing it would
 * replace what was written with the mark for good, so it is refused and nothing is written; the
 * person writes the masked part again. S11 GO5c: also a JSON document read the same way (a goal's
 * plan) — `paths` then says where. Maps to HTTP 400 / WS invalid-params with
 * `code = 'redacted_text_submitted'` and `details: { field, paths? }`.
 */
export class RedactedTextSubmittedError extends Error {
  readonly code = 'redacted_text_submitted' as const;
  readonly details: { readonly field: string; readonly paths?: readonly string[] };
  /** For a JSON document (`paths` given), `field` is the first place in it and `paths` every place
   *  (at most 20), as {@link TextCarriesCredentialsError} spells them. */
  constructor(field: string, paths?: readonly string[]) {
    super(
      `${paths === undefined ? `${field}: the text still holds` : `the ${field.split('.')[0]} still holds, at ${paths.join(', ')},`} ${SECRET_FIELD_MASK}, the mark a read puts where a suspected credential stood — the original there was masked and is never filled back in. Write that part again, without the credential; nothing was written.`,
    );
    this.name = 'RedactedTextSubmittedError';
    this.details = { field, ...(paths !== undefined ? { paths } : {}) };
  }
}

/** Throws {@link RedactedTextSubmittedError} when `text` holds the mask a read shows. */
export function refuseRedactedText(field: string, text: string | undefined): void {
  if (text?.includes(SECRET_FIELD_MASK) === true) throw new RedactedTextSubmittedError(field);
}

/** S11 GO5c: where a JSON document holds the mask a read shows — every string in `value`, keys
 *  included, at any depth (dot paths, `[i]` for array items, the first 20 places); empty when it
 *  holds none. */
export function redactedPathsIn(value: unknown): readonly string[] {
  return redactedValuesIn(value).paths;
}

/** Legacy 1215: {@link redactedPathsIn} with the exact count, as `findSuspectedSecrets` gives them
 *  — for an audit row that says what a value carries, never the value. */
export function redactedValuesIn(value: unknown): Pick<SuspectedSecrets, 'count' | 'paths'> {
  let count = 0;
  const paths: string[] = [];
  const found = (path: string): void => {
    count += 1;
    if (paths.length < MAX_PATHS) paths.push(path);
  };
  const visit = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      if (node.includes(SECRET_FIELD_MASK)) found(path || '(the value)');
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    for (const [key, inner] of Object.entries(node as Record<string, unknown>)) {
      const at = path === '' ? segment(key) : `${path}.${segment(key)}`;
      if (key.includes(SECRET_FIELD_MASK)) found(at);
      visit(inner, at);
    }
  };
  visit(value, '');
  return { count, paths };
}

/**
 * An observe-class Operation's params carrying a value that is almost certainly a credential,
 * whatever field holds it (`findCredentialValues`: a PEM private key, a JWT, a vendor key, a
 * platform API key with its `ntk_` prefix, an issued-looking `Bearer` or `Authorization: token` value, a `Basic` user:password, a URL's
 * literal password). Refused before anything reaches the gate: an observation runs with no
 * approval (design doc §11 "观察免审"), so nobody would see a credential an agent was talked into
 * sending. A gate authenticates with the credentials configured on it, never with one in a call's
 * params — and the `http` gate itself refuses a param mapped to an authentication header, whatever
 * its value (`@nexttime/gatekeeper-base`'s `GateOwnedParamRefusedError`). Maps to HTTP 400 / WS
 * invalid-params with
 * `code = 'credentials_in_observe_params'` and `details: { suspectedSecretValues,
 * suspectedSecretPaths }` — paths within the Operation's params, never a fragment of a value.
 */
export class ObserveParamsCarryCredentialsError extends Error {
  readonly code = 'credentials_in_observe_params' as const;
  /** The Operation called — its refused-call audit row names it (`dispatch.ts`'s
   *  `auditPlatformGateRefusal`). */
  readonly operationName: string;
  readonly details: {
    readonly suspectedSecretValues: number;
    readonly suspectedSecretPaths: readonly string[];
  };
  constructor(gateName: string, operation: string, found: SuspectedSecrets) {
    const where = found.paths.length > 0 ? ` (at ${found.paths.join(', ')})` : '';
    super(
      `${gateName}.${operation}: the params carry ${found.count} credential value(s)${where} (a JWT, a vendor API key, a private key, a literal Bearer or Authorization token, a Basic user:password or a URL's password) — refused, nothing was sent to the gate. Do not pass credentials as Operation params: the gate authenticates with the credentials configured on it. Text that only mentions one is fine (an Authorization header name, token=expired, a $VAR placeholder).`,
    );
    this.name = 'ObserveParamsCarryCredentialsError';
    this.operationName = operation;
    this.details = { suspectedSecretValues: found.count, suspectedSecretPaths: found.paths };
  }
}

/**
 * The credential review of an observe-class Operation's params (legacy 175), run by both ways in
 * — `observe_operation` and `request_action`'s observe branch, through `request-action-handler.ts`'s
 * `runObserve` — before anything else, on every channel (the rule is about the content):
 *   - a value that is almost certainly a credential whatever holds it is refused
 *     (`findCredentialValues`, `ObserveParamsCarryCredentialsError`);
 *   - every other suspected value passes, and the audit row records how many and where
 *     (`findSuspectedSecrets`, call-argument rule): one under a secret-named field (`pageToken`,
 *     `nextPageToken`, `secretName`, `accessKeyId` — as often an ordinary cursor or resource id),
 *     and one only the text patterns hit — observe params are mostly query text, where
 *     `|= "Authorization: failed"`, `level=error token=expired`, `Authorization: Bearer $TOKEN`
 *     and `--password=$MYSQL_PWD` are searches and placeholders, not credentials.
 * Returns the audit payload fields: `credentialReview: { suspectedSecretValues,
 * suspectedSecretPaths }` (count and paths within the params, the same as an ActionRequest's), or
 * nothing when no value is suspect. Unlike an approval's `credentialReview`, it has no
 * `confirmed`: an observation asks nobody.
 */
export function reviewObserveParams(
  gateName: string,
  operation: string,
  params: unknown,
): Record<string, unknown> {
  const refused = findCredentialValues(params);
  if (refused.count > 0) {
    throw new ObserveParamsCarryCredentialsError(gateName, operation, refused);
  }
  const found = findSuspectedSecrets(params, { secretFields: true });
  return found.count > 0
    ? {
        credentialReview: {
          suspectedSecretValues: found.count,
          suspectedSecretPaths: found.paths,
        },
      }
    : {};
}
