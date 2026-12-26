import { useEffect, useState } from 'react';
import { cn } from '../../lib/cn.js';
import { useT } from '../../lib/i18n.js';
import { type RenderedCopy, writeToClipboard } from '../../lib/message-copy.js';
import { Icon } from './icon.js';

export type CopyOutcome = 'copied' | 'refused' | null;

/** One copying at a time, and what came of it for a moment. `copy` also answers what came of that
 *  one press, for a caller that does something of its own each time. */
export function useCopy(): {
  readonly outcome: CopyOutcome;
  readonly copy: (value: string | RenderedCopy) => Promise<'copied' | 'refused'>;
} {
  const [outcome, setOutcome] = useState<CopyOutcome>(null);

  useEffect(() => {
    if (outcome === null) return;
    const timer = setTimeout(() => setOutcome(null), outcome === 'copied' ? 1500 : 4000);
    return () => clearTimeout(timer);
  }, [outcome]);

  async function copy(value: string | RenderedCopy): Promise<'copied' | 'refused'> {
    try {
      await writeToClipboard(value);
      setOutcome('copied');
      return 'copied';
    } catch {
      setOutcome('refused');
      return 'refused';
    }
  }
  return { outcome, copy };
}

export interface CopyActionProps {
  /** What the button copies, in the current language — its accessible name ("复制代码"). */
  readonly name: string;
  readonly outcome: CopyOutcome;
  readonly onCopy: () => void;
  readonly className?: string;
}

/** 「复制」 with its icon and its word. It says 「已复制」 in its own place for a moment and once to a
 *  screen reader; nothing else moves. */
export function CopyAction({ name, outcome, onCopy, className }: CopyActionProps) {
  const t = useT();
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
        onClick={onCopy}
      >
        <Icon name={outcome === 'copied' ? 'check' : 'copy'} size="s" />
        {said === '' ? t('复制', 'Copy') : said}
      </button>
      <output className="visually-hidden">{said}</output>
    </>
  );
}

export interface CopyTextButtonProps {
  /** What goes to the clipboard, read when the button is pressed. */
  readonly read: () => string | RenderedCopy;
  readonly name: string;
  readonly className?: string;
}

/**
 * components/kit/copy-text-button: `CopyAction` for a text the reader sees — a code block, a table,
 * a message. (`kit/copy-button` is the icon alone, for one bare value.)
 */
export function CopyTextButton({ read, name, className }: CopyTextButtonProps) {
  const { outcome, copy } = useCopy();
  return (
    <CopyAction
      name={name}
      outcome={outcome}
      onCopy={() => void copy(read())}
      className={className}
    />
  );
}
