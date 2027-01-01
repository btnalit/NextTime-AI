import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useMediaQuery } from '../../hooks/useMediaQuery.js';
import { useAddressMoved } from '../../hooks/useRenderedPath.js';
import { useT } from '../../lib/i18n.js';
import { Button } from './button.js';
import { GuardedCloseProvider, useDiscardGuard } from './discard-guard.js';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from './sheet.js';

/** ≤1179px: list only, the detail opens in a `kit/sheet`; ≥1180px: two-pane master-detail. Chosen
 *  so Playwright's default 1280×720 viewport (journeys) and the 1440px gate screenshot both land
 *  in the wide layout, and the 768px gate screenshot lands in the narrow one (console redesign
 *  P3-4, V6 "审批中心" — the same checkpoint approvals shipped first, now shared). `useMediaQuery`
 *  degrades to `false` (not narrow) where `matchMedia` is unavailable — jsdom in a test with no
 *  mock — so the default, everywhere this hasn't been explicitly mocked to the contrary, is the
 *  wide layout. */
export const NARROW_MASTER_DETAIL_QUERY = '(max-width: 1179px)';

/** Whether the detail pane would only say "pick one on the left" while the left side offers nothing
 *  to pick — still loading, refused for this role, failed, or empty. Such a pane renders nothing
 *  instead (an auditor on 审批 used to read 「选择左侧一条审批请求」 next to "your role does not see
 *  the queue", #554 acceptance P3). */
export function nothingToPick(
  listStatus: 'loading' | 'ready' | 'error',
  rowCount: number,
  selectedId: string | undefined,
): boolean {
  return selectedId === undefined && !(listStatus === 'ready' && rowCount > 0);
}

export interface AutoSelect {
  /** The first row as the list shows it; `undefined` while there is none, or while the detail pane
   *  holds something other than a row (a new draft's form). */
  readonly firstId: string | undefined;
  readonly selectedId: string | undefined;
  /** Called with `replace`, so going back leaves the page instead of landing on the empty
   *  selection, which would only be filled again. */
  readonly select: (id: string | null, options: { readonly replace: true }) => void;
  /** The list's filter. When the reader changes it, a row that opened by itself and was not used
   *  gives way to the first row the new filter leaves, or to none. Nothing else moves it: were a
   *  push to swap the detail for the next row, a reader about to press 「批准」 would approve that
   *  one instead. */
  readonly filter?: {
    readonly key: string;
    /** Whether `firstId` already answers `key` — false while a filtered list reads again. */
    readonly answered: boolean;
  };
}

export interface MasterDetailProps {
  /** Filters for the list, in a row above both panes: the list pane is too narrow to hold them. */
  readonly filters?: ReactNode;
  /** Wide layout: opens the first row when nothing is selected, so a desktop never shows an empty
   *  detail pane (docs/console/modules-design-2026-12-24.md 11.5 rule 2). The narrow layout shows
   *  the list alone and never opens a sheet nobody asked for. Focus stays where it is. */
  readonly autoSelect?: AutoSelect;
  /** The list pane's own content — a page decides what renders there (rows, tabs, its own
   *  loading/empty/error states); this component only supplies the pane shell. */
  readonly list: ReactNode;
  /** The selected item's detail — rendered once, reused as both the wide pane's body and the
   *  narrow sheet's content, so a page's own detail-vs-placeholder branching runs once regardless
   *  of layout. `null` means there is nothing to pick yet (an empty list, nothing selected): the
   *  wide layout then shows the list card alone instead of a second, contradictory empty card. */
  readonly detail: ReactNode;
  /** An optional sibling of the list pane's body (not wrapped further) — the approvals queue's own
   *  expiry note is the first example; the caller supplies its own `.md-pane-footer`-classed
   *  element (or omits this entirely). */
  readonly footer?: ReactNode;
  /** Whether something is selected — drives the narrow layout's `kit/sheet` (`open`); the wide
   *  layout's detail pane is always mounted regardless (its own `detail` content already covers
   *  "nothing selected" via a `kit/empty-state`). */
  readonly open: boolean;
  /** The sheet was dismissed (Escape, overlay click, or its close affordance) — narrow layout
   *  only; the caller clears its own selection (`onSelect(null)`). */
  readonly onClose: () => void;
  /** The narrow sheet's own header title — the wide layout has no equivalent chrome (the detail
   *  pane's own content carries its title). */
  readonly sheetTitle: ReactNode;
  /** `'wide'` for a detail that holds a table: between 769px and 1179px the table is a table, not
   *  cards, and does not fit the default sheet. */
  readonly sheetSize?: 'default' | 'wide';
  /** `data-testid` shared by both hosts (the wide pane and the sheet content) — a page's tests
   *  find "the detail, however it is currently mounted" through this one id. */
  readonly detailTestId: string;
  /** Narrow layout: where focus goes when the sheet closes and what opened it is gone — the row
   *  it was opened from left the list (deprecated, discarded) while it was open. Focus otherwise
   *  goes back to what opened the sheet, never to <body> (UX acceptance of #782, R-1). */
  readonly closeFocusFallback?: () => HTMLElement | null | undefined;
}

/**
 * components/kit/master-detail (console redesign P3-4 part B): the two-pane list/detail mechanics
 * `ApprovalQueuePage` (P3-4 part A, V6) first built for 审批中心, extracted so 任务 Tasks (the
 * second consumer) does not hand-roll the same layout again. A page still owns its own list
 * content, tabs, and detail content/placeholder branching — this component only supplies the
 * shell: a two-pane grid at ≥1180px (list card | detail card, each scrolling on its own via
 * `.md-pane-body`'s own `overflow-y`), or the list alone with the detail in a `kit/sheet` below
 * that width.
 *
 * Legacy 480: the detail renders once, into one host element that moves between the wide pane and
 * the sheet — crossing the breakpoint moves what is open (a disclosure, the lines unfolded in a
 * comparison, a half-filled form) instead of mounting the detail afresh in the other place.
 *
 * Legacy 483: narrowing the window past the breakpoint opens the sheet without anyone asking for
 * it. When a modal (a dialog, an irreversible confirmation, another drawer) is already open at
 * that moment, the sheet would land on top of it and take its focus. The layout stays wide
 * instead until no modal is left, then switches, so what the modal was opened from keeps its
 * place. Where the window is too narrow for the wide layout (below `MIN_HELD_WIDE_PX`), the
 * layout switches but the sheet waits, closed, until no modal is left. An anchored overlay (a
 * medium confirmation, a menu) closes at the crossing (Escape): the layout change moves its
 * anchor, and it is not placed again (#767 UX acceptance P3-2, P3-3).
 */
export function MasterDetail({
  filters,
  autoSelect,
  list,
  detail,
  footer,
  open,
  onClose,
  sheetTitle,
  sheetSize = 'default',
  detailTestId,
  closeFocusFallback,
}: MasterDetailProps) {
  const isNarrowViewport = useMediaQuery(NARROW_MASTER_DETAIL_QUERY);
  // Decided while rendering the crossing, so the sheet never mounts over the overlay first.
  const [layout, setLayout] = useState<{ narrow: boolean; held: 'wide' | 'sheet' | null }>(() => ({
    narrow: isNarrowViewport,
    held: null,
  }));
  if (layout.narrow !== isNarrowViewport) {
    setLayout({ narrow: isNarrowViewport, held: isNarrowViewport ? holdAtCrossing() : null });
  }
  const held = isNarrowViewport ? layout.held : null;
  const isNarrow = isNarrowViewport && held !== 'wide';
  useEffect(() => {
    if (held === null) return;
    closeAnchoredOverlays();
    const release = () => {
      if (!anOverlayIsOpen()) setLayout((prev) => ({ ...prev, held: null }));
    };
    const observer = new MutationObserver(release);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-state', 'aria-modal'],
    });
    release();
    return () => observer.disconnect();
  }, [held]);
  const [host] = useState(createDetailHost);
  // A slot takes the host when it mounts; the slot left behind needs nothing (the host has moved).
  const attachHost = useCallback(
    (slot: HTMLElement | null) => {
      if (slot !== null && host !== null && host.parentNode !== slot) slot.appendChild(host);
    },
    [host],
  );
  const listPane = useRef<HTMLDivElement>(null);
  useAutoSelect(autoSelect, isNarrowViewport, isNarrow, listPane, host);
  const showDetail = isNarrow ? open : detail !== null;
  // What had focus as the sheet opened — where the sheet hands it back on close.
  const opener = useRef<Element | null>(null);
  // The sheet's discard guard, held here: the detail is portaled into the sheet, outside its React
  // tree, so the sheet could not hand the guard to a form's 取消 itself.
  const discard = useDiscardGuard();
  const t = useT();

  return (
    <>
      {filters}
      <div className={`md-layout md-layout--${isNarrow || detail === null ? 'narrow' : 'wide'}`}>
        <div className="md-pane md-list-pane">
          <div className="md-pane-body" ref={listPane}>
            {list}
          </div>
          {footer}
        </div>

        {!isNarrow && detail !== null ? (
          <div className="md-pane md-detail-pane" data-testid={detailTestId}>
            <div className="md-pane-body" ref={attachHost} />
          </div>
        ) : null}
      </div>

      {isNarrow ? (
        <Sheet
          open={open && held === null}
          onOpenChange={(next) => {
            if (!next) onClose();
          }}
        >
          <SheetContent
            size={sheetSize}
            data-testid={detailTestId}
            discardGuard={discard}
            onOpenAutoFocus={() => {
              opener.current = document.activeElement;
            }}
            onCloseAutoFocus={(event) => {
              // Radix hands focus back to a `Dialog.Trigger`, which this sheet has none of, so it
              // landed on <body>: back to what opened it instead, or — that row having left the
              // list while the sheet was open — the page's fallback.
              const back = opener.current;
              opener.current = null;
              const target =
                back instanceof HTMLElement && back !== document.body && back.isConnected
                  ? back
                  : closeFocusFallback?.();
              if (!target) return;
              event.preventDefault();
              target.focus();
            }}
          >
            <SheetHeader className="flex-row items-center justify-between gap-2">
              <SheetTitle>{sheetTitle}</SheetTitle>
              {/* Legacy 613: below 448px the sheet covers the whole screen, so a phone has no
               *  overlay to tap and no Esc — this is the only way back to the list. It asks first
               *  when a form in the detail was edited, as Esc and an outside click do. */}
              {/* Legacy 814: the button is 28px tall, enough for WCAG 2.5.8, but it is a phone's only
               *  way out, so an invisible ::after widens what a finger can hit to 44px without
               *  changing how it looks. */}
              <Button
                variant="ghost"
                size="s"
                className="relative after:absolute after:-inset-2"
                onClick={() => discard.guard(onClose)}
                data-testid={`${detailTestId}-close`}
              >
                {t('关闭', 'Close')}
              </Button>
            </SheetHeader>
            <div className="contents" ref={attachHost} />
          </SheetContent>
        </Sheet>
      ) : null}

      {showDetail && host !== null
        ? createPortal(
            // Always the same wrapper, so the detail keeps its state across the breakpoint (480);
            // the wide pane has nothing to close, so a 取消 there just runs.
            <GuardedCloseProvider guard={isNarrow ? discard.guard : null}>
              {detail}
            </GuardedCloseProvider>,
            host,
          )
        : null}
    </>
  );
}

/** `autoSelect`'s three moves: open the first row in the wide layout; follow the reader's filter to
 *  the new first row; and let go of the row when the window becomes narrow, where it would open as a
 *  sheet over the list. A row the reader picked (a click in the list, its search box aside), or one they have used the
 *  detail of (focus or a press inside it), is theirs and stays. So does wherever they have just
 *  gone: none of the three writes the address while it has moved on from the page on screen.
 *  Exported for 图谱, whose two panes stand side by side without this file's shell. */
export function useAutoSelect(
  autoSelect: AutoSelect | undefined,
  narrowViewport: boolean,
  narrowLayout: boolean,
  listPane: RefObject<HTMLElement | null>,
  detailHost: HTMLElement | null,
): void {
  const opened = useRef<string | undefined>(undefined);
  const select = useRef(autoSelect?.select);
  select.current = autoSelect?.select;
  const firstId = autoSelect?.firstId;
  const selectedId = autoSelect?.selectedId;
  const addressMoved = useAddressMoved();
  // In the same commit as the list: run later, it would undo a click on another row that comes in between.
  useLayoutEffect(() => {
    if (narrowViewport || selectedId !== undefined || firstId === undefined) return;
    if (addressMoved()) return;
    opened.current = firstId;
    select.current?.(firstId, { replace: true });
  }, [narrowViewport, selectedId, firstId, addressMoved]);
  const filterKey = autoSelect?.filter?.key;
  const answered = autoSelect?.filter?.answered ?? true;
  const followed = useRef(filterKey);
  useEffect(() => {
    if (followed.current === filterKey || !answered || addressMoved()) return;
    followed.current = filterKey;
    if (selectedId === undefined || opened.current !== selectedId || firstId === selectedId) return;
    opened.current = firstId;
    select.current?.(firstId ?? null, { replace: true });
  }, [filterKey, answered, selectedId, firstId, addressMoved]);
  useEffect(() => {
    if (!narrowLayout || selectedId === undefined || opened.current !== selectedId) return;
    if (addressMoved()) return;
    opened.current = undefined;
    select.current?.(null, { replace: true });
  }, [narrowLayout, selectedId, addressMoved]);
  // Listened for on the host itself: the detail is portaled there, so its React events never pass
  // through the pane around it.
  useEffect(() => {
    if (detailHost === null) return;
    const used = () => {
      opened.current = undefined;
    };
    detailHost.addEventListener('pointerdown', used);
    detailHost.addEventListener('focusin', used);
    // A page may keep its filters in the list pane (`kit/filter-bar`): a click there is the start of
    // filtering, not a row picked.
    const picked = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('.filter-search, .filter-bar'))
        return;
      used();
    };
    const list = listPane.current;
    list?.addEventListener('click', picked);
    return () => {
      list?.removeEventListener('click', picked);
      detailHost.removeEventListener('pointerdown', used);
      detailHost.removeEventListener('focusin', used);
    };
  }, [detailHost, listPane]);
}

/** Below this window width the wide layout has no room left for the detail pane (the list pane
 *  alone takes 340px), so it is not held there (#767 UX acceptance P3-2). */
const MIN_HELD_WIDE_PX = 768;

const MODAL_OVERLAYS =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="dialog"][aria-modal="true"]';
const ANCHORED_OVERLAYS = '[data-radix-popper-content-wrapper] [data-state="open"]';

/** Whether an overlay is open: a Radix dialog, alert dialog or anchored popover (a medium
 *  `kit/confirm`, a menu), or a hand-rolled `aria-modal` drawer (`ui/Drawer`). */
function anOverlayIsOpen(): boolean {
  if (typeof document === 'undefined') return false;
  return document.querySelector(`${MODAL_OVERLAYS}, ${ANCHORED_OVERLAYS}`) !== null;
}

/** What crossing into the narrow layout holds: nothing with no overlay open; the wide layout for a
 *  modal where the window still has room for it; otherwise the sheet, until the anchored overlays
 *  this closes and any modal are gone. */
function holdAtCrossing(): 'wide' | 'sheet' | null {
  if (!anOverlayIsOpen()) return null;
  const modal = document.querySelector(MODAL_OVERLAYS) !== null;
  return modal && window.innerWidth >= MIN_HELD_WIDE_PX ? 'wide' : 'sheet';
}

/** Closes the open anchored overlays, topmost first — each closes on Escape, as if pressed. */
function closeAnchoredOverlays(): void {
  for (let left = document.querySelectorAll(ANCHORED_OVERLAYS).length; left > 0; left -= 1) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }
}

/** The detail's host: layout-transparent (`display: contents`), so the detail lays out as a direct
 *  child of whichever slot holds it, as it did before it had a host. */
function createDetailHost(): HTMLDivElement | null {
  if (typeof document === 'undefined') return null;
  const host = document.createElement('div');
  host.style.display = 'contents';
  return host;
}
