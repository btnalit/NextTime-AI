import { useEffect, useState } from 'react';
import { useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { Icon } from '../kit/icon.js';

/**
 * components/approvals/NudgeButton (design review P1-9): 「复制催办消息」 — beside 「要由谁批准」,
 * for a reader who cannot decide the request themselves: copies a one-line message with the link
 * to the request (`lib/nudge`), to send to whoever can. Says 「已复制」 for a moment after; where
 * the browser refuses the clipboard (a plain-http origin) it says so instead of pretending, and puts
 * the message beside the button as text to select — the page has no other copy of it.
 */
export function NudgeButton({ text, testId }: { readonly text: string; readonly testId?: string }) {
  const t = useT();
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = setTimeout(() => setState('idle'), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const button = (
    <Button
      variant="secondary"
      size="s"
      onClick={() => {
        if (navigator.clipboard === undefined) {
          setState('failed');
          return;
        }
        navigator.clipboard
          .writeText(text)
          .then(() => setState('copied'))
          .catch(() => setState('failed'));
      }}
      data-testid={testId}
    >
      <Icon name={state === 'copied' ? 'check' : 'copy'} size="s" />
      <span aria-live="polite">
        {state === 'copied'
          ? t('已复制', 'Copied')
          : state === 'failed'
            ? t(
                '浏览器不让复制，请手动复制下面这段',
                'The browser blocked copying — copy this by hand',
              )
            : t('复制催办消息', 'Copy a reminder')}
      </span>
    </Button>
  );
  if (state !== 'failed') return button;
  return (
    <span className="nudge-fallback">
      {button}
      <span
        className="nudge-text"
        data-testid={testId !== undefined ? `${testId}-text` : undefined}
      >
        {text}
      </span>
    </span>
  );
}
