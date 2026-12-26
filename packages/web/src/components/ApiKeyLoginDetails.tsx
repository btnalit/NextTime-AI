import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { describeError } from '../lib/errors.js';
import { useT } from '../lib/i18n.js';
import { Icon } from './kit/icon.js';
import { Button } from './ui/Button.js';
import { ErrorBanner } from './ui/ErrorBanner.js';
import { Field, Input, describedBy } from './ui/Field.js';

export interface ApiKeyLoginDetailsProps {
  readonly onLogin: (apiKey: string) => void;
  readonly pending: boolean;
  readonly error: unknown | null;
  /** Extra footer copy appended after the standard "Your key is issued by..." line — currently
   *  only `LoginPage` uses this, to point a key-only sign-in at the `/me/account` claim form. */
  readonly footerExtra?: ReactNode;
  /** Starts unfolded with the key box focused — legacy 658: back at sign-in because the key
   *  stopped working, the key form is where the person is headed. Only the first render reads it;
   *  the person folds it as usual. */
  readonly defaultOpen?: boolean;
}

/**
 * components/ApiKeyLoginDetails: the pre-S4.1 API-key sign-in, a collapsed `<details>` on
 * `LoginPage` (the primary password login) — so a reader who already holds an API key, or an e2e
 * spec that only ever had one, never has to go through password login to reach the console.
 * `onLogin`/`pending`/`error` are owned by `App.tsx`, which runs the multi-step WS connect +
 * authenticate — unlike the single-fetch password flow, this is not self-contained.
 */
export function ApiKeyLoginDetails({
  onLogin,
  pending,
  error,
  footerExtra,
  defaultOpen = false,
}: ApiKeyLoginDetailsProps) {
  const t = useT();
  const [apiKey, setApiKey] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [initiallyOpen] = useState(defaultOpen);
  // UX P3-1 on #1023: unfolded under the password form, the key box sits below the fold at phone
  // width — the person is taken to it, focused, rather than left to find it.
  const keyInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!initiallyOpen) return;
    keyInput.current?.focus();
    keyInput.current?.scrollIntoView?.({ block: 'center' });
  }, [initiallyOpen]);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed || pending) return;
    onLogin(trimmed);
  }

  const described = error === null || error === undefined ? null : describeError(error);
  const unauthorized = described?.code === 'unauthorized';

  return (
    <details className="api-key-login" open={initiallyOpen || undefined}>
      <summary data-testid="api-key-login-toggle">
        <Icon name="chevron-right" size="s" />
        {t('用 API key 登录', 'Use an API key instead')}
      </summary>
      <form className="stack" onSubmit={handleSubmit} noValidate>
        <Field
          id="api-key"
          label="API key"
          required
          error={
            unauthorized
              ? t(
                  '这把 key 没有被接受：请确认复制完整、没有多余空格，并且这把 key 还没有被吊销。',
                  'This key was not accepted — check it was copied completely, without extra spaces, and has not been revoked.',
                )
              : null
          }
        >
          <div className="input-group">
            <Input
              ref={keyInput}
              id="api-key"
              name="api-key"
              type={revealed ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              disabled={pending}
              placeholder="sk-..."
              invalid={unauthorized}
              aria-describedby={describedBy('api-key', false, unauthorized)}
              mono
            />
            <Button
              variant="ghost"
              size="s"
              icon={revealed ? 'eye-off' : 'eye'}
              iconOnly
              aria-label={revealed ? t('隐藏密钥', 'Hide key') : t('显示密钥', 'Show key')}
              aria-pressed={revealed}
              onClick={() => setRevealed((value) => !value)}
              disabled={pending}
            />
          </div>
        </Field>

        {described && !unauthorized ? (
          <ErrorBanner error={error} title={t('无法登录', 'Could not sign in')} />
        ) : null}

        {/* ux-lint-allow-disabled: one field — the API key box is empty. */}
        <Button
          type="submit"
          variant="primary"
          loading={pending}
          disabled={apiKey.trim().length === 0}
          data-testid="api-key-login-submit"
        >
          {t('用这把 key 登录', 'Sign in with this key')}
        </Button>

        <p className="login-footer">
          <span>
            {t(
              '密钥由工作区所有者签发，只保存在本次会话里，登出后即失效。',
              'Your key is issued by the workspace owner and is kept in this tab only until you sign out.',
            )}
          </span>
          {footerExtra ? <span>{footerExtra}</span> : null}
        </p>
      </form>
    </details>
  );
}
