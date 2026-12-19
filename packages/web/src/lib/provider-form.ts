import type {
  LlmProviderApiKindWire,
  LlmProviderAuthHeaderWire,
  LlmProviderModelCostWire,
  LlmProviderTestResultWire,
} from '@nexttime/shared';
import { isHeaderSafeProviderKey } from '@nexttime/shared';
import type { Translate } from './i18n.js';

/**
 * lib/provider-form: the pure input handling behind 「新增 / 编辑 LLM 供应商」
 * (`components/platform/providers/ProviderForm.tsx`). The rules the proxy enforces stay exactly as
 * they are (`@nexttime/shared` wire/llm-admin.ts, re-validated by llm-proxy on every write); this
 * module only turns what an administrator naturally types or pastes into a value that already
 * satisfies them, says precisely what is still wrong when it cannot, and explains a test outcome
 * in words instead of an HTTP status line.
 */

/** Same rules as `@nexttime/shared` (`LLM_PROVIDER_ID_PATTERN`, `LLM_PROVIDER_RESERVED_IDS`,
 *  `LlmProviderApiKeyEnvWireSchema`) — the web package imports shared types only, so the two
 *  regexes are restated here; the proxy re-validates on every write. */
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const RESERVED_PROVIDER_IDS: ReadonlySet<string> = new Set(['admin', 'healthz', 'internal']);
export const API_KEY_ENV_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;

export interface ProviderPreset {
  readonly key: string;
  /** Becomes the provider id unless the administrator types their own. Where pi has a built-in
   *  provider for the vendor this is pi's own provider name: the agent's models.json names the
   *  provider by this id and points `baseUrl` at llm-proxy, so the id is all pi's OpenAI-compat
   *  vendor detection (`max_tokens` field, thinking-parameter format, `store`) has to go on.
   *  platform-extension `pi-provider-ids.test.ts` checks them against the pinned pi. */
  readonly id: string;
  readonly displayName: string;
  readonly api: LlmProviderApiKindWire;
  /** The bare origin (plus a fixed path prefix where the vendor needs one) — the proxy appends
   *  `/v1/…` itself (llm-proxy config.ts `upstream_base_url`). */
  readonly upstreamBaseUrl: string;
  readonly apiKeyEnv: string;
  /** Where the administrator gets a key — shown next to the key field. */
  readonly keyHint: string;
  /** Offered only when the provider's model list cannot be fetched (a relay without
   *  `/v1/models`, a list error): common model ids for the vendor, shown as "未核验" until
   *  「验证所选模型」 has run against them with the administrator's own key. */
  readonly suggestedModels: readonly string[];
}

/**
 * Vendors whose public endpoint fits the proxy's `<base>/v1/<endpoint>` rule as-is. Deliberately
 * not here: Google Gemini's OpenAI-compatible endpoint (`/v1beta/openai/chat/completions`) and
 * Zhipu (`/api/paas/v4/…`), whose paths have no `/v1/<endpoint>` suffix the proxy could append —
 * reach those through a relay that does (OpenRouter, a self-hosted one-api, …).
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    key: 'anthropic',
    id: 'anthropic',
    displayName: 'Anthropic',
    api: 'anthropic-messages',
    upstreamBaseUrl: 'https://api.anthropic.com',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    keyHint: 'console.anthropic.com → API Keys',
    suggestedModels: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
  },
  {
    key: 'openai',
    id: 'openai',
    displayName: 'OpenAI',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://api.openai.com',
    apiKeyEnv: 'OPENAI_API_KEY',
    keyHint: 'platform.openai.com → API keys',
    suggestedModels: ['gpt-4.1', 'gpt-4.1-mini', 'o4-mini'],
  },
  {
    key: 'deepseek',
    id: 'deepseek',
    displayName: 'DeepSeek',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://api.deepseek.com',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    keyHint: 'platform.deepseek.com → API keys',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    key: 'openrouter',
    id: 'openrouter',
    displayName: 'OpenRouter',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://openrouter.ai/api',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    keyHint: 'openrouter.ai → Keys',
    suggestedModels: [],
  },
  {
    key: 'moonshot',
    id: 'moonshotai-cn',
    displayName: 'Moonshot (Kimi)',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://api.moonshot.cn',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    keyHint: 'platform.moonshot.cn → API Key',
    suggestedModels: ['kimi-k2-turbo-preview', 'moonshot-v1-32k'],
  },
  {
    key: 'dashscope',
    id: 'dashscope',
    displayName: '通义千问 (DashScope)',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    keyHint: 'bailian.console.aliyun.com → API-KEY',
    suggestedModels: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
  },
  {
    key: 'siliconflow',
    id: 'siliconflow',
    displayName: 'SiliconFlow',
    api: 'openai-completions',
    upstreamBaseUrl: 'https://api.siliconflow.cn',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
    keyHint: 'cloud.siliconflow.cn → API 密钥',
    suggestedModels: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen3-32B'],
  },
];

/** The preset whose upstream host `baseUrl` points at, if any — so an edited provider, or one
 *  whose URL was typed rather than picked, still gets the vendor's suggestions. */
export function presetForBaseUrl(baseUrl: string): ProviderPreset | undefined {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return PROVIDER_PRESETS.find((p) => new URL(p.upstreamBaseUrl).hostname === host);
  } catch {
    return undefined;
  }
}

/** The auth header each api kind's own SDK uses — the proxy sends the real key in it. */
export function defaultAuthHeader(api: LlmProviderApiKindWire): LlmProviderAuthHeaderWire {
  return api === 'anthropic-messages' ? 'x-api-key' : 'authorization';
}

/** A provider id from free text: lower-cased, separators to `-`, anything else dropped, trimmed
 *  to 63 chars. Returns `''` when nothing usable is left (e.g. an all-Chinese name). */
export function slugifyProviderId(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_.:/]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 63)
    .replace(/-+$/, '');
}

/** A fallback id from the base URL's host: `api.deepseek.com` → `deepseek`. */
export function providerIdFromUrl(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    // A preset vendor's host gets the preset id (pi's provider name — see `ProviderPreset.id`).
    const preset = PROVIDER_PRESETS.find((p) => new URL(p.upstreamBaseUrl).hostname === host);
    if (preset) return preset.id;
    const labels = host.split('.').filter((label) => !['api', 'www', 'openai'].includes(label));
    const core = labels.length >= 2 ? labels[labels.length - 2] : labels[0];
    return slugifyProviderId(core ?? '');
  } catch {
    return '';
  }
}

export function providerIdProblem(id: string, t: Translate): string | null {
  if (id.length === 0) return t('需要一个 ID', 'An id is required');
  if (RESERVED_PROVIDER_IDS.has(id)) {
    return t(`「${id}」是代理自身路由的保留名，换一个`, `"${id}" is reserved by the proxy`);
  }
  if (!PROVIDER_ID_PATTERN.test(id)) {
    return t(
      '只能用小写字母、数字和连字符，且以字母或数字开头（最长 63 个字符）',
      'Lowercase letters, digits and hyphens, starting with a letter or digit (63 max)',
    );
  }
  return null;
}

const ENDPOINT_SUFFIXES = [
  '/v1/chat/completions',
  '/v1/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1/models',
  '/chat/completions',
  '/v1',
];

export interface NormalizedBaseUrl {
  readonly value: string;
  /** What was stripped or added, for the one-line note under the field. */
  readonly changed: 'none' | 'scheme-added' | 'suffix-stripped' | 'both';
}

/** Turns a pasted endpoint into the bare base the proxy wants: adds `https://` when there is no
 *  scheme, drops a query/fragment, trailing slashes and a trailing `/v1` or full endpoint path
 *  (`/v1/chat/completions`, `/v1/messages`, …) — the proxy appends those itself. */
export function normalizeBaseUrl(raw: string): NormalizedBaseUrl {
  let value = raw.trim();
  if (value.length === 0) return { value, changed: 'none' };
  let schemeAdded = false;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    value = `https://${value}`;
    schemeAdded = true;
  }
  const endpoint = withoutEndpointPath(value.replace(/[?#].*$/, '').replace(/\/+$/, ''));
  value = endpoint.value;
  const stripped = endpoint.stripped;
  return {
    value,
    changed:
      schemeAdded && stripped
        ? 'both'
        : schemeAdded
          ? 'scheme-added'
          : stripped
            ? 'suffix-stripped'
            : 'none',
  };
}

/** `value` without a trailing `/v1` or full endpoint path the proxy appends itself (`/v1/models`,
 *  `/v1/chat/completions`, …) and the slashes before it — a relay's own prefix (`/api/openai`)
 *  stays. */
function withoutEndpointPath(value: string): {
  readonly value: string;
  readonly stripped: boolean;
} {
  let rest = value;
  let stripped = false;
  for (;;) {
    const lower = rest.toLowerCase();
    const suffix = ENDPOINT_SUFFIXES.find((s) => lower.endsWith(s));
    if (!suffix) break;
    rest = rest.slice(0, rest.length - suffix.length).replace(/\/+$/, '');
    stripped = true;
  }
  return { value: rest, stripped };
}

export function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname !== '';
  } catch {
    return false;
  }
}

/** A guess at the api kind from the base URL's host — only used while the administrator has not
 *  picked one themselves. */
export function guessApiKind(url: string): LlmProviderApiKindWire | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com')) {
      return 'anthropic-messages';
    }
    return null;
  } catch {
    return null;
  }
}

/** Case-sensitive on purpose: vendors issue these prefixes exactly so (`sk-…`, `AIza…`), while an
 *  env var name that merely starts with `SK_` is upper-case. */
const SECRET_PREFIXES = /^(sk-|sk_|gsk_|xai-|AIza|pk-|ghp_|github_pat_|hf_)/;

/** Whether a value typed into the env-var-name field is far more likely the key itself: a known
 *  key prefix on a key-length value, or a long run that mixes lower-case letters and digits (an
 *  env var name is conventionally upper-case words). */
export function looksLikeSecret(raw: string): boolean {
  const value = raw.trim();
  if (value.length < 20) return false;
  if (SECRET_PREFIXES.test(value)) return true;
  return value.length >= 30 && /[a-z]/.test(value) && /\d/.test(value) && !/\s/.test(value);
}

export interface NormalizedEnvName {
  readonly value: string;
  /** `secret`: the input looked like a key, not a name (`value` is then `''`). */
  readonly note: 'none' | 'normalized' | 'value-dropped' | 'secret';
}

/**
 * What an administrator types for an env var name, as the proxy's `^[A-Z][A-Z0-9_]*$` rule wants
 * it: `export NAME=…` / `NAME=…` keep only `NAME` (and never the value), `$NAME` / `${NAME}` lose
 * the sigil, letters are upper-cased, and `-`, `.`, spaces and other separators become `_`.
 * A key pasted into this field is reported as `secret` rather than kept.
 */
export function normalizeEnvName(raw: string): NormalizedEnvName {
  let value = raw.trim();
  if (value.length === 0) return { value: '', note: 'none' };
  value = value.replace(/^export\s+/i, '');
  let valueDropped = false;
  const eq = value.indexOf('=');
  if (eq >= 0) {
    valueDropped = value.slice(eq + 1).trim().length > 0;
    value = value.slice(0, eq).trim();
  }
  if (looksLikeSecret(value)) return { value: '', note: 'secret' };
  value = value.replace(/^\$\{?/, '').replace(/\}$/, '');
  const normalized = value
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 128);
  return {
    value: normalized,
    note: valueDropped ? 'value-dropped' : normalized !== raw.trim() ? 'normalized' : 'none',
  };
}

export function envNameProblem(value: string, t: Translate): string | null {
  if (value.length === 0) return null;
  if (!API_KEY_ENV_PATTERN.test(value)) {
    return t(
      '变量名要以字母开头，像 DEEPSEEK_API_KEY 这样',
      'The name must start with a letter, e.g. DEEPSEEK_API_KEY',
    );
  }
  return null;
}

/** A typed key the proxy would refuse (`isHeaderSafeProviderKey`, shared): an inner space, a line
 *  break or a full-width character — almost always picked up while copying. Never echoes the key. */
export function providerKeyProblem(value: string, t: Translate): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || isHeaderSafeProviderKey(trimmed)) return null;
  return t(
    '密钥里有空格、换行或全角等非 ASCII 字符，通常是复制时带进来的——重新复制粘贴一次',
    'The key contains a space, line break or non-ASCII character, usually picked up while copying — paste it again',
  );
}

export type TestVerdict = 'ok' | 'chat-only' | 'failed';

export function testVerdict(result: LlmProviderTestResultWire): TestVerdict {
  if (result.completion === 'ok' && result.toolCall === 'ok') return 'ok';
  if (result.completion === 'ok') return 'chat-only';
  return 'failed';
}

/** The upstream HTTP status inside a test/discovery error string (`HTTP 401: …`), if any. */
export function upstreamStatus(error: string | null): number | null {
  if (!error) return null;
  const match = /HTTP (\d{3})/.exec(error);
  return match ? Number(match[1]) : null;
}

/** A redirect llm-proxy did not follow (legacy 221, #1344): `… responded 301, a redirect to
 *  "https://…/v1/models". llm-proxy does not follow redirects …` — its status, and where it
 *  pointed as llm-proxy shows it (a path on the same origin, else another origin and its path;
 *  `null` when the answer named nowhere, or nothing readable). */
interface UpstreamRedirect {
  readonly status: number;
  readonly target: string | null;
}

/** llm-proxy's own sentence, from the start of the error (review #501 on #1363): its label (`GET
 *  /v1/models`, `POST /v1/messages`, `upstream`) leads every message it builds, so an upstream's
 *  own error text (`HTTP 400: … responded 301, a redirect to …`) that merely quotes the words is
 *  never read as a redirect, and never pushes out the 401 / 429 explanation it deserves. */
const UPSTREAM_REDIRECT_PATTERN =
  /^(?:upstream|[A-Z]+ \/\S*) responded (3\d\d), a redirect to ("(?:[^"\\]|\\.)*"|nowhere \(no Location header\)|an unparseable Location header)\. llm-proxy does not follow redirects/;

function upstreamRedirectOf(error: string): UpstreamRedirect | null {
  const match = UPSTREAM_REDIRECT_PATTERN.exec(error);
  if (!match) return null;
  const where = match[2] ?? '';
  let target: string | null = null;
  if (where.startsWith('"')) {
    try {
      target = JSON.parse(where) as string;
    } catch {
      target = null;
    }
  }
  // Only a path or an http(s) address is somewhere a Base URL could point; anything else
  // (`javascript:`, `data:`, which llm-proxy shows as `null…`) names no usable address.
  if (target !== null && !target.startsWith('/') && !/^https?:\/\//i.test(target)) target = null;
  return { status: Number(match[1]), target };
}

/** A sign-in page, by its path: a relay asking to sign in, or refusing the key, sends there. */
const SIGN_IN_PATH = /(?:^|[/._-])(?:log-?in|sign-?in|oauth2?|auth|authorize|sso)(?:[/._-]|$)/i;

function looksLikeSignIn(target: string): boolean {
  try {
    return SIGN_IN_PATH.test(new URL(target).pathname);
  } catch {
    return false;
  }
}

/** Legacy 795: what a redirect means for the provider's Base URL. llm-proxy never follows one —
 *  the provider key would go along to wherever it points — so the fix is the address itself. */
function explainUpstreamRedirect(redirect: UpstreamRedirect, t: Translate): string {
  const { status, target } = redirect;
  if (target === null) {
    return t(
      `上游返回 ${status} 重定向，却没有说转到哪里：检查 Base URL 是否写对。`,
      `The upstream answered ${status}, a redirect that names no readable address — check the Base URL.`,
    );
  }
  const why = t(
    'llm-proxy 不会跟着重定向走，否则密钥会被一起发到那个地址。',
    'llm-proxy does not follow redirects, since the provider key would go along to that address.',
  );
  if (target.startsWith('/')) {
    // UX acceptance of #1363 (P2): the path the Base URL should carry is the target without the
    // endpoint path llm-proxy appends — said outright, a missing prefix included.
    const path = withoutEndpointPath(target.replace(/\/+$/, ''));
    const fix = !path.stripped
      ? t(
          '这个路径不像接口地址，可能是上游的说明页或登录页：对照上游的文档核对 Base URL。',
          'That path does not look like an API endpoint — it may be the upstream’s own page or a sign-in: check the Base URL against the upstream’s documentation.',
        )
      : path.value.includes('***')
        ? t(
            '去掉末尾 /v1/… 接口路径后的部分就是 Base URL 该带的路径。',
            'What is left once the trailing /v1/… endpoint path is gone is the path the Base URL should carry.',
          )
        : path.value === ''
          ? t(
              'Base URL 不该带路径：只留站点地址（协议加主机名）。',
              'The Base URL should carry no path: keep only the site address (scheme and host).',
            )
          : t(
              `把 Base URL 的路径改成 ${path.value}（站点地址加上 ${path.value}）。`,
              `Set the Base URL’s path to ${path.value} (the site address followed by ${path.value}).`,
            );
    return t(
      `上游返回 ${status} 重定向，转到同一站点的 ${target}。${why}多半是 Base URL 的路径不对（多了或少了前缀、末尾的 /，或多写了 /v1）。${fix}`,
      `The upstream answered ${status}, a redirect to ${target} on the same site. ${why} The Base URL’s path is most likely off (a prefix too many or too few, a trailing /, or an extra /v1). ${fix}`,
    );
  }
  // Review #501 on #1363: a sign-in page is never a Base URL — the key would go to its host.
  if (looksLikeSignIn(target)) {
    return t(
      `上游返回 ${status} 重定向，转到 ${target}，看起来是登录页。${why}这说明中转要求先登录，或者不接受这个密钥：不要把这个地址填进 Base URL，去中转那边检查账号和密钥。`,
      `The upstream answered ${status}, a redirect to ${target}, which looks like a sign-in page. ${why} The relay wants a sign-in first or does not accept this key: do not put that address in the Base URL — check the account and the key with the relay.`,
    );
  }
  // The new address keeps any path prefix a relay serves under (`/api/openai`); only the
  // endpoint path llm-proxy appends itself (`/v1/models`, …) goes. A path llm-proxy masked
  // (`***`) is not something to paste, so then the rule alone is said.
  // Review #501 on #1363: only a target that ended in such an endpoint path names a Base URL —
  // a host's root, a sign-in path the pattern above misses, or a cut-off target names none.
  const normalized = normalizeBaseUrl(target);
  const base = normalized.value;
  // A target llm-proxy masked or cut off may still have ended in an endpoint path: the rule
  // stands, with no address to paste.
  const unreadable = base.includes('***') || target.endsWith('…');
  // UX acceptance of #1363 (P3): a target that plainly does not end in one is no Base URL at all.
  if (normalized.changed === 'none' && !unreadable) {
    return t(
      `上游返回 ${status} 重定向，转到另一个地址 ${target}。${why}这个地址不像接口地址，可能是上游的说明页或换了入口：对照上游的文档核对 Base URL，确认可信后再改。`,
      `The upstream answered ${status}, a redirect to another address, ${target}. ${why} That address does not look like an API endpoint — it may be the upstream’s own page or a new entry point: check the Base URL against the upstream’s documentation, and change it only once you trust it.`,
    );
  }
  const suggestion = unreadable ? '' : t(`（也就是 ${base}）`, ` (that is, ${base})`);
  return t(
    `上游返回 ${status} 重定向，转到另一个地址 ${target}。${why}如果这是同一个服务的新地址（http 换成了 https，或换了域名），确认可信后，把 Base URL 改成这个地址去掉末尾 /v1/… 接口路径后的部分${suggestion}。`,
    `The upstream answered ${status}, a redirect to another address, ${target}. ${why} If this is the same service at a new address (http moved to https, or a new domain), once you trust it set the Base URL to that address without the trailing /v1/… endpoint path${suggestion}.`,
  );
}

/** One plain sentence on what an upstream failure most likely means and what to change.
 *  `phase` says which round trip of a provider test failed (`'tool_call'` once the completion
 *  passed): a 400 there means the endpoint refused a request carrying tools. */
export function explainUpstreamError(
  error: string | null,
  t: Translate,
  phase?: 'completion' | 'tool_call' | 'model_list',
): string | null {
  if (!error) return null;
  // Checked first: when the forced tool_choice was refused and the retry answered in prose, the
  // message also carries that first refusal's `HTTP 400`.
  if (/^tool-call response carried no call of/.test(error)) {
    return t(
      '模型能回答，但没有按要求发起工具调用：这个模型或中转可能不支持工具调用，Worker 和门工具会用不了。',
      'The model answered but did not call the tool — this model or relay may not support tool calling, so Workers and gate tools will not work.',
    );
  }
  const redirect = upstreamRedirectOf(error);
  if (redirect !== null) return explainUpstreamRedirect(redirect, t);
  const status = upstreamStatus(error);
  if (status === 401 || status === 403) {
    return t(
      '供应商拒绝了密钥：检查密钥是否完整、未过期、对这个模型有权限。',
      'The provider rejected the key — check it is complete, not expired, and allowed to use this model.',
    );
  }
  // A result stored before the probe learned to retry: the upstream refused only the probe's
  // forced tool_choice (DeepSeek thinking mode), which says nothing about tool support.
  if ((status === 400 || status === 422) && /tool_choice/i.test(error) && !/retried/i.test(error)) {
    return t(
      '供应商只是不接受测试探针里强制指定的 tool_choice（如 DeepSeek 思考模式），不代表不能用工具。重新测试一次即可得到准确结果。',
      'The provider only refused the probe’s forced tool_choice (e.g. DeepSeek thinking mode), which does not mean tools are unsupported. Run the test again for an accurate result.',
    );
  }
  if (phase === 'tool_call' && (status === 400 || status === 422)) {
    return t(
      '能正常对话，但上游拒绝了带工具的请求：这个模型或中转多半不支持工具调用，Worker 和门工具会用不了，换一个支持工具调用的模型。',
      'Chat works, but the upstream refused a request carrying tools — this model or relay most likely does not support tool calling, so Workers and gate tools will not work. Pick a model that does.',
    );
  }
  // Fetching the model list names no model, so a 404 there cannot be a misspelt model id.
  if (status === 404 && phase === 'model_list') {
    return t(
      '上游没有模型列表接口（404）：这个中转可能不提供，或 Base URL 不对（应为不带 /v1 的源站）。',
      'The upstream has no model list endpoint (404): this relay may not offer one, or the Base URL is wrong (the origin, without /v1).',
    );
  }
  if (status === 404) {
    return t(
      '上游返回 404：多半是模型 ID 拼错，或 Base URL 不对（应为不带 /v1 的源站）。',
      'The upstream answered 404 — usually a misspelt model id or a wrong Base URL (the origin, without /v1).',
    );
  }
  if (status === 400 || status === 422) {
    return t(
      '上游拒绝了请求参数：常见于模型不支持这个接口或工具调用，或 API 种类选错。',
      'The upstream rejected the request — often a model that does not support this API or tool calling, or the wrong API kind.',
    );
  }
  if (status === 402 || status === 429) {
    return t(
      '被限流或额度不足：稍后重试，或检查供应商账户余额与限额。',
      'Rate-limited or out of credit — retry later, or check the account balance and limits.',
    );
  }
  if (status !== null && status >= 500) {
    return t(
      '供应商服务端出错，通常是暂时的，稍后重试。',
      'The provider had a server error — usually temporary, retry later.',
    );
  }
  if (/timeout|fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|certificate|redirect/i.test(error)) {
    return t(
      '连不上上游：检查 Base URL 拼写，以及主机能否访问这个地址（出网放行）。',
      'Could not reach the upstream — check the Base URL and that the host may reach it (egress).',
    );
  }
  return null;
}

// -------------------------------------------------------------------------------------------
// Model price (legacy 1104)
// -------------------------------------------------------------------------------------------

/** The four rates of a model's price, in the order the form shows them. llm-proxy prices each call
 *  with them (`computeCostUsd`, packages/llm-proxy/src/usage.ts): USD per million tokens, input
 *  counted without the tokens read from or written to the cache, which have their own rates. */
export const MODEL_PRICE_RATES = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
export type ModelPriceRate = (typeof MODEL_PRICE_RATES)[number];

/** A price as typed: one text per rate. All four empty is no price. */
export type ModelPriceDraft = Readonly<Record<ModelPriceRate, string>>;

export const EMPTY_MODEL_PRICE: ModelPriceDraft = {
  input: '',
  output: '',
  cacheRead: '',
  cacheWrite: '',
};

/** The highest rate the form takes, USD per million tokens. The wire takes any number; past this
 *  a rate is a typo (a per-token price typed per million is a million times too small, the other
 *  way round a million times too large) more often than a price. */
export const MODEL_PRICE_MAX_USD = 10_000;

/** The price a stored model has, as the form shows it. */
export function modelPriceDraft(cost: LlmProviderModelCostWire | null): ModelPriceDraft {
  if (cost === null) return EMPTY_MODEL_PRICE;
  return {
    input: String(cost.input),
    output: String(cost.output),
    cacheRead: String(cost.cacheRead),
    cacheWrite: String(cost.cacheWrite),
  };
}

export type ModelPriceReading =
  | { readonly kind: 'none' }
  | { readonly kind: 'priced'; readonly rates: Readonly<Record<ModelPriceRate, number>> }
  | {
      readonly kind: 'invalid';
      readonly problem: string;
      /** The rates to mark. */
      readonly rates: readonly ModelPriceRate[];
    };

/** A rate as typed: digits with an optional decimal part, a leading `$` and the blanks around it
 *  dropped. Never negative, never in exponent form. */
const RATE_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/** Reads a typed price: no price (all four empty), the four rates, or what is still wrong. The
 *  proxy's schema needs all four once any is given, so a partly filled price is not saved. */
export function readModelPrice(draft: ModelPriceDraft, t: Translate): ModelPriceReading {
  const typed = MODEL_PRICE_RATES.map((rate) => ({
    rate,
    text: draft[rate].trim().replace(/^[$＄]\s*/, ''),
  }));
  if (typed.every((entry) => entry.text.length === 0)) return { kind: 'none' };
  const notNumbers = typed.filter(
    (entry) => entry.text.length > 0 && !RATE_PATTERN.test(entry.text),
  );
  if (notNumbers.length > 0) {
    return {
      kind: 'invalid',
      problem: t(
        '价格只填数字（美元，可带小数），不能是负数。',
        'Enter each rate as a number of US dollars (decimals allowed), never negative.',
      ),
      rates: notNumbers.map((entry) => entry.rate),
    };
  }
  const empty = typed.filter((entry) => entry.text.length === 0);
  if (empty.length > 0) {
    return {
      kind: 'invalid',
      problem: t(
        '四项都要填；供应商不单独收缓存费的，缓存两项填 0。都清空就是不设价格。',
        'Fill in all four; where the provider does not charge for the cache, enter 0 for both cache rates. Clear all four for no price.',
      ),
      rates: empty.map((entry) => entry.rate),
    };
  }
  const values = typed.map((entry) => ({ rate: entry.rate, value: Number(entry.text) }));
  const tooHigh = values.filter((entry) => entry.value > MODEL_PRICE_MAX_USD);
  if (tooHigh.length > 0) {
    return {
      kind: 'invalid',
      problem: t(
        `价格按每百万 token 计，超过 ${MODEL_PRICE_MAX_USD} 美元多半是填错了单位。`,
        `Rates are per million tokens; more than ${MODEL_PRICE_MAX_USD} US dollars is most likely the wrong unit.`,
      ),
      rates: tooHigh.map((entry) => entry.rate),
    };
  }
  const rates = Object.fromEntries(values.map((entry) => [entry.rate, entry.value])) as Record<
    ModelPriceRate,
    number
  >;
  return { kind: 'priced', rates };
}

/** A price in one line, as the provider form's price summary and the provider drawer show it:
 *  the two rates most calls are priced by. */
export function modelPriceText(
  rates: Readonly<Pick<LlmProviderModelCostWire, 'input' | 'output'>>,
  t: Translate,
): string {
  return t(
    `输入 $${rates.input}，输出 $${rates.output}（每百万 token）`,
    `input $${rates.input}, output $${rates.output} per million tokens`,
  );
}

/** What follows a price that has volume tiers, where the price is shown in one line (the form's
 *  price summary, the provider drawer): a tier makes the calls past its threshold dearer, so an
 *  administrator sees it there without opening the price (legacy 1138). Empty with no tiers. */
export function modelPriceTiersText(
  tiers: LlmProviderModelCostWire['tiers'] | undefined,
  t: Translate,
): string {
  const count = tiers?.length ?? 0;
  if (count === 0) return '';
  return t(
    ` · 另有 ${count} 档阶梯`,
    count === 1 ? ' · plus 1 volume tier' : ` · plus ${count} volume tiers`,
  );
}

/** The `cost` a model is saved with: `null` for no price. Volume tiers the stored price has (only
 *  a providers file writes them; the form does not edit them) are kept with new rates, and go
 *  with the price when it is cleared. */
export function modelCostFor(
  reading: ModelPriceReading,
  stored: LlmProviderModelCostWire | null,
): LlmProviderModelCostWire | null {
  if (reading.kind !== 'priced') return null;
  return {
    ...reading.rates,
    ...(stored?.tiers !== undefined && stored.tiers.length > 0 ? { tiers: stored.tiers } : {}),
  };
}
