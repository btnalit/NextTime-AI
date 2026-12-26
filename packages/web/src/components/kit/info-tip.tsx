import * as PopoverPrimitive from '@radix-ui/react-popover';
import {
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { cn } from '../../lib/cn.js';
import { useT } from '../../lib/i18n.js';

export interface InfoTipProps {
  /** What the tip explains, in the current language: the trigger is named after it
   *  ("关于「审批策略」" / "About “Approval policy”"), so a screen reader knows which setting the
   *  "!" belongs to without seeing the layout. Empty falls back to "关于这一项" / "About this". */
  readonly topic: string;
  /** The tip: one or two short sentences (about 40 Chinese characters). Plain text on purpose: a
   *  hover surface is no place for a link or a button, and anything a person must know to use the
   *  setting safely belongs in the visible hint under the field, not here. */
  readonly children: string;
  readonly side?: 'top' | 'right' | 'bottom' | 'left';
  readonly className?: string;
}

const OPEN_DELAY_MS = 120;
const CLOSE_DELAY_MS = 160;

/** Marks the "!" itself, so a dialog opening on its first field can step past it
 *  (`kit/discard-guard`'s `GuardedDialogContent`). */
export const INFO_TIP_TRIGGER_ATTR = 'data-info-tip-trigger';

/** Whether the reader's latest key was Tab. A tip opens on focus only when they tabbed onto it — not
 *  when a dialog focuses it on opening, nor after a click (#1671 review P2-2: the quota and service
 *  credential drawers opened with their tip already showing). One listener pair for every tip. */
let lastKeyWasTab = false;
let trackingKeys = false;
function trackTabKey(): void {
  if (trackingKeys || typeof document === 'undefined') return;
  trackingKeys = true;
  document.addEventListener(
    'keydown',
    (event) => {
      lastKeyWasTab = event.key === 'Tab';
    },
    true,
  );
  document.addEventListener(
    'pointerdown',
    () => {
      lastKeyWasTab = false;
    },
    true,
  );
}

/** What `TipPopover` puts on the control that opens the tip. */
export interface TipTriggerProps {
  readonly ref: RefObject<HTMLButtonElement>;
  readonly 'aria-expanded': boolean;
  readonly 'data-pinned': 'true' | undefined;
  readonly onPointerEnter: (event: PointerEvent) => void;
  readonly onPointerLeave: (event: PointerEvent) => void;
  readonly onPointerDown: () => void;
  readonly onFocus: () => void;
  readonly onBlur: () => void;
  readonly onClick: (event: MouseEvent) => void;
}

/**
 * The one way a short explanation opens in this console (legacy 1143), whatever it hangs on — the
 * "!" (`InfoTip`), a label (`InfoLabel`), an icon button that cannot be used now
 * (`chat/ComposerAttachments`):
 *
 * - a mouse resting on it (after a short delay, so sweeping past does not flash it);
 * - keyboard focus (Tab onto it shows it; Tab away hides it) — only a Tab: a dialog that focuses
 *   it as it opens, or a click, does not;
 * - a click or a tap, which pins it open until the next click, Escape, or a click elsewhere. A
 *   touch screen has no hover, so this is the only way in there.
 *
 * The popup is `aria-hidden`: the trigger names the same text with `aria-describedby`, so a screen
 * reader reads it on focus whether or not the popup is shown, and not twice. Focus never moves into
 * the popup.
 */
export function TipPopover({
  tip,
  side = 'top',
  trigger,
}: {
  readonly tip: string;
  readonly side?: 'top' | 'right' | 'bottom' | 'left';
  /** Renders the control, a real `<button>`, with these props on it. */
  readonly trigger: (props: TipTriggerProps) => ReactElement;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDown = useRef(false);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);

  function clearTimer(): void {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }

  function later(next: boolean, delay: number): void {
    clearTimer();
    timer.current = setTimeout(() => {
      timer.current = null;
      setOpen(next);
    }, delay);
  }

  function close(): void {
    clearTimer();
    setPinned(false);
    setOpen(false);
  }

  useEffect(() => {
    trackTabKey();
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <PopoverPrimitive.Anchor asChild>
        {trigger({
          ref: triggerRef,
          'aria-expanded': open,
          'data-pinned': pinned ? 'true' : undefined,
          onPointerEnter: (event) => {
            if (event.pointerType === 'touch' || pinned) return;
            later(true, OPEN_DELAY_MS);
          },
          onPointerLeave: (event) => {
            if (event.pointerType === 'touch' || pinned) return;
            later(false, CLOSE_DELAY_MS);
          },
          onPointerDown: () => {
            pointerDown.current = true;
          },
          onFocus: () => {
            // A click focuses the button too; the click itself decides what happens then. Focus
            // that did not come from Tab (a dialog opening on it) leaves the tip shut.
            if (pointerDown.current || !lastKeyWasTab) return;
            clearTimer();
            setOpen(true);
          },
          onBlur: () => {
            pointerDown.current = false;
            close();
          },
          onClick: (event) => {
            event.stopPropagation();
            pointerDown.current = false;
            clearTimer();
            if (open && pinned) {
              close();
              return;
            }
            setPinned(true);
            setOpen(true);
          },
        })}
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          side={side}
          sideOffset={6}
          collisionPadding={8}
          aria-hidden="true"
          data-info-tip=""
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            // The trigger's own click toggles; do not let "outside" close it first.
            if (triggerRef.current?.contains(event.target as Node)) event.preventDefault();
          }}
          onPointerEnter={() => {
            if (!pinned) clearTimer();
          }}
          onPointerLeave={() => {
            if (!pinned) later(false, CLOSE_DELAY_MS);
          }}
          className="z-50 max-w-72 whitespace-pre-line rounded-s border border-border bg-surface-1 px-3 py-2 text-12 leading-relaxed text-text shadow-1"
        >
          {tip}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

function TipMark({ size }: { readonly size: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.75" />
      <path
        d="M12 7.5v5.5M12 16.25v.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * components/kit/info-tip (console redesign, the "!" next to a complex setting): a small round
 * "!" that shows a short explanation, opened as `TipPopover` says. The text is also kept in a
 * visually hidden element the button points at with `aria-describedby`.
 *
 * Muted, not the warning colour: it marks "there is more to know here", not "something is wrong".
 * The hit area is 24×24 (WCAG 2.2 target size) around a 14px glyph.
 */
export function InfoTip({ topic, children, side = 'top', className }: InfoTipProps) {
  const t = useT();
  const descriptionId = useId();
  const name =
    topic.length > 0 ? t(`关于「${topic}」`, `About “${topic}”`) : t('关于这一项', 'About this');
  return (
    <TipPopover
      tip={children}
      side={side}
      trigger={(props) => (
        <button
          type="button"
          {...props}
          aria-label={name}
          aria-describedby={descriptionId}
          {...{ [INFO_TIP_TRIGGER_ATTR]: '' }}
          className={cn(
            'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full align-middle text-text-3 hover:text-text focus-visible:text-text',
            className,
          )}
        >
          <TipMark size={14} />
          <span id={descriptionId} className="visually-hidden">
            {children}
          </span>
        </button>
      )}
    />
  );
}

export interface InfoLabelProps {
  /** The label itself, in words: it is the button's name. */
  readonly children: ReactNode;
  /** Why it says so, or what to do about it — a sentence or two of plain text. */
  readonly tip: string;
  /** The label's own look (`chip chip-s chip-warn`, `tag`, `text-3`…), unchanged by the tip. */
  readonly className?: string;
  readonly side?: 'top' | 'right' | 'bottom' | 'left';
  readonly testId?: string;
  /** The label's `data-*` attributes (`data-status`, `data-tone`…). */
  readonly data?: Readonly<Record<`data-${string}`, string | undefined>>;
}

/**
 * components/kit/info-tip `InfoLabel` (legacy 1143): a short label — a chip in a table, a mark on
 * an audit row — that says more when hovered, reached with Tab, or tapped. It takes the place of a
 * `title` on a `<span>`, which a touch screen and a keyboard never show. The same "!" as `InfoTip`,
 * inside the label, says there is something to open.
 *
 * Where there is room, write the sentence out instead. Not inside another control (a list row that
 * is one button, a `<label>`, a link): there the label stays plain and what the row opens says it.
 * `info-label.guard.test.ts` keeps sentences out of `title`.
 */
export function InfoLabel({ children, tip, className, side, testId, data }: InfoLabelProps) {
  const descriptionId = useId();
  return (
    <>
      <TipPopover
        tip={tip}
        side={side}
        trigger={(props) => (
          <button
            type="button"
            {...props}
            {...data}
            aria-describedby={descriptionId}
            className={cn('info-label', className)}
            data-testid={testId}
          >
            {children}
            <TipMark size={12} />
          </button>
        )}
      />
      {/* Outside the button, so its name stays the label's own words; `hidden` still describes. */}
      <span id={descriptionId} hidden>
        {tip}
      </span>
    </>
  );
}

/** Inline label text with its "!" right after it — the review's rule (§7: beside the label, never
 *  at the end of the row). Never inside a heading, a `<label>` or a dialog title: the button's name
 *  would join theirs (a page's <h1> read as 「审计 关于「审计」」). Those take the "!" beside them —
 *  `PageHeader`'s and `DashboardCard`'s `titleInfo`, `kit/Field`'s `info` — and
 *  `info-tip.guard.test.ts` holds the components to it. */
export function WithInfoTip({
  children,
  topic,
  tip,
  testId,
}: {
  readonly children: ReactNode;
  readonly topic: string;
  readonly tip: string;
  readonly testId?: string;
}) {
  return (
    <span className="with-info-tip" data-testid={testId}>
      {children}
      <InfoTip topic={topic} className="field-info">
        {tip}
      </InfoTip>
    </span>
  );
}
