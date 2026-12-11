import type {
  CredentialLeftOnGate,
  GateCredentialMode,
  MintConnectionSecretResultWire,
} from '@nexttime/shared';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { useCapabilityList } from '../hooks/useCapability.js';
import { useFocusWhenLost } from '../hooks/useFocusWhenLost.js';
import type { CapabilityCaller } from '../lib/clients.js';
import {
  CONNECTION_KIND_VALUES,
  type ConnectionKind,
  type ConnectionRequestRow,
  type CreateConnectionParams,
  type CreateConnectionResult,
  requestTargetCut,
  supportsManifestSource,
} from '../lib/connections.js';
import { type ErrorOverrides, describeError, presentError } from '../lib/errors.js';
import {
  gateEndpointDefaultScheme,
  isAbsoluteUrl,
  suggestedManifestSource,
  withDefaultScheme,
} from '../lib/gate-input.js';
import type { PrincipalRow } from '../lib/governance.js';
import { HttpError } from '../lib/http-client.js';
import { type Translate, sentenceGap, useT } from '../lib/i18n.js';
import { roleLabel } from '../lib/labels.js';
import {
  credentialLeftOnGateMessage,
  credentialLeftOnGateOf,
  endpointAlreadyConnectedMessage,
} from '../lib/platform-errors.js';
import { sameNameIds, withSameNameId } from '../lib/same-name.js';
import {
  trialConnectorRefusal,
  trialRequestNeedsPlatformAdminNote,
  trialSelfConnectApplies,
} from '../lib/trial-connect.js';
import { ConnectionSecretReveal } from './connect/ConnectionSecretReveal.js';
import { useGuardedClose } from './kit/discard-guard.js';
import { ErrorDetails } from './kit/error-details.js';
import { Button } from './ui/Button.js';
import { ErrorBanner } from './ui/ErrorBanner.js';
import { Field, Input, Select, Textarea, describedBy } from './ui/Field.js';
import { Notice } from './ui/Notice.js';

export interface CompleteConnectionFormProps {
  readonly http: CapabilityCaller;
  /** The `request_connection` card being completed; omitted when the owner connects directly. */
  readonly request?: ConnectionRequestRow | null;
  /** The requester's display name, when the caller has the member directory (legacy 247 ②, #661
   *  UX acceptance) — the short principal id otherwise. */
  readonly requesterName?: string;
  readonly onDone: (result: CreateConnectionResult) => void;
  readonly onCancel: () => void;
  /** S3.12's onboarding wizard (`OnboardingWizard.tsx`) already collected the kind in its own
   *  step ① and passes it here instead of duplicating the Kind field — `request?.kind` still wins
   *  when both are given (completing a real request always reflects the request's own kind). */
  readonly initialKind?: ConnectionKind;
  /** Hides the Kind field entirely (the wizard's step ① already showed it) — `false` for every
   *  pre-existing caller (`ConnectionsPage`'s own two drawers), so this is purely additive. */
  readonly hideKindField?: boolean;
  /** A refused duplicate connection (`endpoint_already_connected`): brings the card of the
   *  Gatekeeper already at that address into view. Omitted where there is no list to show it in;
   *  the field still names it. */
  readonly onShowGatekeeper?: (gatekeeperId: string) => void;
  /** S11 AA5b: the workspace is a trial workspace — a refused `http`/`mcp` self-connection there
   *  says what the trial exception allows (`lib/trial-connect`). */
  readonly trialWorkspace?: boolean;
  /** The reader is a platform administrator (`session.user?.platformRole === 'admin'`). */
  readonly platformAdmin?: boolean;
}

type CredentialKind = GateCredentialMode;

/** `endpoint_already_connected`'s `details` (#620): the Gatekeeper already at the address. */
interface ExistingGatekeeper {
  readonly id: string;
  readonly name: string | null;
}

function existingGatekeeperOf(err: unknown): ExistingGatekeeper | null {
  if (!(err instanceof HttpError)) return null;
  const id = err.details?.gatekeeperId;
  if (typeof id !== 'string' || id === '') return null;
  const name = err.details?.gatekeeperName;
  return { id, name: typeof name === 'string' && name !== '' ? name : null };
}

interface FieldErrors {
  readonly endpoint?: string;
  readonly credentials?: string;
  readonly manifestSource?: string;
  readonly target?: string;
}

/** Each field's control, in the order the form shows them: the first one in error gets focus. */
const FIELD_CONTROL_IDS: Readonly<Record<keyof FieldErrors, string>> = {
  target: 'cc-target',
  endpoint: 'cc-endpoint',
  credentials: 'cc-credentials',
  manifestSource: 'cc-manifest',
};

/** "Looks like a URL": a scheme followed by `://` — the loose check the manifest-source field
 *  always had. The endpoint no longer uses it (C15 follow-up): a missing scheme there is filled
 *  with `http://` (`https://` for a public address, legacy 152) instead of refused, and what
 *  remains is checked with `new URL()` (a bare compose service name with a port parses fine once
 *  it has a scheme). */
const URL_LIKE_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Parses the credential box: JSON when it is JSON, the raw string otherwise (the gate's
 *  ConnectedAccount store accepts either — `create_connection.credentials` is `z.unknown()`). */
export function parseCredentials(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

/** The 400 codes whose message names the field it is about: `invalid_params`. R-27's
 *  `connection_target_refused` and legacy 186's `credentials_in_connection_params` name their
 *  field in `details.field` instead ({@link targetRefusalField}, {@link connectionCredentialField}). */
const FIELD_ERROR_CODES: ReadonlySet<string> = new Set(['invalid_params']);

/** Where the credential goes instead, as this form offers it: the 凭证 box once a per-member
 *  credential is chosen, the gate's own configuration otherwise (shared mode has no box). */
function credentialPlace(credentialKind: CredentialKind, t: Translate): string {
  return credentialKind === 'connected_account'
    ? t('凭据填到下面的「凭证」里。', 'Put the credential in Credentials below.')
    : t(
        '凭据配置在门上（共享方式下由门自己持有）。',
        'Configure the credential on the gate (in shared mode the gate holds it).',
      );
}

/** The explanation shown on a field a kernel 400 named, in the viewer's language; the kernel's own
 *  (English) text goes under the field's collapsed 「技术细节」 (console audit P1-1, #537), never
 *  into this line. */
export function fieldErrorExplanation(
  field: keyof FieldErrors,
  code: string,
  t: Translate,
  credentialKind: CredentialKind = 'shared',
  targetRefusal?: string,
): string {
  if (code === 'credentials_in_connection_params') {
    if (field === 'endpoint') {
      return `${t(
        '门端点里不能带用户名、密码、查询参数（?）或片段（#），已拒绝，什么也没保存：只填门自己的地址。',
        'The Gatekeeper endpoint cannot carry a user name, password, query string (?) or fragment (#) — refused, nothing was saved. Enter only the gate’s own address.',
      )}${credentialPlace(credentialKind, t)}`;
    }
    if (field === 'manifestSource') {
      return t(
        '清单来源里带了凭据（URL 里的用户名密码，或 token、key 之类的查询参数），已拒绝，什么也没保存：只填文档地址。需要登录才能读的文档请留空，由门自己导入。',
        'The manifest source carries a credential (a user name and password in the URL, or a token or key in its query) — refused, nothing was saved. Enter only the document’s address; leave it empty when the document needs a login, and the gate imports its own.',
      );
    }
    return `${t(
      '目标系统里带了凭据（URL 里的密码、token 或 key），已拒绝，什么也没保存：目标系统只写地址或名称。',
      'The target system carries a credential (a URL password, a token or a key) — refused, nothing was saved. Enter only its address or name.',
    )}${credentialPlace(credentialKind, t)}`;
  }
  if (code === 'connection_target_refused') {
    return targetRefusalExplanation(field, targetRefusal, t);
  }
  switch (field) {
    case 'credentials':
      return t(
        '门没有接受这份凭证：请填一个 token，或一个 JSON 对象。',
        'The gate did not accept this credential — enter a token or a JSON object.',
      );
    case 'manifestSource':
      return t(
        '清单来源不被接受：需要一个可访问的完整地址，例如 https://api.example.com/openapi.json。',
        'The manifest source was not accepted — it needs a full, reachable address such as https://api.example.com/openapi.json.',
      );
    case 'endpoint':
      return t(
        '门端点不被接受：需要门自己的完整地址，例如 http://gate-host:8080。',
        "The Gatekeeper endpoint was not accepted — it needs the gate's own full address, such as http://gate-host:8080.",
      );
    case 'target':
      return t(
        '目标系统不被接受：请填一个 base URL、host 或服务名。',
        'The target system was not accepted — enter a base URL, host or service name.',
      );
  }
}

/** Legacy 247 ③: a `connection_target_refused` said for the rule it names (`details.reason`, legacy
 *  413), on the field it is about — only the endpoint and the manifest source are checked this way.
 *  A kernel that sends no reason gets the sentence that covers every rule; before this, every rule
 *  but plain http read 「指向平台自身的服务」, a host name that does not resolve included. */
function targetRefusalExplanation(
  field: keyof FieldErrors,
  reason: string | undefined,
  t: Translate,
): string {
  const manifest = field === 'manifestSource';
  switch (reason) {
    case 'plaintext-public':
      // Legacy 413: the kernel refuses http:// to an address on the public internet.
      return manifest
        ? t(
            '清单来源是公网地址，却用的是 http://，已拒绝，什么也没保存：明文传输时清单可能在路上被换掉。请改成 https:// 地址。',
            'The manifest source is on the public internet but uses http:// — refused, nothing was saved: a manifest sent in clear text could be swapped on the way. Use its https:// address.',
          )
        : t(
            '门端点是公网地址，却用的是 http://，已拒绝，什么也没保存：连接密钥和凭证会明文经过互联网。请改成门的 https:// 地址；门在内网时填它的内网地址，可以继续用 http://。',
            'The Gatekeeper endpoint is on the public internet but uses http:// — refused, nothing was saved: the connection secret and credentials would cross the internet unencrypted. Use the gate’s https:// address, or its in-network address, where http:// is still fine.',
          );
    case 'dns-error':
      return manifest
        ? t(
            '清单来源的主机名解析不出来，已拒绝，什么也没保存：检查拼写，或者填它的 IP 地址。',
            'The manifest source’s host name does not resolve — refused, nothing was saved. Check the spelling, or use its IP address.',
          )
        : t(
            '门端点的主机名解析不出来，已拒绝，什么也没保存：检查拼写，或者填门的 IP 地址。',
            'The Gatekeeper endpoint’s host name does not resolve — refused, nothing was saved. Check the spelling, or enter the gate’s IP address.',
          );
    case 'bare-hostname':
      return manifest
        ? t(
            '清单来源是单段主机名（平台的服务名或 localhost），平台从这里连不到，已拒绝，什么也没保存：填完整的域名或 IP 地址。',
            'The manifest source is a single-label host name (a platform service name or localhost) the platform cannot reach from here — refused, nothing was saved. Use its full domain name or IP address.',
          )
        : t(
            '门端点是单段主机名（平台的服务名或 localhost），平台从这里连不到，已拒绝，什么也没保存：填门完整的域名或 IP 地址。',
            'The Gatekeeper endpoint is a single-label host name (a platform service name or localhost) the platform cannot reach from here — refused, nothing was saved. Enter the gate’s full domain name or IP address.',
          );
    case 'invalid-url':
      return manifest
        ? t(
            '清单来源不是完整的 http:// 或 https:// 地址，已拒绝，什么也没保存。',
            'The manifest source is not a full http:// or https:// address — refused, nothing was saved.',
          )
        : t(
            '门端点不是完整的 http:// 或 https:// 地址，已拒绝，什么也没保存。',
            'The Gatekeeper endpoint is not a full http:// or https:// address — refused, nothing was saved.',
          );
    case 'loopback':
    case 'link-local':
    case 'unspecified':
    case 'platform-subnet':
      return manifest
        ? t(
            '清单来源指向平台自己的网络或本机，平台不读这样的地址，已拒绝，什么也没保存：填文档在网络上可达的地址。',
            'The manifest source points into the platform’s own networks or at the local host, which the platform does not read — refused, nothing was saved. Use the document’s network-reachable address.',
          )
        : t(
            '门端点指向平台自己的网络或本机，平台不调用这样的地址，已拒绝，什么也没保存：填门在网络上可达的地址。',
            'The Gatekeeper endpoint points into the platform’s own networks or at the local host, which the platform does not call — refused, nothing was saved. Enter the gate’s network-reachable address.',
          );
    default:
      return manifest
        ? t(
            '清单来源不是平台允许读取的地址（指向平台自己的网络或本机、主机名解析不出来，或者用 http:// 连公网），已拒绝，什么也没保存：填文档在网络上可达的地址，公网地址用 https://。',
            'The manifest source is not an address the platform reads (it points into the platform’s own networks or at the local host, its host name does not resolve, or it uses http:// to the public internet) — refused, nothing was saved. Use the document’s network-reachable address, and https:// for a public one.',
          )
        : t(
            '门端点不是平台允许调用的地址（指向平台自己的网络或本机、主机名解析不出来，或者用 http:// 连公网），已拒绝，什么也没保存：填门在网络上可达的地址，公网地址用 https://。',
            'The Gatekeeper endpoint is not an address the platform calls (it points into the platform’s own networks or at the local host, its host name does not resolve, or it uses http:// to the public internet) — refused, nothing was saved. Enter the gate’s network-reachable address, and https:// for a public one.',
          );
  }
}

/** Which outbound-target rule a `connection_target_refused` 400 names (`details.reason`, legacy
 *  413); `undefined` from a kernel that does not send it, which then gets the general text. */
function targetRefusalOf(err: unknown): string | undefined {
  const reason = err instanceof HttpError ? err.details?.reason : undefined;
  return typeof reason === 'string' ? reason : undefined;
}

/** The field a `credentials_in_connection_params` 400 names (`details.field`, legacy 186) — the
 *  kernel's message mentions "credentials" too, so it is never guessed from the text. */
function connectionCredentialField(err: unknown): keyof FieldErrors | undefined {
  const field = err instanceof HttpError ? err.details?.field : undefined;
  return field === 'target' || field === 'endpoint' || field === 'manifestSource'
    ? field
    : undefined;
}

/** The field a `connection_target_refused` 400 is about: `details.field` (only `endpoint` and
 *  `manifestSource` are ever refused this way), else — from a kernel that does not send it — the
 *  field its message opens with (`create_connection: endpoint "…" is refused: …`). Never guessed
 *  from the rest of the text: the plain-http refusal mentions credentials (UX acceptance of #1129). */
function targetRefusalField(err: unknown, message: string): keyof FieldErrors | undefined {
  const field = err instanceof HttpError ? err.details?.field : undefined;
  if (field === 'endpoint' || field === 'manifestSource') return field;
  const named = /^create_connection: (endpoint|manifestSource) "/.exec(message)?.[1];
  return named === 'endpoint' || named === 'manifestSource' ? named : undefined;
}

/** A kernel 400 shown on a field: which one, and what goes in its 「技术细节」. */
interface ServerFieldError {
  readonly field: keyof FieldErrors;
  /** UX review of #1769: the refusal's `details.credentialLeftOnGate`, said under the field. */
  readonly leftOnGate: CredentialLeftOnGate | null;
  readonly code: string;
  readonly raw: string | null;
}

/** Maps a kernel `invalid_params` (400) to the field it is most likely about. */
export function fieldForInvalidParams(message: string): keyof FieldErrors | undefined {
  const lower = message.toLowerCase();
  if (lower.includes('credential')) return 'credentials';
  if (lower.includes('manifest')) return 'manifestSource';
  if (lower.includes('endpoint')) return 'endpoint';
  if (lower.includes('target')) return 'target';
  return undefined;
}

/**
 * components/CompleteConnectionForm: the owner's half of the S2.13 flow — turn a connection
 * request (or a blank) into a registered Gatekeeper via `create_connection`
 * (`packages/shared/src/capabilities.ts`). Credentials go straight to the gate and are cleared
 * from this form the moment the call returns; they are never echoed, logged or kept in state after
 * submit. 400 highlights the field it names (the explanation on the field, the kernel's own text
 * in that field's collapsed 「技术细节」); 502/504 show the gate's own message verbatim. `aria-describedby` follows what `Field`
 * actually renders (C16): the hint always, plus the error while there is one.
 *
 * Fills instead of refusing (console UX pass): an endpoint typed as `gate-host:8080` gets
 * `http://` on blur (with a note), and "代表谁" is a member picker rather than a raw id box.
 *
 * R-01 (maintainer decision D-01): the gate being registered is one the workspace runs itself, so
 * the kernel calls it with that gate's own connection secret, never the platform gate token. The
 * form mints one when it opens (`mint_connection_secret` — the kernel keeps its salt, never the
 * secret), shows it once with a copy control, and sends it as `connectionSecret`; the
 * owner puts it in the gate's config before registering. Closing the form discards it. Legacy 711:
 * it serves one connection, within 24 hours — refused as expired or already used, the banner's
 * 「生成新的连接密钥」 mints another in place, keeping what the owner typed (UX acceptance of #1176).
 */
export function CompleteConnectionForm({
  http,
  request,
  requesterName,
  onDone,
  onCancel,
  initialKind,
  hideKindField = false,
  onShowGatekeeper,
  trialWorkspace = false,
  platformAdmin = false,
}: CompleteConnectionFormProps) {
  // Legacy 497: in a drawer whose form was edited, 取消 asks before discarding it.
  const guardedClose = useGuardedClose();
  const t = useT();
  const [kind, setKind] = useState<ConnectionKind>(request?.kind ?? initialKind ?? 'http');
  // Legacy 247 ①: a request from before legacy 186 can carry a credential in its address; the
  // kernel reads it out masked — `[redacted]` whole, or in place inside a path (review #501 on
  // #661: `https://host/hook/[redacted]/x`). A masked address is never prefilled as if it were
  // one (it would register a connection with the literal mark in it) — the field starts empty
  // and says why.
  const requester =
    requesterName !== undefined ? (
      <span data-testid="cc-requester">{requesterName}</span>
    ) : request ? (
      <span className="mono" data-testid="cc-requester">
        {request.requestedBy.slice(0, 8)}
      </span>
    ) : null;
  const requestTargetMasked = !!request && requestTargetCut(request);
  const [target, setTarget] = useState(requestTargetMasked ? '' : (request?.target ?? ''));
  const [endpoint, setEndpoint] = useState('');
  const [credentialKind, setCredentialKind] = useState<CredentialKind>('shared');
  const [credentials, setCredentials] = useState('');
  const [onBehalfOf, setOnBehalfOf] = useState('');
  /** The endpoint had no scheme and `http://` was prepended on blur — said under the field. */
  const [endpointSchemeAdded, setEndpointSchemeAdded] = useState<'http' | 'https' | null>(null);
  const [manifestSource, setManifestSource] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [serverFieldError, setServerFieldError] = useState<ServerFieldError | null>(null);
  const [existingGatekeeper, setExistingGatekeeper] = useState<ExistingGatekeeper | null>(null);
  const [submitError, setSubmitError] = useState<unknown | null>(null);
  // Legacy 500: the submit button is disabled while it runs, so a refusal left focus on <body>
  // and its banner, above the pinned action row, below the fold — focus goes to the banner.
  const submitErrorRef = useFocusWhenLost<HTMLDivElement>(submitError);
  const [submitting, setSubmitting] = useState(false);
  const [connectionSecret, setConnectionSecret] = useState<string | null>(null);
  const [secretError, setSecretError] = useState<unknown | null>(null);
  /** Bumped to mint another secret in place (`regenerateSecret`). */
  const [mintRound, setMintRound] = useState(0);
  const secretFieldRef = useRef<HTMLDivElement>(null);
  /** Legacy 668 (P3 846, UX acceptance of #1129): the field a refusal or a check named, to focus
   *  once it shows its error — `round` so the same field twice in a row is focused again. */
  const [focusRequest, setFocusRequest] = useState<{
    readonly field: keyof FieldErrors;
    readonly round: number;
  } | null>(null);

  useEffect(() => {
    if (focusRequest === null) return;
    const control = document.getElementById(FIELD_CONTROL_IDS[focusRequest.field]);
    if (control === null) return;
    control.focus({ preventScroll: true });
    // P3 845: the whole field — its error line and 「技术细节」 under the control — scrolled clear
    // of the pinned action row (the sheet's scroll padding leaves that row out), not just the box.
    control.closest('.field')?.scrollIntoView?.({ block: 'nearest' });
  }, [focusRequest]);

  function focusField(field: keyof FieldErrors): void {
    setFocusRequest((last) => ({ field, round: (last?.round ?? 0) + 1 }));
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: `mintRound` is the re-mint trigger.
  useEffect(() => {
    let current = true;
    http.call<MintConnectionSecretResultWire>('mint_connection_secret', {}).then(
      (result) => {
        if (current) setConnectionSecret(result.connectionSecret);
      },
      (err: unknown) => {
        if (current) setSecretError(err);
      },
    );
    return () => {
      current = false;
    };
  }, [http, mintRound]);

  /** A new secret in place of the one shown (refused, or never minted): the old one is dropped, the
   *  banner with it, and focus goes to the secret field, where the new one appears. */
  function regenerateSecret(): void {
    setSubmitError(null);
    setSecretError(null);
    setConnectionSecret(null);
    setMintRound((round) => round + 1);
    secretFieldRef.current?.focus();
  }

  /** What gets sent: a bare `host:port` gets `http://` (a gate endpoint is plain http inside the
   *  deployment network — the field's own placeholder); a public domain or IP gets `https://`, so the
   *  connection secret is never sent in the clear by default (legacy 152). */
  const endpointValue = withDefaultScheme(endpoint, gateEndpointDefaultScheme(endpoint));

  function completeEndpoint(): void {
    const scheme = gateEndpointDefaultScheme(endpoint);
    const next = withDefaultScheme(endpoint, scheme);
    setEndpointSchemeAdded(next !== endpoint.trim() ? scheme : null);
    setEndpoint(next);
  }

  function validate(): FieldErrors {
    const errors: { -readonly [K in keyof FieldErrors]?: string } = {};
    if (!target.trim()) errors.target = t('目标是必填项。', 'Target is required.');
    if (!endpoint.trim()) {
      errors.endpoint = t(
        '门端点是必填项：填门自己的地址，例如 http://gate-host:8080。',
        "The Gatekeeper endpoint is required — the gate's own address, e.g. http://gate-host:8080.",
      );
    } else if (!isAbsoluteUrl(endpointValue)) {
      // C15: the kernel only checks non-empty, then fails the gate round trip with a far less
      // helpful `gatekeeper_error` / `gatekeeper_timeout` — say it here, on the field. A missing
      // scheme is no longer an error (`http://` is prepended); what is left is a malformed host.
      errors.endpoint = t(
        '门端点需要一个完整的地址，例如 http://gate-host:8080（不能有空格）。',
        'The Gatekeeper endpoint needs a full address, e.g. http://gate-host:8080 (no spaces).',
      );
    }
    if (credentialKind === 'connected_account' && !credentials.trim()) {
      errors.credentials = t(
        '连接账户方式需要一份凭证，否则请选择共享。',
        'A connected-account credential is required, or choose Shared.',
      );
    }
    if (manifestSource.trim() && !URL_LIKE_PATTERN.test(manifestSource.trim())) {
      errors.manifestSource = t(
        '清单来源需要一个完整的地址，例如 https://api.example.com/openapi.json。',
        'The manifest source needs a full address, e.g. https://api.example.com/openapi.json.',
      );
    }
    return errors;
  }

  /** Whether the form shows `field` right now: the 凭证 box only for a per-member credential, the
   *  manifest source only for a kind that takes one. */
  function fieldShown(field: keyof FieldErrors): boolean {
    if (field === 'credentials') return credentialKind === 'connected_account';
    if (field === 'manifestSource') return supportsManifestSource(kind);
    return true;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const errors = validate();
    setFieldErrors(errors);
    setServerFieldError(null);
    setExistingGatekeeper(null);
    setSubmitError(null);
    const first = (Object.keys(FIELD_CONTROL_IDS) as (keyof FieldErrors)[]).find(
      (field) => errors[field] !== undefined,
    );
    if (first !== undefined) {
      focusField(first);
      return;
    }
    if (connectionSecret === null) return;

    const params: CreateConnectionParams = {
      ...(request ? { connectionRequestId: request.id } : {}),
      kind,
      target: target.trim(),
      endpoint: endpointValue,
      connectionSecret,
      credentialKind,
      ...(credentialKind === 'connected_account'
        ? { credentials: parseCredentials(credentials) }
        : {}),
      ...(credentialKind === 'connected_account' && onBehalfOf.trim()
        ? { onBehalfOf: onBehalfOf.trim() }
        : {}),
      ...(supportsManifestSource(kind) && manifestSource.trim()
        ? { manifestSource: manifestSource.trim() }
        : {}),
    };

    setEndpoint(endpointValue);
    setSubmitting(true);
    try {
      const result = await http.call<CreateConnectionResult>('create_connection', params);
      setCredentials('');
      onDone(result);
    } catch (err) {
      setCredentials('');
      const described = describeError(err);
      const named =
        described.code === 'credentials_in_connection_params'
          ? connectionCredentialField(err)
          : described.code === 'connection_target_refused'
            ? targetRefusalField(err, described.message)
            : described.code === 'endpoint_already_connected'
              ? 'endpoint'
              : FIELD_ERROR_CODES.has(described.code)
                ? fieldForInvalidParams(described.message)
                : undefined;
      // Only a field this form shows can carry the error; otherwise it goes above the buttons, so a
      // refusal is never silent (UX acceptance of #1129).
      const field = named && fieldShown(named) ? named : undefined;
      if (field) {
        // The field says what is wrong in the viewer's language; the kernel's own (English) text
        // sits in the field's collapsed 「技术细节」 (#537 convention), never in the line itself.
        const shown = presentError(err, t);
        // P0b: an address this workspace already connected — the field names that system and
        // says what to do with it instead (`lib/platform-errors.ts`).
        const existing =
          described.code === 'endpoint_already_connected' ? existingGatekeeperOf(err) : null;
        setExistingGatekeeper(existing);
        setFieldErrors({
          [field]:
            described.code === 'endpoint_already_connected'
              ? endpointAlreadyConnectedMessage(existing?.name ?? null, t)
              : fieldErrorExplanation(
                  field,
                  described.code,
                  t,
                  credentialKind,
                  targetRefusalOf(err),
                ),
        });
        setServerFieldError({
          field,
          code: shown.code,
          raw: shown.raw ?? described.message,
          leftOnGate: credentialLeftOnGateOf(err),
        });
        focusField(field);
      } else {
        setSubmitError(err);
      }
    } finally {
      setSubmitting(false);
    }
  }

  /** The 「技术细节」 under `field` while a kernel 400 is shown on it. */
  function serverDetails(field: keyof FieldErrors) {
    return serverFieldError?.field === field ? (
      <>
        <CredentialLeftOnGateNote left={serverFieldError.leftOnGate} />
        <ErrorDetails
          code={serverFieldError.code}
          raw={serverFieldError.raw}
          testId={`cc-${field === 'manifestSource' ? 'manifest' : field}-error`}
        />
      </>
    ) : null;
  }

  const showManifest = supportsManifestSource(kind);
  // console-ux-3: for an http gate the OpenAPI document usually sits at `<target>/openapi.json` —
  // offered as a one-click fill (never set silently), the same pattern as the platform's
  // `CreateGateInstanceForm`. A target that is not a URL or host yields no suggestion, and one that
  // carries a credential yields none either (review of #549: never copied into another field).
  // The kernel reads this manifest, so a host it refuses (a service name, loopback) gets none
  // either (legacy 844).
  const suggestedManifest =
    kind === 'http' ? suggestedManifestSource(target, { kernelReads: true }) : '';

  return (
    <form
      className="stack"
      onSubmit={(event) => void handleSubmit(event)}
      noValidate
      data-testid="complete-connection-form"
    >
      {request ? (
        <Notice>
          {t(
            <>
              完成申请 <span className="mono">{request.id.slice(0, 8)}</span>，来自成员 {requester}
              。
            </>,
            <>
              Completing request <span className="mono">{request.id.slice(0, 8)}</span> from member{' '}
              {requester}.
            </>,
          )}
        </Notice>
      ) : null}

      {/* UX P3-2 on #961: the request card's trial note, said before the Gatekeeper is started —
          an owner who is not a platform administrator may be refused only on 注册门. */}
      {!platformAdmin && trialSelfConnectApplies(trialWorkspace, kind) ? (
        <Notice testId="cc-trial-note">{trialRequestNeedsPlatformAdminNote(t)}</Notice>
      ) : null}

      {hideKindField ? null : (
        <Field id="cc-kind" label={t('类型', 'Kind')} required>
          <Select
            id="cc-kind"
            value={kind}
            onChange={(event) => setKind(event.target.value as ConnectionKind)}
            disabled={submitting}
          >
            {CONNECTION_KIND_VALUES.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </Select>
        </Field>
      )}

      <Field
        id="cc-target"
        label={t('目标系统', 'Target system')}
        required
        error={fieldErrors.target}
        errorDetails={serverDetails('target')}
        hint={
          <>
            {t(
              '门前面对接的是什么——一个 base URL、host 或服务名。',
              'What the Gatekeeper fronts — a base URL, host, or service name.',
            )}
            {requestTargetMasked ? (
              <span data-testid="cc-target-masked-note">
                {sentenceGap(t)}
                {t(
                  '这个申请填的地址里带有凭据，平台显示时去掉了凭据，所以不替你预填；请填写不带凭据的地址，凭据放在下面的「凭据」里。',
                  'The address in this request carried a credential, which the platform leaves out when showing it, so it is not filled in for you — enter the address without the credential, and put the credential in Credentials below.',
                )}
              </span>
            ) : null}
          </>
        }
      >
        <Input
          id="cc-target"
          value={target}
          onChange={(event) => setTarget(event.target.value)}
          invalid={!!fieldErrors.target}
          aria-describedby={describedBy('cc-target', true, !!fieldErrors.target)}
          disabled={submitting}
          mono
        />
      </Field>

      <Field
        id="cc-endpoint"
        label={t('门端点', 'Gatekeeper endpoint')}
        required
        error={fieldErrors.endpoint}
        errorDetails={
          <>
            {existingGatekeeper && onShowGatekeeper ? (
              <div className="row">
                <Button
                  size="s"
                  onClick={() => onShowGatekeeper(existingGatekeeper.id)}
                  data-testid="cc-show-existing-gatekeeper"
                >
                  {existingGatekeeper.name !== null
                    ? t(
                        `在列表里找到「${existingGatekeeper.name}」`,
                        `Find “${existingGatekeeper.name}” in the list`,
                      )
                    : t('在列表里找到它', 'Find it in the list')}
                </Button>
              </div>
            ) : null}
            {serverDetails('endpoint')}
          </>
        }
        hint={
          <>
            {t(
              '正在运行的门实例自己的 HTTP 地址（每种类型，包括 cli/ssh，都由一个门前置）；没写协议时，内网地址补 http://，公网域名或 IP 补 https://。',
              "The running Gatekeeper instance's own HTTP address (every kind, including cli/ssh, is fronted by one); without a scheme, an in-network address gets http:// and a public domain or IP gets https://.",
            )}
            {endpointSchemeAdded === 'http' ? (
              <span data-testid="cc-endpoint-scheme-note">
                {sentenceGap(t)}
                {t(
                  '已自动补上 http://；如果门走 https，请改成 https://。',
                  'Added http:// for you — change it to https:// if the gate serves https.',
                )}
              </span>
            ) : endpointSchemeAdded === 'https' ? (
              <span data-testid="cc-endpoint-scheme-note">
                {sentenceGap(t)}
                {t(
                  '这是一个公网地址，已自动补上 https://，连接密钥不会明文发送；如果门只在内网用 http，请改成 http://。',
                  'This is a public address, so https:// was added and the connection secret is not sent in the clear — change it to http:// if the gate only serves http inside the network.',
                )}
              </span>
            ) : null}
          </>
        }
      >
        <Input
          id="cc-endpoint"
          value={endpoint}
          onChange={(event) => {
            setEndpoint(event.target.value);
            setEndpointSchemeAdded(null);
          }}
          onBlur={completeEndpoint}
          placeholder="http://gate-host:port"
          invalid={!!fieldErrors.endpoint}
          aria-describedby={describedBy('cc-endpoint', true, !!fieldErrors.endpoint)}
          disabled={submitting}
          mono
        />
      </Field>

      <div className="field" data-testid="cc-connection-secret" ref={secretFieldRef} tabIndex={-1}>
        <span className="field-label">{t('门的连接密钥', 'Gate connection secret')}</span>
        {connectionSecret !== null ? (
          <ConnectionSecretReveal
            secret={connectionSecret}
            mintedFor="connect"
            testId="cc-connection-secret-reveal"
          />
        ) : secretError !== null ? (
          <ErrorBanner
            error={secretError}
            title={t('无法生成连接密钥', 'Could not generate a connection secret')}
            onRetry={regenerateSecret}
            retryLabel={t('重新生成', 'Try again')}
          />
        ) : (
          <span className="text-3 text-small">{t('正在生成…', 'Generating…')}</span>
        )}
      </div>

      <fieldset className="field">
        <legend className="field-label">{t('凭证', 'Credential')}</legend>
        <div
          className="radio-group"
          role="radiogroup"
          aria-label={t('凭证类型', 'Credential kind')}
        >
          <label className="radio-option">
            <input
              type="radio"
              name="credentialKind"
              value="shared"
              checked={credentialKind === 'shared'}
              onChange={() => setCredentialKind('shared')}
              disabled={submitting}
            />
            {t(
              '共享 —— 门已经持有一份凭证（env/config）',
              'Shared — the gate already holds a credential (env/config)',
            )}
          </label>
          <label className="radio-option">
            <input
              type="radio"
              name="credentialKind"
              value="connected_account"
              checked={credentialKind === 'connected_account'}
              onChange={() => setCredentialKind('connected_account')}
              disabled={submitting}
            />
            {t(
              '已连接账户 —— 把逐用户的凭证发给门',
              'Connected account — send a per-user credential to the gate',
            )}
          </label>
        </div>
      </fieldset>

      {credentialKind === 'connected_account' ? (
        <>
          <Field
            id="cc-credentials"
            label={t('凭证', 'Credentials')}
            required
            error={fieldErrors.credentials}
            errorDetails={serverDetails('credentials')}
            hint={t(
              '一个 token，或一个 JSON 对象。只送到门的 ConnectedAccount 存储——内核不会持久化它，提交后这个字段会被清空。',
              "A token, or a JSON object. Sent to the Gatekeeper's ConnectedAccount store only — the kernel never persists it and this field is cleared on submit.",
            )}
          >
            <Textarea
              id="cc-credentials"
              value={credentials}
              onChange={(event) => setCredentials(event.target.value)}
              rows={3}
              invalid={!!fieldErrors.credentials}
              aria-describedby={describedBy('cc-credentials', true, !!fieldErrors.credentials)}
              autoComplete="off"
              spellCheck={false}
              disabled={submitting}
              mono
            />
          </Field>
          <OnBehalfOfField
            http={http}
            request={request ?? null}
            value={onBehalfOf}
            onChange={setOnBehalfOf}
            disabled={submitting}
          />
        </>
      ) : null}

      {showManifest ? (
        <Field
          id="cc-manifest"
          label={t('清单来源', 'Manifest source')}
          error={fieldErrors.manifestSource}
          errorDetails={serverDetails('manifestSource')}
          hint={
            kind === 'http'
              ? t(
                  '导入 Operation 用的 OpenAPI 文档 URL。留空则使用门自己的 describe_operations。',
                  'OpenAPI document URL to import operations from. Leave empty to use the gate’s own describe_operations.',
                )
              : t(
                  '导入 tools/list 用的 MCP 服务端点。留空则使用门自己的 describe_operations。',
                  'MCP server endpoint to import tools/list from. Leave empty to use the gate’s own describe_operations.',
                )
          }
        >
          <Input
            id="cc-manifest"
            value={manifestSource}
            onChange={(event) => setManifestSource(event.target.value)}
            placeholder={
              kind === 'http'
                ? suggestedManifest || 'https://api.example.internal/openapi.json'
                : 'http://mcp-host:port/mcp'
            }
            invalid={!!fieldErrors.manifestSource}
            aria-describedby={describedBy('cc-manifest', true, !!fieldErrors.manifestSource)}
            disabled={submitting}
            mono
          />
          {suggestedManifest && manifestSource.trim() !== suggestedManifest ? (
            <div className="row">
              <Button
                variant="ghost"
                size="s"
                onClick={() => setManifestSource(suggestedManifest)}
                disabled={submitting}
                data-testid="cc-manifest-suggest"
              >
                {t(`使用 ${suggestedManifest}`, `Use ${suggestedManifest}`)}
              </Button>
            </div>
          ) : null}
        </Field>
      ) : null}

      {submitError !== null ? (
        <div ref={submitErrorRef} tabIndex={-1}>
          <ErrorBanner
            error={submitError}
            title={
              // UX P3-3 on #961: a connector mode is the platform's rule, not the gate's answer —
              // and so is a refused connection secret (legacy 711, UX acceptance of #1176).
              describeError(submitError).code === 'connector_not_self_serve' ||
              secretRefused(submitError)
                ? t('平台没有接受这次连接', 'The platform did not accept this connection')
                : t('门未接受这次连接', 'The gate did not accept this connection')
            }
            overrides={{
              ...connectionSecretRefusals(t),
              ...(trialSelfConnectApplies(trialWorkspace, kind)
                ? { connector_not_self_serve: trialConnectorRefusal(platformAdmin, t) }
                : {}),
            }}
            action={
              secretRefused(submitError) ? (
                <Button
                  variant="secondary"
                  size="s"
                  onClick={regenerateSecret}
                  data-testid="cc-regenerate-secret"
                >
                  {t('生成新的连接密钥', 'Generate a new connection secret')}
                </Button>
              ) : undefined
            }
          />
          <CredentialLeftOnGateNote left={credentialLeftOnGateOf(submitError)} />
        </div>
      ) : null}

      <div className="row overlay-actions" style={{ justifyContent: 'flex-end' }}>
        <Button variant="ghost" onClick={() => guardedClose(onCancel)} disabled={submitting}>
          {t('取消', 'Cancel')}
        </Button>
        {/* ux-lint-allow-disabled: the 门的连接密钥 field above shows it generating, or why it failed. */}
        <Button
          type="submit"
          variant="primary"
          loading={submitting}
          disabled={connectionSecret === null}
        >
          {t('注册门', 'Register Gatekeeper')}
        </Button>
      </div>
    </form>
  );
}

/** Codes for a connection secret the platform refused before calling the gate (legacy 711). */
const SECRET_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'connection_secret_expired',
  'connection_secret_in_use',
]);

function secretRefused(err: unknown): boolean {
  return SECRET_REFUSAL_CODES.has(describeError(err).code);
}

/** What this form's refused secret means (UX acceptance of #1176): the gate was not called, and the
 *  way out is the banner's own button — the shared copy's 「重新生成」 names no place to do it. */
function connectionSecretRefusals(t: Translate): ErrorOverrides {
  const next = t(
    '点「生成新的连接密钥」换一把新的（填好的其他内容不用重填），把它写进门的 GATE_KERNEL_TOKEN_FILE 指向的文件、重启门，再点「注册门」。',
    'Select “Generate a new connection secret” for a new one (what you filled in stays), put it in the file the gate’s GATE_KERNEL_TOKEN_FILE points at, restart the gate, and select “Register Gatekeeper” again.',
  );
  return {
    connection_secret_expired: `${t(
      '这把连接密钥已经过期（生成后 24 小时内要用它注册），平台没有调用门。',
      'This connection secret has expired (a gate must be registered with it within 24 hours of generating it), so the platform did not call the gate. ',
    )}${next}`,
    connection_secret_in_use: `${t(
      '这把连接密钥已经用过（接入过一个门，或已经用于一次更换地址的申请），平台没有调用门。',
      'This connection secret was already used (it connected a gate, or served a proposal to move one), so the platform did not call the gate. ',
    )}${next}`,
  };
}

/**
 * "代表谁": a member picker over `list_principals` (the same source and filter
 * `access/GrantGateForm` uses — active human members, internal service principals left out),
 * mounted only once a per-member credential is chosen so the shared case never reads the
 * directory. Empty = the kernel's own default (the requester, else the caller). A failed read falls
 * back to a manual principal-id box, said so in the hint.
 */
function OnBehalfOfField({
  http,
  request,
  value,
  onChange,
  disabled,
}: {
  readonly http: CapabilityCaller;
  readonly request: ConnectionRequestRow | null;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled: boolean;
}) {
  const t = useT();
  const principals = useCapabilityList<PrincipalRow>(
    http,
    'list_principals',
    {},
    {
      autoLoadAll: true,
    },
  );
  const options =
    principals.state.status === 'ready'
      ? (principals.state.data.items ?? []).filter(
          (row) => row.kind === 'human' && !row.disabledAt && !row.internal,
        )
      : [];
  const failed = principals.state.status === 'error';
  const requester = request ? options.find((row) => row.id === request.requestedBy) : undefined;
  const same = sameNameIds(
    options,
    (row) => row.id,
    (row) => row.displayName,
  );
  const requesterName = requester ? withSameNameId(requester.displayName, requester.id, same) : '';

  return (
    <Field
      id="cc-obo"
      label={t('代表谁', 'On behalf of')}
      hint={
        failed
          ? t(
              '读不到成员列表，可以直接填对方的成员 id；留空则默认是申请人，或你自己。',
              'Could not read the member list — enter their member id directly, or leave it empty for the requester (or you).',
            )
          : t(
              '这份凭证归属于谁的账户。默认是申请人，或你自己。',
              'Whose account this credential belongs to. Defaults to the requester, or to you.',
            )
      }
    >
      {failed ? (
        <Input
          id="cc-obo"
          value={value}
          onChange={(event) => onChange(event.target.value.trim())}
          disabled={disabled}
          placeholder={t('成员 id（可选）', 'Member id (optional)')}
          data-testid="cc-obo-manual"
          mono
        />
      ) : (
        <Select
          id="cc-obo"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled || principals.state.status === 'loading'}
          data-testid="cc-obo-select"
        >
          <option value="">
            {principals.state.status === 'loading'
              ? t('正在加载成员…', 'Loading members…')
              : requester
                ? t(`默认：申请人 ${requesterName}`, `Default: the requester, ${requesterName}`)
                : request
                  ? t('默认：申请人', 'Default: the requester')
                  : t('默认：你自己', 'Default: you')}
          </option>
          {options.map((row) => (
            <option key={row.id} value={row.id}>
              {withSameNameId(row.displayName, row.id, same)} ({roleLabel(row.role, t)})
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

/** UX review of #1769: under a refusal whose credential may still be on the gate, a danger line
 *  saying so — the refusal's own copy can say nothing was saved. */
function CredentialLeftOnGateNote({ left }: { readonly left: CredentialLeftOnGate | null }) {
  const t = useT();
  if (left === null) return null;
  return (
    <p className="field-error" role="alert" data-testid="cc-credential-left-on-gate">
      {credentialLeftOnGateMessage(left, t)}
    </p>
  );
}
