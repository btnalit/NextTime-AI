import { type FormEvent, useState } from 'react';
import { type MeResult, bindApiKey } from '../lib/auth-api.js';
import { HttpError } from '../lib/http-client.js';
import { type Translate, useT } from '../lib/i18n.js';
import { Button } from './ui/Button.js';
import { Card } from './ui/Card.js';
import { ErrorBanner } from './ui/ErrorBanner.js';
import { Field, Input } from './ui/Field.js';

export interface BindApiKeyFormProps {
  readonly onBound: (result: MeResult) => void;
  /** Console redesign batch 2: the form alone, for 设置 · 安全, which titles its own row. */
  readonly bare?: boolean;
  /** Injectable `fetch` for tests — see `lib/auth-api.ts`'s own module doc comment. */
  readonly fetchImpl?: typeof fetch;
}

/** Kernel wire code → the bilingual copy this form shows for a bind failure
 *  (`auth-routes.ts` `POST /api/auth/bind-api-key`). Anything else falls back to the kernel's own
 *  message via `ErrorBanner`. */
function bindErrorMessage(err: unknown, t: Translate): string | null {
  if (!(err instanceof HttpError) || err.kind !== 'capability_error') return null;
  switch (err.code) {
    case 'invalid_api_key':
      return t(
        '这把 API key 不属于任何成员，请检查有没有多复制或少复制字符',
        'That API key does not belong to any member — check it was copied completely',
      );
    case 'already_claimed':
      return t(
        '这把 key 属于另一个已经设置了密码的账户，不能合并',
        'That key belongs to another account that already has a password, so it cannot be merged',
      );
    case 'already_member':
      return t('你已经是该工作区的成员了', 'You are already a member of that workspace');
    // Legacy 727: the kernel tried a few times and the key moved to another account each time.
    case 'bind_contended':
      return t(
        '绑定期间这把 key 一直被别的操作移到其他账户（有人同时在绑定或合并它），这次没有绑定，什么也没有改。稍后再点一次「绑定」。',
        'Another operation kept moving that key to a different account while it was being bound (someone binding or merging it at the same time). Nothing was changed — try Bind again in a moment.',
      );
    default:
      return null;
  }
}

/**
 * components/BindApiKeyForm: cookie-authenticated "fold a pre-existing API key's workspace
 * membership into my account" (S4.1 revised; `POST /api/auth/bind-api-key`, `lib/auth-api.ts`).
 * Shared by `NoWorkspacePage` (the pre-created `admin`'s first-login screen, or anyone else who
 * signed in with a password but still holds a separate API key from before) and `AccountPage`
 * (cookie mode, to bind additional keys at any time). Unlike `ClaimPasswordCard`
 * (`AccountPage.tsx`) this never mints a new session — the caller already has one — so it only
 * ever returns the caller's refreshed `{user, memberships}`.
 */
export function BindApiKeyForm({ onBound, fetchImpl, bare = false }: BindApiKeyFormProps) {
  const t = useT();
  const [apiKey, setApiKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await bindApiKey(trimmed, fetchImpl);
      setApiKey('');
      onBound(result);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  const inline = bindErrorMessage(error, t);

  const form = (
    <form className="stack" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <Field
        id="bind-api-key"
        label="API key"
        required
        hint={t(
          '把这把 key 所属的工作区成员资格归到当前账户；之后用密码登录即可进入该工作区。',
          "Moves this key's workspace membership onto your account; afterwards you can sign in with your password to reach that workspace.",
        )}
      >
        <Input
          id="bind-api-key"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          disabled={submitting}
          placeholder="sk-..."
          mono
        />
      </Field>

      {inline ? (
        <p className="field-error" role="alert">
          {inline}
        </p>
      ) : error !== null ? (
        <ErrorBanner error={error} title={t('无法绑定', 'Could not bind the key')} />
      ) : null}

      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {/* S8 W1-A11 (audit L2): secondary — on 我的账户 this is the third of three independent
         *  forms sharing one view (`DisplayNameCard`'s "保存" stays the one ink primary there);
         *  on 概览 it renders standalone with no competing primary either way. */}
        {/* ux-lint-allow-disabled: one field — the API key box is empty. */}
        <Button type="submit" variant="secondary" loading={submitting} disabled={!apiKey.trim()}>
          {t('绑定', 'Bind')}
        </Button>
      </div>
    </form>
  );
  return bare ? (
    form
  ) : (
    <Card title={t('绑定已有 API key', 'Bind an existing API key')}>{form}</Card>
  );
}
