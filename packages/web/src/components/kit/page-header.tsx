import type { ReactNode } from 'react';
import { cn } from '../../lib/cn.js';
import { InfoTip } from './info-tip.js';
import { LearnMore } from './learn-more.js';

export interface BreadcrumbItem {
  readonly label: string;
  /** Omit on the last (current) crumb, and on any crumb with nowhere to link (e.g. a nav group
   *  name — none of the three groups has its own landing page) — it then renders as plain text.
   *  The last crumb always carries `aria-current="page"` regardless of `href`. */
  readonly href?: string;
}

export interface PageHeaderProps {
  readonly title: string;
  /** A "!" right after the title (`kit/info-tip`, design review §7) — what the page is about,
   *  in a sentence, when the title alone does not say it. */
  readonly titleInfo?: { readonly topic: string; readonly text: string };
  /** One sentence, at most 40 Chinese characters, said from the reader's side
   *  (`src/page-descriptions.guard.test.ts`). It wraps on a narrow screen and is never cut. */
  readonly description?: ReactNode;
  /** How it works, for who wants to know: opened with 「了解更多」 after `description`. */
  readonly more?: ReactNode;
  /** The small-text trail above the title (§5.9 "壳与导航": 面包屑小字 + 标题 + 一句话说明 + 右侧主操作).
   *  Build this with `lib/nav.ts`'s `breadcrumbFor(section, t)` rather than writing crumbs by hand —
   *  that is the single source the Sidebar's own group/page names come from too (S8 W1-A1, audit
   *  S12: before this, per-page breadcrumbs drifted from the Sidebar and from each other — three
   *  spellings of the same group existed at once). */
  readonly breadcrumb?: readonly BreadcrumbItem[];
  /** The page's single primary action (§5.9 principle 1: one ink button per page), at the far
   *  right on every page, after `actions`. */
  readonly primaryAction?: ReactNode;
  /** Further actions (secondary / ghost), left of `primaryAction`: things to do on this page, not
   *  a filter or a model switch, which belong above what they change. Console redesign
   *  P3-1 (V7 "页头动作"): once a page has more than `primaryAction` plus one secondary action,
   *  collect the rest behind a `kit/dropdown-menu` overflow trigger rendered as (or inside) this
   *  prop instead of adding more equal-weight buttons — `MembersPage`'s header is the reference
   *  usage (one ink "添加成员" primary, "服务凭证"/"签发外部运行时凭证" behind a "更多操作" trigger). */
  readonly actions?: ReactNode;
}

/**
 * components/kit/page-header (S8 W1-A1, docs/development-tasks.md §5e decision F3, audit S1/S12):
 * the first "real" kit component wired into pages — breadcrumb + title + one-line description on
 * the left, primary action and actions on the right. One `<h1>` per page.
 *
 * Layout (audit S1: the legacy `ui/PageHeader` had no min-width on the title column and no
 * `flex-wrap` on the actions row, so a title could shrink to one character per line while actions
 * overflowed past the viewport edge): the title column (`min-w-56`, ~224px) never shrinks below a
 * readable width; the header row is `flex-wrap`, so when the title's min-width and the actions
 * group's natural width no longer both fit, the *entire* actions group (a single flex item) wraps
 * as a whole onto its own line below the title, still at the right edge — not manual breakpoint
 * math, so it holds at any width, including the 768px checkpoint the audit's real-window recheck flagged. Inside the
 * actions group, individual buttons also wrap (`flex-wrap`) if they alone overflow a narrow
 * screen.
 *
 * Breadcrumb (audit S6: a 16px-tall hit area): the link/current-crumb box is `min-h-9` (36px, the
 * same §5.9 principle-6 floor `components/kit/button`'s `m` size uses) via `inline-flex
 * items-center`, which grows the invisible tap target without changing the visible text size
 * (still `text-12`).
 *
 * One line at every width: a detail page's trail ends in its object's name, cut with an ellipsis
 * when it does not fit — the heading below shows it whole.
 *
 * Every class here is token-backed (`scripts/guards/css-tokens.mjs` rejects Tailwind arbitrary
 * values) — colours/sizes resolve through `styles/tailwind.css`'s `@theme inline` aliases onto
 * `styles/tokens.css`, never a literal.
 */
export function PageHeader({
  title,
  titleInfo,
  description,
  more,
  breadcrumb,
  primaryAction,
  actions,
}: PageHeaderProps) {
  const hasActions = primaryAction !== undefined || actions !== undefined;
  const hasBreadcrumb = breadcrumb !== undefined && breadcrumb.length > 0;
  return (
    <header className="flex flex-col gap-2">
      {hasBreadcrumb ? (
        <nav aria-label="Breadcrumb" className="text-12 text-text-3">
          <ol className="m-0 flex list-none items-center gap-x-1 p-0">
            {breadcrumb.map((crumb, index) => {
              const last = index === breadcrumb.length - 1;
              return (
                // eslint-disable-next-line react/no-array-index-key -- crumbs are a fixed, ordered trail
                <li
                  key={`${index}:${crumb.label}`}
                  className={cn(
                    'flex items-center gap-x-1',
                    last ? 'min-w-0' : 'max-w-40 shrink-0',
                  )}
                >
                  {index > 0 ? (
                    <span aria-hidden="true" className="text-text-3">
                      ›
                    </span>
                  ) : null}
                  {crumb.href !== undefined && !last ? (
                    <a
                      href={crumb.href}
                      className="inline-flex min-h-9 min-w-0 items-center text-text-3 hover:text-accent"
                    >
                      <span className="truncate">{crumb.label}</span>
                    </a>
                  ) : (
                    <span
                      aria-current={last ? 'page' : undefined}
                      className="inline-flex min-h-9 min-w-0 items-center text-text-2"
                    >
                      <span className="truncate">{crumb.label}</span>
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
      ) : null}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="flex min-w-56 flex-1 flex-col gap-1">
          {titleInfo ? (
            // The "!" sits beside the heading, not inside it, so the page's <h1> is named by its
            // title alone.
            <div className="with-info-tip">
              <h1 className="text-19 font-semibold text-text">{title}</h1>
              <InfoTip topic={titleInfo.topic} className="field-info">
                {titleInfo.text}
              </InfoTip>
            </div>
          ) : (
            <h1 className="text-19 font-semibold text-text">{title}</h1>
          )}
          {description === undefined ? null : more === undefined ? (
            <p className="text-13 text-text-3">{description}</p>
          ) : (
            <LearnMore lead={description} testId="page-header-more">
              {more}
            </LearnMore>
          )}
        </div>
        {hasActions ? (
          <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
            {actions}
            {primaryAction}
          </div>
        ) : null}
      </div>
    </header>
  );
}
