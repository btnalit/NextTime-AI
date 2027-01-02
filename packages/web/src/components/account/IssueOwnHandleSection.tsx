import { type Capability, getCapability } from '@nexttime/shared';
import { type ReactNode, useId, useRef, useState } from 'react';
import { actionHint, actionLabel } from '../../lib/capability-labels.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { entryCeilingCapabilities, scopeCapabilityCount } from '../../lib/entry-ceiling.js';
import {
  OWN_HANDLE_TTL_PRESET_DAYS,
  SECONDS_PER_DAY,
  ttlDaysLabel,
  ttlPresetDaysWithin,
} from '../../lib/handle-ttl.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { useGatekeeperDirectory } from '../approvals/useDirectoryNames.js';
import {
  HandleNoteField,
  IssuedSession,
  handleNoteHint,
  isNoteRefused,
} from '../handles/HandleNote.js';
import { Button } from '../kit/button.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../kit/dialog.js';
import { ErrorBanner } from '../kit/error-banner.js';
import { Icon } from '../kit/icon.js';
import { Notice } from '../kit/notice.js';
import { SameNameId } from '../kit/same-name-id.js';
import { SegmentedChoice } from '../kit/segmented-choice.js';
import { StillNeeded } from '../kit/still-needed.js';

/** Fallback if the registry shape ever changes — `ISSUE_HANDLE_MAX_TTL_SECONDS` in
 *  `packages/shared/src/capabilities.ts` (30 days), read from the Zod schema below so this page
 *  cannot drift from the kernel ceiling. */
const FALLBACK_MAX_TTL_SECONDS = 30 * SECONDS_PER_DAY;

function issueHandleMaxTtlSeconds(): number {
  const schema = getCapability('issue_handle')?.paramsSchema as
    | {
        readonly shape?: {
          readonly ttlSeconds?: { readonly unwrap?: () => { readonly maxValue?: number | null } };
        };
      }
    | undefined;
  const max = schema?.shape?.ttlSeconds?.unwrap?.().maxValue;
  return typeof max === 'number' && max > 0 ? max : FALLBACK_MAX_TTL_SECONDS;
}

/** `issue_handle`'s result — an inline `capabilities.ts` schema with no `wire/*.ts` counterpart
 *  (same precedent `IssueServiceHandleSection.tsx`'s own `IssueServiceHandleResult` follows). */
interface IssueHandleResult {
  readonly handle: string;
  readonly sessionId: string;
  /** Legacy 168 (902): how 「会话凭证」 names this session, and the note given it. */
  readonly sessionShortId: string;
  readonly sessionNote: string | null;
  readonly onBehalfOf: string;
  readonly expiresAt: string;
  readonly scope: {
    readonly capabilities: readonly string[];
    readonly resources: Readonly<Record<string, readonly string[]>>;
  };
}

/** The kinds of capability the entry ceiling holds, in the order the scope list shows them — by the
 *  registry's `mode`: reads, proposals, the one delegation, and what the agent reports or records. */
type CeilingKind = 'read' | 'propose' | 'delegate' | 'report';
const CEILING_KINDS: readonly CeilingKind[] = ['read', 'propose', 'delegate', 'report'];

function ceilingKind(capability: Capability): CeilingKind {
  if (capability.mode === 'observe') return 'read';
  if (capability.mode === 'propose') return 'propose';
  if (capability.name === 'invoke_worker') return 'delegate';
  return 'report';
}

function ceilingKindLabel(kind: CeilingKind, t: Translate): string {
  switch (kind) {
    case 'read':
      return t('查询', 'Reading');
    case 'propose':
      return t('提议', 'Proposing');
    case 'delegate':
      return t('委派 Worker', 'Delegating to Workers');
    case 'report':
      return t('汇报与记录', 'Reporting and recording');
  }
}

/** What the Handle just issued can do, as the kernel answered — not as the form was left: a radio
 *  group changes on an arrow key, so a scope believed narrowed may not have been. */
function issuedScopeText(
  scope: IssueHandleResult['scope'],
  names: ReadonlyMap<string, string>,
  t: Translate,
): string {
  const count = scopeCapabilityCount(scope.capabilities);
  const gates = scope.resources.gatekeeper ?? [];
  const known = gates.map((id) => names.get(id)).filter((name) => name !== undefined);
  const named = gates.length > 0 && gates.length <= 3 && known.length === gates.length;
  const systems =
    gates.length === 0
      ? scope.capabilities.includes('observe_operation')
        ? t('除了只读的调用，没有能用的系统', 'no system beyond reading')
        : t('没有能用的系统', 'no system')
      : named
        ? t(`能用的系统：${known.join('、')}`, `systems: ${known.join(', ')}`)
        : t(`能用 ${gates.length} 个系统`, `${gates.length} systems`);
  return t(`能做 ${count} 项，${systems}。`, `Capabilities: ${count}; ${systems}.`);
}

export interface IssueOwnHandleSectionProps {
  readonly http: CapabilityCaller;
  /** Legacy 168: a Handle was issued — the page's Handle list reads again. */
  readonly onIssued?: () => void;
  /** Beside the button: where the page lists what was issued. */
  readonly footnote?: ReactNode;
}

function CopyButton({ text, label }: { readonly text: string; readonly label: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Button variant="secondary" size="s" onClick={() => void copy()} data-testid={`copy-${label}`}>
      {copied ? t('已复制', 'Copied') : t('复制', 'Copy')}
    </Button>
  );
}

/** One axis of the Handle's scope: everything the reader has, or 「自己选…」 and the checklist
 *  (`children`) under it. */
function ScopeChoice({
  label,
  all,
  unrestricted,
  onChange,
  disabled,
  hint,
  testId,
  children,
}: {
  readonly label: string;
  readonly all: ReactNode;
  readonly unrestricted: boolean;
  readonly onChange: (unrestricted: boolean) => void;
  readonly disabled: boolean;
  readonly hint: string;
  readonly testId: string;
  readonly children: ReactNode;
}) {
  const t = useT();
  const id = useId();
  return (
    <div className="field" data-testid={testId}>
      <span className="field-label" id={`${id}-label`}>
        {label}
      </span>
      <div
        role="radiogroup"
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
        className="issue-handle-scope"
      >
        <label className="checkbox">
          <input
            type="radio"
            name={id}
            checked={unrestricted}
            onChange={() => onChange(true)}
            disabled={disabled}
          />
          <span>{all}</span>
        </label>
        <label className="checkbox">
          <input
            type="radio"
            name={id}
            checked={!unrestricted}
            onChange={() => onChange(false)}
            disabled={disabled}
          />
          <span>{t('自己选…', 'Let me choose…')}</span>
        </label>
      </div>
      <p className="field-hint" id={`${id}-hint`}>
        {hint}
      </p>
      {unrestricted ? null : children}
    </div>
  );
}

/**
 * components/access/IssueOwnHandleSection (S8 W4 item 2, leftover from `docs/
 * howto-connect-claude-code.md` §前提 "还没有对应的控制台按钮，需要 owner 自己的 API key 直接调用一次
 * 能力接口"): a console surface for `issue_handle` — an owner mints their own interactive-mode
 * Handle (Claude Code / `pi`) without hand-writing the curl call the howto doc used to require.
 * `issue_handle` is `minRole:'owner'` and always issues on behalf of the *caller* (`onBehalfOf` is
 * never a parameter — I13), so there is no principal picker, unlike the service-Handle form beside
 * it on this page.
 *
 * Scope defaults to unrestricted on both axes (howto doc: "不传 scope 时，默认拿到入口 agent 上限 ∩
 * 你的 Grant 的全集") — each axis (`ScopeChoice`) is
 * 「全部」 or 「自己选…」 with a checklist under it. Submitting with 「全部」 *omits* that `scope` key entirely
 * (never an empty array — an empty array means "zero", not "unrestricted", see
 * `issue-handle-handler.ts`'s `intersectScope`).
 *
 * The Handle is shown exactly once, in a `kit/dialog`, with copy buttons for the token and for the
 * ready-to-paste `claude mcp add` snippet from the howto doc — never stored beyond the copy action.
 * The list of live Handles and revoking one is the 「会话凭证」 card under this one (legacy 168:
 * `handles/HandlesList`, `list_handles` / `revoke_handle`); `onIssued` makes it read again.
 */
export function IssueOwnHandleSection({ http, onIssued, footnote }: IssueOwnHandleSectionProps) {
  const t = useT();
  const ttlPresets = ttlPresetDaysWithin(OWN_HANDLE_TTL_PRESET_DAYS, issueHandleMaxTtlSeconds());
  const entryCeiling = entryCeilingCapabilities();
  // G7 (closing wave C6): the shared directory (`useDirectoryNames.tsx`) — was its own
  // `useCapabilityList<GatekeeperListRow>(http, 'list_gatekeepers')`.
  const gatekeeperDirectory = useGatekeeperDirectory(http);
  const gatekeeperOptions = gatekeeperDirectory.rows ?? [];
  const gateSame = gatekeeperDirectory.same;

  // Legacy 168 ②: the shortest preset by default.
  const submitButton = useRef<HTMLButtonElement>(null);
  const [ttlDays, setTtlDays] = useState(ttlPresets[0] ?? 1);
  const [note, setNote] = useState('');
  const [capabilitiesUnrestricted, setCapabilitiesUnrestricted] = useState(true);
  const [pickedCapabilities, setPickedCapabilities] = useState<ReadonlySet<string>>(new Set());
  const [gatekeepersUnrestricted, setGatekeepersUnrestricted] = useState(true);
  const [pickedGatekeepers, setPickedGatekeepers] = useState<ReadonlySet<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [issued, setIssued] = useState<IssueHandleResult | null>(null);

  function toggleCapability(name: string): void {
    setPickedCapabilities((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function toggleGatekeeper(id: string): void {
    setPickedGatekeepers((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function submit(): Promise<void> {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const scope: {
        capabilities?: readonly string[];
        resources?: Record<string, readonly string[]>;
      } = {};
      if (!capabilitiesUnrestricted) scope.capabilities = Array.from(pickedCapabilities);
      if (!gatekeepersUnrestricted) scope.resources = { gatekeeper: Array.from(pickedGatekeepers) };
      const params: Record<string, unknown> = {
        sessionKind: 'interactive',
        ttlSeconds: ttlDays * SECONDS_PER_DAY,
        ...(Object.keys(scope).length > 0 ? { scope } : {}),
        ...(note.trim() !== '' ? { note: note.trim() } : {}),
      };
      setIssued(await http.call<IssueHandleResult>('issue_handle', params));
      onIssued?.();
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  function closeIssued(): void {
    setIssued(null);
    setNote('');
    setCapabilitiesUnrestricted(true);
    setPickedCapabilities(new Set());
    setGatekeepersUnrestricted(true);
    setPickedGatekeepers(new Set());
  }

  // A Handle with no capability can do nothing: picking none is an unfinished choice, not a scope.
  const noCapability = !capabilitiesUnrestricted && pickedCapabilities.size === 0;

  const mcpUrl = `${window.location.origin}/mcp`;
  const connectionSnippet = issued
    ? `claude mcp add --transport http nexttime "${mcpUrl}" --header "Authorization: Bearer ${issued.handle}"`
    : '';

  return (
    <div className="issue-handle-form" data-testid="issue-own-handle-section">
      <SegmentedChoice
        label={t('有效期', 'Valid for')}
        value={String(ttlDays)}
        options={ttlPresets.map((days) => ({
          value: String(days),
          label: ttlDaysLabel(days, t),
          testId: `ioh-ttl-${days}`,
        }))}
        onChange={(value) => setTtlDays(Number(value))}
        disabled={submitting}
        hint={t(
          '到期后重新签发，不能续期。',
          'Issue a new one after it expires; there is no renewal.',
        )}
      />

      <HandleNoteField
        id="ioh-note"
        value={note}
        onChange={setNote}
        disabled={submitting}
        error={error}
        example={t('例如：笔记本上的 Claude Code', 'For example: Claude Code on my laptop')}
        hint={t(
          '会写进审计，所有者、审计员和平台管理员看得到。不要写凭证。',
          'It goes into the audit log; owners, auditors and platform administrators can see it. Never put a credential here.',
        )}
      />

      <ScopeChoice
        label={t('能做什么', 'What it may do')}
        all={
          <>
            {t('智能体能用的全部（', 'All the agent may use (')}
            {/* Grows with the registry: the screenshot gate must not fail for that. */}
            <span className="tabular" data-volatile="">
              {entryCeiling.length}
            </span>
            {t(' 项）', ')')}
          </>
        }
        unrestricted={capabilitiesUnrestricted}
        onChange={setCapabilitiesUnrestricted}
        disabled={submitting}
        testId="ioh-capabilities"
        // Legacy 440: the entry ceiling is not only reads — it proposes, delegates to Workers and
        // reports too.
        hint={t(
          '包括查询、提议、委派 Worker、汇报与记录。',
          'Reading, proposing, delegating to Workers, reporting and recording.',
        )}
      >
        <div className="stack-s" data-testid="ioh-capability-list">
          {/* Legacy 439: what it does first, in the reader's language, with its description
           *  under it (no tooltip-only English); the registry name as secondary text. Grouped by
           *  the kinds the unrestricted option names (#718 UX P3). */}
          {CEILING_KINDS.map((kind) => {
            const members = entryCeiling.filter((capability) => ceilingKind(capability) === kind);
            if (members.length === 0) return null;
            return (
              <fieldset key={kind} className="stack-s" data-testid={`ioh-capability-group-${kind}`}>
                <legend className="text-2 text-small">{ceilingKindLabel(kind, t)}</legend>
                {members.map((capability) => {
                  const hint = actionHint(capability.name, t);
                  return (
                    <label className="checkbox" key={capability.name}>
                      <input
                        type="checkbox"
                        checked={pickedCapabilities.has(capability.name)}
                        onChange={() => toggleCapability(capability.name)}
                        disabled={submitting}
                      />
                      <span className="stack-s" style={{ gap: 2 }}>
                        <span>
                          {actionLabel(capability.name, t)}{' '}
                          <span className="mono text-3 text-small">{capability.name}</span>
                        </span>
                        {hint !== null ? <span className="text-3 text-small">{hint}</span> : null}
                      </span>
                    </label>
                  );
                })}
              </fieldset>
            );
          })}
        </div>
      </ScopeChoice>

      <ScopeChoice
        label={t('能用哪些系统', 'Which systems')}
        all={t('我被授权的全部', 'Every one granted to me')}
        unrestricted={gatekeepersUnrestricted}
        onChange={setGatekeepersUnrestricted}
        disabled={submitting}
        testId="ioh-gatekeepers"
        hint={t(
          '只读的调用不受这里限制，每次照常记审计。',
          'Reads are not limited here; each one is still audited.',
        )}
      >
        <div className="stack-s" data-testid="ioh-gatekeeper-list">
          {gatekeeperDirectory.rows === undefined ? (
            <p className="text-3 text-small">
              {t(
                '还没读到系统名单。一直这样的话，刷新页面再试。',
                'The list of systems has not loaded. If it stays this way, refresh the page.',
              )}
            </p>
          ) : gatekeeperOptions.length === 0 ? (
            <p className="text-3 text-small">{t('没有可选的系统。', 'No systems to choose.')}</p>
          ) : (
            gatekeeperOptions.map((row) => (
              <label className="checkbox" key={row.id}>
                <input
                  type="checkbox"
                  checked={pickedGatekeepers.has(row.id)}
                  onChange={() => toggleGatekeeper(row.id)}
                  disabled={submitting}
                />
                <span>
                  {row.name}
                  <SameNameId id={row.id} same={gateSame} />
                </span>
              </label>
            ))
          )}
        </div>
      </ScopeChoice>

      <details className="issue-handle-notes" data-testid="ioh-before">
        <summary>
          <Icon name="chevron-right" className="icon-chevron" />
          {t('签发前要知道的三件事', 'Three things to know before issuing')}
        </summary>
        <ol>
          <li>
            {/* Legacy 168 ⑤: says outright that this Handle is for clients outside the platform. */}
            {t(
              '只供平台外的客户端使用：为你自己电脑上的 Claude Code、pi 等工具签发一个会话凭证，等价于「接入指南」里手写的那次 curl 调用。平台里运行的智能体由平台自动发放凭证，不需要在这里签发。',
              'Only for clients outside the platform: issue a session credential for Claude Code, pi or another tool on your own machine — the same result the connection guide’s hand-written curl call produces. Agents running inside the platform get their credentials from the platform; nothing to issue here.',
            )}
          </li>
          {/* Legacy 147: the scope is fixed when the Handle is issued (`issue_handle` intersects the
           *  entry ceiling and the caller's gates at that moment), so what is added later never
           *  reaches a Handle already handed out. */}
          <li data-testid="ioh-reissue-note">
            {t(
              '能力范围和可用的门在签发时就定下了：之后才授权给你的门、平台升级后新增的能力，已签发的会话凭证都用不上，要用就重新签发一个。用多久选多久，越短越安全。只读调用不受「能用哪些系统」限制：本工作区启用的系统都能读（每次调用照旧审计）；那里只收窄执行类动作的授权。',
              'The capability scope and the gates are fixed when the session credential is issued: a gate granted to you later, or a capability a platform upgrade adds, is not available to a session credential already issued — issue a new one to use it. Pick only as long as you need; shorter is safer. Reads are not limited by “Which systems”: every system enabled in this workspace can be read (each call is still audited); it only narrows the grant for write actions.',
            )}
          </li>
          <li data-testid="ioh-note-readers">
            {t('备注：', 'The note: ')}
            {handleNoteHint(t)}
          </li>
        </ol>
      </details>

      {error !== null && !isNoteRefused(error) ? (
        <ErrorBanner
          error={error}
          title={t('无法签发', 'Could not issue the session credential')}
        />
      ) : null}

      <div className="issue-handle-foot">
        <span className="text-3 text-small">{footnote}</span>
        <div className="issue-handle-submit">
          <StillNeeded
            items={noCapability ? [t('至少选一项能力', 'at least one capability')] : []}
            hidden={submitting}
            testId="ioh-still-needed"
          />
          <Button
            ref={submitButton}
            variant="primary"
            onClick={() => void submit()}
            disabled={submitting || noCapability}
            data-testid="ioh-submit"
          >
            {submitting ? t('签发中…', 'Issuing…') : t('签发凭证', 'Issue')}
          </Button>
        </div>
      </div>

      <Dialog open={issued !== null} onOpenChange={(open) => !open && closeIssued()}>
        {issued ? (
          <DialogContent
            // The button that opened it was disabled while it ran, which dropped its focus.
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              submitButton.current?.focus();
            }}
            data-testid="issue-own-handle-dialog"
          >
            <DialogHeader>
              <DialogTitle>{t('你的会话凭证', 'Your session credential')}</DialogTitle>
              <DialogDescription>
                {t(
                  '只显示这一次，控制台不会保存它；复制后交给要用它的运行时。',
                  'Shown once — the console never stores it. Copy it now and hand it to the runtime that will use it.',
                )}
              </DialogDescription>
            </DialogHeader>
            <IssuedSession
              shortId={issued.sessionShortId}
              note={issued.sessionNote}
              testId="issue-own-handle-session"
            />
            <p className="text-small" style={{ margin: 0 }} data-testid="issue-own-handle-scope">
              {issuedScopeText(issued.scope, gatekeeperDirectory.names, t)}
            </p>
            <Notice tone="warn">
              {t(
                `到期时间：${new Date(issued.expiresAt).toLocaleString()}`,
                `Expires: ${new Date(issued.expiresAt).toLocaleString()}`,
              )}
            </Notice>
            <div className="stack-s">
              <span className="field-label">{t('会话凭证', 'Session credential')}</span>
              <div className="code-block row" style={{ justifyContent: 'space-between' }}>
                <span className="mono" data-testid="issue-own-handle-token">
                  {issued.handle}
                </span>
                <CopyButton text={issued.handle} label="handle" />
              </div>
            </div>
            <div className="stack-s">
              <span className="field-label">
                {t('Claude Code 接入命令', 'Claude Code connection command')}
              </span>
              <div className="code-block row" style={{ justifyContent: 'space-between' }}>
                <span className="mono" data-testid="issue-own-handle-snippet">
                  {connectionSnippet}
                </span>
                <CopyButton text={connectionSnippet} label="snippet" />
              </div>
            </div>
            <DialogFooter>
              <Button variant="primary" onClick={closeIssued} data-testid="issue-own-handle-done">
                {t('我已保存', 'I have saved it')}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}
