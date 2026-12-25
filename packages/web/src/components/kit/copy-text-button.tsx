import { useEffect, useState } from 'react';
import { cn } from '../../lib/cn.js';
import { useT } from '../../lib/i18n.js';
import { Icon } from './icon.js';

export interface CopyTextButtonProps {
  /** What goes to the clipboard, read when the button is pressed. */
  readonly read: () => string;
  /** What the button copies, in the current language — its accessible name ("复制代码"). */
  readonly name: string;
  readonly className?: string;
}

/**
 * components/kit/copy-text-button: 「复制」 with its icon and its word, for a text the reader sees — a
 * code block, a table. It says 「已复制」 in its own place for a moment and once to a screen reader;
 * nothing else moves. (`kit/copy-button` is the icon alone, for one bare value.)
 */
export function CopyTextButton({ read, name, className }: CopyTextButtonProps) {
  const t = useT();
  const [outcome, setOutcome] = useState<'copied' | 'refused' | null>(null);

  useEffect(() => {
    if (outcome === null) return;
    const timer = setTimeout(() => setOutcome(null), outcome === 'copied' ? 1500 : 4000);
    return () => clearTimeout(timer);
  }, [outcome]);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(read());
      setOutcome('copied');
    } catch {
      setOutcome('refused');
    }
  }

  const said =
    outcome === 'copied'
      ? t('已复制', 'Copied')
      : outcome === 'refused'
        ? t('浏览器不允许复制', 'The browser refused to copy')
        : '';
  return (
    <>
      <button
        type="button"
        className={cn('text-action', className)}
        aria-label={name}
        data-outcome={outcome ?? undefined}
        onClick={() => void copy()}
      >
        <Icon name={outcome === 'copied' ? 'check' : 'copy'} size="s" />
        {said === '' ? t('复制', 'Copy') : said}
      </button>
      <output className="visually-hidden">{said}</output>
    </>
  );
}
