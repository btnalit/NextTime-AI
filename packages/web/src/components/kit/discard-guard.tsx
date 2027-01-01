import * as AlertDialogPrimitive from '@radix-ui/react-alert-dialog';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  type ComponentPropsWithoutRef,
  type ElementRef,
  type ForwardedRef,
  type ReactNode,
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';
import { cn } from '../../lib/cn.js';
import { useT } from '../../lib/i18n.js';
import { isInToasts } from '../../lib/toast-region.js';
import { Button, type ButtonProps } from './button.js';
import { focusOrigin } from './focus-origin.js';
import { INFO_TIP_TRIGGER_ATTR } from './info-tip.js';

/**
 * components/kit/discard-guard (legacy 497, coordinator's rule of 2026-10-29): a drawer whose form
 * was edited does not close on a stray Escape, outside click or 取消 — it asks 「放弃未保存的内容？」
 * first, focus on 继续编辑. One that was not edited closes as before. Both drawers — `kit/sheet`'s
 * `SheetContent` and the legacy `components/ui/Drawer` — use it, so every form in one gets the rule
 * without wiring of its own; a form's own 取消 asks through `useGuardedClose`.
 *
 * "Edited" means a field the person changed still holds something other than what it held before
 * they touched it, and is still on the page:
 * - a field is one inside a `<form>` or a `data-discard-guard` container (a form built without a
 *   `<form>`). A control that applies itself at once (a workspace's switch, a gate checkbox) is
 *   in neither: there is nothing unsaved to lose. One that only narrows or navigates what the
 *   drawer shows (a search box, a pick list for a purge) sits under `data-no-discard-guard`;
 * - typing something and deleting it again, or a form that clears itself after saving, is not an
 *   edit; a form submitted and replaced by its result (a draft proposed) is gone from the page.
 *
 * A form whose edits the page's fields do not show — a filter can take a changed row off the page,
 * a button can change many at once — says so itself: `data-unsaved` on its element while it has any.
 *
 * A secret shown once (a new API key), under `data-shown-once`, is the other thing a stray close
 * loses for good: the same guard asks, in its own words, until the reader has said they copied it.
 */
const FIELD = 'input, select, textarea';
const NOT_A_VALUE = new Set(['hidden', 'button', 'submit', 'reset', 'image']);

type FieldElement = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function asField(target: EventTarget | null): FieldElement | null {
  if (
    !(target instanceof HTMLInputElement) &&
    !(target instanceof HTMLSelectElement) &&
    !(target instanceof HTMLTextAreaElement)
  ) {
    return null;
  }
  if (target instanceof HTMLInputElement && NOT_A_VALUE.has(target.type)) return null;
  if (target.closest('form, [data-discard-guard]') === null) return null;
  if (target.closest('[data-no-discard-guard]') !== null) return null;
  return target;
}

/** The form that says it has unsaved edits, while it does. */
function unsaved(root: HTMLElement | null): HTMLElement | null {
  return root?.querySelector<HTMLElement>('[data-unsaved]') ?? null;
}

/** What a drawer shows once and never again, while it does. */
function shownOnce(root: HTMLElement | null): HTMLElement | null {
  return root?.querySelector<HTMLElement>('[data-shown-once]') ?? null;
}

function fieldValue(field: FieldElement): string {
  if (field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio')) {
    return String(field.checked);
  }
  if (field instanceof HTMLSelectElement && field.multiple) {
    return Array.from(field.selectedOptions, (option) => option.value).join('\n');
  }
  return field.value;
}

export interface DiscardGuard {
  /** Watch a drawer's element for edits; returns the detach. DOM events, not React's, so a detail
   *  portaled into the drawer (as `kit/master-detail` does) counts too. */
  readonly attach: (element: HTMLElement) => () => void;
  /** Whether a field the person changed still differs from what it held before, on the page, or a
   *  secret shown once is still on it. */
  readonly edited: () => boolean;
  /** Forget earlier edits — the drawer (re)opened. */
  readonly reset: () => void;
  /** Run `close` now, or once the person confirms discarding what they edited. */
  readonly guard: (close: () => void) => void;
  /** The confirmation, rendered inside the drawer. */
  readonly confirm: ReactNode;
}

export function useDiscardGuard(): DiscardGuard {
  const t = useT();
  // Fields the person changed, and what each held before they did.
  const touched = useRef(new Set<FieldElement>());
  // The field edited last — where 继续编辑 returns when the question came from a click on the
  // overlay, which leaves focus on <body> (#794 UX R-1).
  const lastEdited = useRef<FieldElement | null>(null);
  const before = useRef(new WeakMap<FieldElement, string>());
  const attached = useRef<HTMLElement | null>(null);
  const [pending, setPending] = useState<(() => void) | null>(null);
  const [askingAboutSecret, setAskingAboutSecret] = useState(false);
  // What had focus when the question opened — 继续编辑 hands it back there.
  const returnTo = useRef<Element | null>(null);
  const note = useCallback((root: Element) => {
    const fields = root.matches(FIELD) ? [root] : Array.from(root.querySelectorAll(FIELD));
    for (const element of fields) {
      const field = asField(element);
      if (field !== null && !touched.current.has(field) && !before.current.has(field)) {
        before.current.set(field, fieldValue(field));
      }
    }
  }, []);
  const reset = useCallback(() => {
    touched.current.clear();
    lastEdited.current = null;
    before.current = new WeakMap();
    if (attached.current !== null) note(attached.current);
  }, [note]);
  const attach = useCallback(
    (element: HTMLElement) => {
      attached.current = element;
      note(element);
      // A field rendered later (a step, a row added) is noted as it first appears; one focused
      // is noted again then, so a value filled in by the page (a loaded default) is its "before".
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) if (node instanceof Element) note(node);
        }
      });
      observer.observe(element, { childList: true, subtree: true });
      const onFocus = (event: Event) => {
        const field = asField(event.target);
        if (field !== null && !touched.current.has(field))
          before.current.set(field, fieldValue(field));
      };
      const onEdit = (event: Event) => {
        const field = asField(event.target);
        if (field === null) return;
        touched.current.add(field);
        lastEdited.current = field;
      };
      element.addEventListener('focusin', onFocus, true);
      element.addEventListener('input', onEdit, true);
      element.addEventListener('change', onEdit, true);
      return () => {
        observer.disconnect();
        element.removeEventListener('focusin', onFocus, true);
        element.removeEventListener('input', onEdit, true);
        element.removeEventListener('change', onEdit, true);
        if (attached.current === element) attached.current = null;
      };
    },
    [note],
  );
  const edited = useCallback(
    () =>
      shownOnce(attached.current) !== null ||
      unsaved(attached.current) !== null ||
      [...touched.current].some(
        (field) => field.isConnected && fieldValue(field) !== before.current.get(field),
      ),
    [],
  );
  const guard = useCallback(
    (close: () => void) => {
      if (!edited()) {
        close();
        return;
      }
      const active = document.activeElement;
      returnTo.current =
        active !== null && active !== document.body && attached.current?.contains(active)
          ? active
          : (lastEdited.current ??
            shownOnce(attached.current)?.querySelector<HTMLElement>('button') ??
            unsaved(attached.current)?.querySelector<HTMLElement>(FIELD) ??
            null);
      setAskingAboutSecret(shownOnce(attached.current) !== null);
      setPending(() => close);
    },
    [edited],
  );
  const confirm = (
    <AlertDialogPrimitive.Root
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) setPending(null);
      }}
    >
      {pending !== null ? (
        <AlertDialogPrimitive.Portal>
          <AlertDialogPrimitive.Overlay className="fixed inset-0 z-50 bg-overlay" />
          <AlertDialogPrimitive.Content
            data-testid="discard-confirm"
            onEscapeKeyDown={(event) => {
              // Escape answers this question (继续编辑) — it never also reaches a legacy
              // `components/ui/Drawer`'s own document listener around it.
              event.stopPropagation();
            }}
            onCloseAutoFocus={(event) => {
              // Radix would hand focus to a trigger this question has none of (<body>): back to
              // where the person was editing instead. After 放弃 that is gone with the drawer,
              // whose own close places focus.
              event.preventDefault();
              const back = returnTo.current;
              returnTo.current = null;
              if (!(back instanceof HTMLElement) || !back.isConnected) return;
              back.focus();
              // The field edited last may stand in a step that is not shown now.
              if (document.activeElement !== back) attached.current?.focus();
            }}
            className={cn(
              'fixed left-1/2 top-1/2 z-50 flex w-[min(24rem,calc(100vw-24px))] -translate-x-1/2',
              '-translate-y-1/2 flex-col gap-3 rounded-l border border-border bg-surface-1 p-5 shadow-1',
            )}
          >
            <AlertDialogPrimitive.Title className="text-16 font-semibold text-text">
              {askingAboutSecret
                ? t('已经复制好了吗？', 'Have you copied it?')
                : t('放弃未保存的内容？', 'Discard unsaved changes?')}
            </AlertDialogPrimitive.Title>
            <AlertDialogPrimitive.Description className="text-13 text-text-2">
              {askingAboutSecret
                ? t(
                    '这一串只显示这一次，关闭后不会再出现。没有复制的话，只能重新生成一个。',
                    'This is shown only once and will not appear again after closing. Without a copy, you would have to generate a new one.',
                  )
                : t(
                    '关闭后，这里填写或改动的内容不会保留。',
                    'Once closed, what you filled in or changed here is not kept.',
                  )}
            </AlertDialogPrimitive.Description>
            <div className="flex flex-row-reverse flex-wrap gap-2">
              {/* Radix focuses Cancel first: an Enter typed out of habit keeps the edits. */}
              <AlertDialogPrimitive.Cancel asChild>
                <Button variant="primary" size="s" data-testid="discard-confirm-keep">
                  {askingAboutSecret
                    ? t('回去复制', 'Go back and copy')
                    : t('继续编辑', 'Keep editing')}
                </Button>
              </AlertDialogPrimitive.Cancel>
              <AlertDialogPrimitive.Action asChild>
                <Button
                  variant="danger"
                  size="s"
                  data-testid="discard-confirm-discard"
                  onClick={() => {
                    const close = pending;
                    touched.current.clear();
                    setPending(null);
                    close?.();
                  }}
                >
                  {askingAboutSecret ? t('已复制，关闭', 'Copied, close') : t('放弃', 'Discard')}
                </Button>
              </AlertDialogPrimitive.Action>
            </div>
          </AlertDialogPrimitive.Content>
        </AlertDialogPrimitive.Portal>
      ) : null}
    </AlertDialogPrimitive.Root>
  );
  return { attach, edited, reset, guard, confirm };
}

/** A ref callback that attaches `discard` to the element it lands on (and detaches it when the
 *  element goes), passing the element on to `ref`. */
export function useGuardedElement<T extends HTMLElement>(
  discard: DiscardGuard,
  ref?: ForwardedRef<T>,
): (element: T | null) => void {
  const detach = useRef<{ element: T; off: () => void } | null>(null);
  const attach = discard.attach;
  return useCallback(
    (element: T | null) => {
      if (detach.current?.element !== element) {
        detach.current?.off();
        detach.current = element === null ? null : { element, off: attach(element) };
      }
      if (typeof ref === 'function') ref(element);
      else if (ref) ref.current = element;
    },
    [ref, attach],
  );
}

const GuardedCloseContext = createContext<((close: () => void) => void) | null>(null);

/** Gives the drawer's guard to the form inside it (`null`: no drawer around it now). */
export function GuardedCloseProvider({
  guard,
  children,
}: {
  readonly guard: ((close: () => void) => void) | null;
  readonly children: ReactNode;
}) {
  return <GuardedCloseContext.Provider value={guard}>{children}</GuardedCloseContext.Provider>;
}

/** A form's 取消: `guarded(onCancel)` asks first inside a drawer whose form was edited, and just
 *  closes anywhere else (a page, the wide catalog pane). */
export function useGuardedClose(): (close: () => void) => void {
  const guard = useContext(GuardedCloseContext);
  return useMemo(() => guard ?? ((close: () => void) => close()), [guard]);
}

/** A drawer footer's 取消 for a component that renders the drawer itself: `onCancel` runs through
 *  the drawer's guard. */
export function GuardedCancelButton({
  onCancel,
  ...rest
}: Omit<ButtonProps, 'onClick'> & { readonly onCancel: () => void }) {
  const guarded = useGuardedClose();
  return <Button {...rest} onClick={() => guarded(onCancel)} />;
}

export interface GuardedDialogContentProps
  extends ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  /** The guard to use — for a caller that hands it to content it renders elsewhere (a portal,
   *  `kit/master-detail`); by default the content keeps its own. */
  readonly discardGuard?: DiscardGuard;
}

/**
 * A Radix `Dialog.Content` with the rule above: `kit/sheet`'s `SheetContent` and `kit/dialog`'s
 * `DialogContent` both render it. An edited form is not lost to a stray Escape or outside click —
 * it asks first — and a form's own 取消 asks the same through `useGuardedClose`. A caller's own
 * `onEscapeKeyDown` / `onInteractOutside` runs first; one that prevents the close keeps it. A
 * click in a toast is never outside (#1398 UX P2).
 */
/** The elements Tab stops on, in document order. */
const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** #1671 review P2-2: a dialog whose first stop is a "!" beside a label (`kit/info-tip`) opens on
 *  the first field instead — the reader came to fill it in, and the tip is one Shift+Tab away.
 *  Otherwise Radix's own choice (the first stop) stands. */
function skipInfoTipOnOpen(event: Event): void {
  const root = event.currentTarget;
  if (!(root instanceof HTMLElement)) return;
  const stops = Array.from(root.querySelectorAll<HTMLElement>(TABBABLE));
  if (!stops[0]?.hasAttribute(INFO_TIP_TRIGGER_ATTR)) return;
  const field = stops.find((stop) => !stop.hasAttribute(INFO_TIP_TRIGGER_ATTR));
  if (field === undefined) return;
  event.preventDefault();
  field.focus();
}

export const GuardedDialogContent = forwardRef<
  ElementRef<typeof DialogPrimitive.Content>,
  GuardedDialogContentProps
>(function GuardedDialogContent(
  {
    children,
    onEscapeKeyDown,
    onInteractOutside,
    onOpenAutoFocus,
    onCloseAutoFocus,
    discardGuard,
    ...rest
  },
  ref,
) {
  // What had focus as this opened, read on its first render (before a form inside focuses its
  // first field): Radix hands focus back only to a `Dialog.Trigger`, and a drawer or dialog opened
  // from a plain button has none, so focus would land on <body> (#794 UX P3-3).
  const [opener] = useState(focusOrigin);
  const own = useDiscardGuard();
  const discard = discardGuard ?? own;
  // The content's own close, as its Close button would — the Root's `onOpenChange(false)`.
  const closeRef = useRef<HTMLButtonElement>(null);
  const close = () => closeRef.current?.click();
  // The guard watches the content's element itself: a detail portaled into it is outside its
  // React tree, so React's own events would not see its edits.
  const contentRef = useGuardedElement(discard, ref);
  return (
    <DialogPrimitive.Content
      ref={contentRef}
      {...rest}
      onOpenAutoFocus={(event) => {
        discard.reset();
        onOpenAutoFocus?.(event);
        if (!event.defaultPrevented) skipInfoTipOnOpen(event);
      }}
      onCloseAutoFocus={(event) => {
        onCloseAutoFocus?.(event);
        if (event.defaultPrevented || opener === null || !opener.isConnected) return;
        event.preventDefault();
        opener.focus();
      }}
      onEscapeKeyDown={(event) => {
        onEscapeKeyDown?.(event);
        if (event.defaultPrevented || !discard.edited()) return;
        event.preventDefault();
        discard.guard(close);
      }}
      onInteractOutside={(event) => {
        // #1398 UX P2: a click or focus in a toast (its 「技术细节」, its close) is not a click
        // outside — it neither closes this nor asks to discard.
        if (isInToasts(event)) {
          event.preventDefault();
          return;
        }
        onInteractOutside?.(event);
        if (event.defaultPrevented || !discard.edited()) return;
        event.preventDefault();
        discard.guard(close);
      }}
    >
      <GuardedCloseProvider guard={discard.guard}>{children}</GuardedCloseProvider>
      <DialogPrimitive.Close ref={closeRef} hidden tabIndex={-1} aria-hidden />
      {discard.confirm}
    </DialogPrimitive.Content>
  );
});
