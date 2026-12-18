import { isGateCredentialMode } from './enums.js';

/**
 * secret-field-name: the one rule for "this field holds a secret, whatever its value looks like".
 *
 * Three places ask that question about the same content and must answer it the same way
 * (maintainer decision 2026-10-09, "二次确认"): the kernel's scrubs (a Turn's tool calls, a JSON
 * pair inside text), the kernel's suspected-credential count that gates approve / publish, and the
 * console's display masking. The console hides a field's value only where the kernel counts it,
 * so every `[redacted]` a person sees on an approval is one the kernel asked them to confirm.
 *
 * **The field rule.** A field whose name names a secret holds a secret in every string or number
 * inside it (an object or array under it included); a boolean, `null` or a blank string is not one
 * (`passwordRequired: true` shows). `isSecretFieldValue`.
 *
 * **The name rule** (`namesASecretField`), on the name as written (`apiKey0`, `api_key_2`,
 * `x-api-key`, `PGPASSWORD`, `client.secret`):
 *   - anywhere in it, case-insensitive: `password`, `passwd`, `passphrase`, `secret`,
 *     `credential`, `authorization` / `authorisation`, `api key`, `private key`, `access key`
 *     (with or without `_` / `-`) — words no ordinary field name contains;
 *   - a word ending in `token` or `tokens` (`token`, `accessToken`, `GITHUB_TOKEN`,
 *     `refreshtoken`, `tokenValue`, `apiTokens`), but not a count of them: `tokenizer`,
 *     `maxTokens`, `max_token`, `tokenCount`, `token_limit`, `inputTokens`, `total_tokens` stay;
 *   - `cookie` or `bearer` as the last word (`Cookie`, `set-cookie` — `cookieConsent` stays);
 *   - `handle` alone, or `capability handle` (a field named after a Handle carries one).
 * Over-matching is the accepted failure mode: a field that only sounds secret is hidden and asks
 * for one extra tick (`secretary`, `accessKeyId`). Under-matching is the failure to avoid, which is
 * why the strong words match inside a word (`dbpassword`).
 *
 * **Governance settings** (`isGovernanceSettingValue`, legacy 194): three fields of the platform's
 * own params are named after a secret but set how credentials are handled, and an audit that hides
 * them cannot say what was set. Each shows only while its value is one the platform's schema can
 * give it — `credentialKind` / `credentialMode` one of the gate credential modes (`shared`,
 * `connected_account`, public words), `passwordMinLength` a whole number — so nothing a person
 * could have typed as a secret is shown: `credentialMode: "hunter2"` is hidden as before, and so is
 * any value under a field already secret (`credentials.credentialMode`). The name rule itself is
 * unchanged, so text that quotes such a pair (`"credentialMode": "shared"`) is still read by name.
 *
 * Linear in the name: one regex without nested quantifiers, and a single pass to split words.
 */

/** Matched anywhere in a name. */
const SECRET_WORD =
  /password|passwd|passphrase|secret|credential|authori[sz]ation|api[_-]?key|private[_-]?key|access[_-]?key/i;

/** A word before `token` that makes it a count (`max_token`, `inputToken`). */
const TOKEN_COUNT_BEFORE = new Set([
  'max',
  'min',
  'num',
  'total',
  'input',
  'output',
  'prompt',
  'completion',
  'cached',
  'reasoning',
  'per',
]);
/** A word after `token` that makes it a count or a property of one (`tokenCount`, `token_type`). */
const TOKEN_COUNT_AFTER = new Set([
  'count',
  'counts',
  'limit',
  'limits',
  'usage',
  'budget',
  'budgets',
  'length',
  'len',
  'size',
  'type',
  'estimate',
  'total',
  'index',
]);

/** Names longer than this are judged on their first this-many characters. */
export const SECRET_FIELD_NAME_JUDGED_CHARS = 256;
const MAX_NAME_CHARS = SECRET_FIELD_NAME_JUDGED_CHARS;

/** `apiKey0` → `api key`, `X-Api-Key` → `x api key`, `GITHUB_TOKEN` → `github token`,
 *  `HTTPHeader` → `http header`: lower-case words, split at case changes and at anything that is
 *  not a letter (digits included). */
function words(name: string): string[] {
  const out: string[] = [];
  let word = '';
  for (let i = 0; i < name.length; i += 1) {
    const char = name.charAt(i);
    const lower = char.toLowerCase();
    const upper = char.toUpperCase();
    if (lower === upper) {
      // Not a letter: a separator.
      if (word !== '') out.push(word);
      word = '';
      continue;
    }
    const isUpper = char === upper;
    if (isUpper && word !== '') {
      const prev = name.charAt(i - 1);
      const next = name.charAt(i + 1);
      const prevLower = prev !== prev.toUpperCase();
      const nextLower = next !== '' && next !== next.toUpperCase();
      // `apiKey` splits before `K`; `HTTPHeader` splits before the `H` that starts `Header`.
      if (prevLower || nextLower) {
        out.push(word);
        word = '';
      }
    }
    word += lower;
  }
  if (word !== '') out.push(word);
  return out;
}

/** Whether a field named `name` holds a secret — the rule in this module's doc comment. */
export function namesASecretField(name: string): boolean {
  const judged = name.length > MAX_NAME_CHARS ? name.slice(0, MAX_NAME_CHARS) : name;
  if (SECRET_WORD.test(judged)) return true;
  const split = words(judged);
  const last = split.length - 1;
  for (let i = 0; i <= last; i += 1) {
    const word = split[i] as string;
    if (word.endsWith('token') || word.endsWith('tokens')) {
      const before = i > 0 ? (split[i - 1] as string) : '';
      const after = i < last ? (split[i + 1] as string) : '';
      if (!TOKEN_COUNT_BEFORE.has(before) && !TOKEN_COUNT_AFTER.has(after)) return true;
    }
  }
  const lastWord = split[last];
  if (lastWord === 'cookie' || lastWord === 'bearer') return true;
  if (split.length === 1 && lastWord === 'handle') return true;
  return lastWord === 'handle' && split[last - 1] === 'capability';
}

/** The fields `isGovernanceSettingValue` shows, and the values each one shows. */
const GOVERNANCE_SETTINGS: ReadonlyMap<string, (value: unknown) => boolean> = new Map([
  // `create_connection`'s and an instance's (`create_gate_instance`, an admin proposal's item).
  ['credentialKind', isGateCredentialMode],
  ['credentialMode', isGateCredentialMode],
  // `update_platform_settings`'s: a count of characters.
  ['passwordMinLength', (value) => Number.isSafeInteger(value) && (value as number) >= 0],
]);

/**
 * Whether the field `name`, holding `value` and not inside a secret-named field, is one of the
 * governance settings this module's doc comment names, with a value that setting can take — shown
 * by every walk that otherwise hides what a secret-named field holds (`maskSecretFields`,
 * `secretFieldLiterals`, the kernel's redactor and its count), so the console still hides only
 * what the kernel counts. Exact names, as the platform's schemas spell them.
 */
export function isGovernanceSettingValue(name: string, value: unknown): boolean {
  return GOVERNANCE_SETTINGS.get(name)?.(value) === true;
}

/** Whether `value`, found under a secret-named field, is a secret value: a non-blank string or a
 *  finite number. Objects and arrays are walked into; the rest is shown. */
export function isSecretFieldValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  return typeof value === 'number' && Number.isFinite(value);
}

export const SECRET_FIELD_MASK = '[redacted]';

/**
 * `value` with the secret value under every secret-named field replaced by `[redacted]` — the
 * console's display mask. Keeps the shape (an object under `credentials` stays an object, its
 * strings and numbers hidden) and walks into nothing it does not keep. The kernel's count
 * (`findSuspectedSecrets` with `secretFields`) counts every value this hides, at the same path.
 * Values that only look like a secret, under an ordinary name, are left to the kernel's scrubs.
 */
export function maskSecretFields(value: unknown, underSecretField = false): unknown {
  if (Array.isArray(value)) return value.map((item) => maskSecretFields(item, underSecretField));
  if (value !== null && typeof value === 'object') {
    // `Object.fromEntries` defines each key as an own property; assigning `out[key]` would turn a
    // `"__proto__"` key into a prototype swap instead of a field.
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, inner]) => [
        key,
        maskSecretFields(
          inner,
          underSecretField || (namesASecretField(key) && !isGovernanceSettingValue(key, inner)),
        ),
      ]),
    );
  }
  return underSecretField && isSecretFieldValue(value) ? SECRET_FIELD_MASK : value;
}

/** A secret value shorter than this is not hidden as a literal: a 1–3 character value (`0`, `on`)
 *  would hide ordinary text wherever it appears. The kernel's value patterns still run. */
export const MIN_SECRET_LITERAL_CHARS = 4;
/** At most this many literals are collected, and none longer than `MAX_SECRET_LITERAL_CHARS` —
 *  longer ones (a PEM key) are what the kernel's value patterns find on their own. */
export const MAX_SECRET_LITERALS = 64;
export const MAX_SECRET_LITERAL_CHARS = 4_096;
/** Objects and arrays `secretFieldLiterals` visits before it stops. */
export const SECRET_LITERAL_WALK_NODES = 5_000;

/** Where a value's collected literals are (`secretFieldLiteralSites`): for every object or array on
 *  the way from the value to a collected literal, the keys (an array's indices) of its children
 *  on that way — the literal's own key included. */
export type SecretLiteralSites = ReadonlyMap<object, ReadonlySet<string | number>>;

interface LiteralWalkEntry {
  readonly value: unknown;
  readonly secret: boolean;
  /** The entry of the object or array this one is a child of (only when sites are kept). */
  readonly parent: LiteralWalkEntry | undefined;
  readonly key: string | number | undefined;
}

function markSite(sites: Map<object, Set<string | number>>, leaf: LiteralWalkEntry): void {
  let child = leaf;
  while (child.parent !== undefined) {
    const parent = child.parent;
    const container = parent.value as object;
    let keys = sites.get(container);
    if (keys === undefined) {
      keys = new Set();
      sites.set(container, keys);
    }
    // The way up from here is marked already.
    if (keys.has(child.key as string | number)) return;
    keys.add(child.key as string | number);
    child = parent;
  }
}

function walkSecretFieldLiterals(
  value: unknown,
  isSecretKey: (key: string) => boolean,
  sites: Map<object, Set<string | number>> | undefined,
): string[] {
  const found = new Set<string>();
  const stack: LiteralWalkEntry[] = [{ value, secret: false, parent: undefined, key: undefined }];
  let nodes = SECRET_LITERAL_WALK_NODES;
  while (stack.length > 0 && found.size < MAX_SECRET_LITERALS) {
    const next = stack.pop() as LiteralWalkEntry;
    const current = next.value;
    if (next.secret && isSecretFieldValue(current)) {
      const text = String(current);
      if (
        text.length >= MIN_SECRET_LITERAL_CHARS &&
        text.length <= MAX_SECRET_LITERAL_CHARS &&
        !found.has(text)
      ) {
        found.add(text);
        if (sites !== undefined) markSite(sites, next);
      }
      continue;
    }
    if (current === null || typeof current !== 'object') continue;
    nodes -= 1;
    if (nodes < 0) break;
    const parent = sites === undefined ? undefined : next;
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        stack.push({ value: current[index], secret: next.secret, parent, key: index });
      }
    } else {
      for (const [key, inner] of Object.entries(current as Record<string, unknown>)) {
        stack.push({
          value: inner,
          secret: next.secret || (isSecretKey(key) && !isGovernanceSettingValue(key, inner)),
          parent,
          key,
        });
      }
    }
  }
  return [...found].sort((a, b) => b.length - a.length);
}

/**
 * The secret values `value` holds under a key `isSecretKey` names — every string or number at any
 * depth below one (`isSecretFieldValue`), as text, longest first; a governance setting's value is
 * not one (`isGovernanceSettingValue`). These are the values the field
 * rule hides in a structured copy; text that *quotes* them — a gate's error, a URL or command a
 * gate rendered from the params, a tool result that repeats an argument — must hide them too, as
 * literals (the kernel's `scrubSecretLiterals`): no pattern can tell `mysql -phunter2`'s password
 * from any other word. Walks at most `SECRET_LITERAL_WALK_NODES` objects and arrays, with an
 * explicit stack — last child first, so values are met in the reverse of their written order —
 * and stops at `MAX_SECRET_LITERALS`.
 *
 * The kernel's one walk (it lived in its substrate/redaction until legacy 155): worker mode runs it
 * too, on a call's whole arguments, to send the kernel every value it collects from them
 * (`boundToolCallArgs`).
 */
export function secretFieldLiterals(
  value: unknown,
  isSecretKey: (key: string) => boolean,
): string[] {
  return walkSecretFieldLiterals(value, isSecretKey, undefined);
}

/** `secretFieldLiterals`, with where each literal it collects was first met (`SecretLiteralSites`):
 *  the walk is the same one, so these are exactly the values it collects. */
export function secretFieldLiteralSites(
  value: unknown,
  isSecretKey: (key: string) => boolean,
): { readonly literals: string[]; readonly sites: SecretLiteralSites } {
  const sites = new Map<object, Set<string | number>>();
  const literals = walkSecretFieldLiterals(value, isSecretKey, sites);
  return { literals, sites };
}
