# Design System Master File — NextTime AI Console

> **Logic:** when building a page, first check `design-system/nexttime-ai-console/pages/<page>.md`; if it
> exists its rules override this file, otherwise follow this file.
>
> **Project:** NextTime AI console (governance console for an AI-agent control plane: chats with the
> entry agent, approvals, connected systems + authorization, capability catalog, audit / graph,
> platform administration). **Generated** 2026-09-26 with ui-ux-pro-max (`--density 8 --motion 4
> --variance 3`, query "B2B SaaS admin console trustworthy professional blue productivity security
> governance"), then **reconciled** with the maintainer-approved 2026-09-18 artboards
> (`docs/console-completion-plan.md` §5.9) and the frontend-productization standard. Values live in
> `packages/web/src/styles/tokens.css` (the only stylesheet allowed colour / px literals); components
> consume token names, never raw hex.

---

## Global Rules

**Design system v4 (2026-12-23).** The maintainer's round-4 design (`docs/console/design-gap-2026-12-23.md`
9.3): warm grey neutrals, a flat primary, neutral selected states, borders rather than shadows. It
replaces these parts of v3: the cool grey neutrals; the indigo-to-violet gradient on the primary button,
the active navigation item and the product mark; the ambient page washes and dot grid; the primary glow
and the resting card shadow. Kept from v3: the primary hue, untinted ink, the type scale and radii. The
§5.9 governance semantics are unchanged.

### Color palette

**Brand** — one vivid indigo-blue scale (600 = the primary, `#3551f9`, white label 5.68:1):

| Token | Hex |
|---|---|
| `--brand-50` | `#eef1ff` |
| `--brand-100` | `#dfe4ff` |
| `--brand-200` | `#c3ccff` |
| `--brand-300` | `#9aa8fd` |
| `--brand-400` | `#6d80fb` |
| `--brand-500` | `#4d67fa` |
| `--brand-600` | `#3551f9` |
| `--brand-700` | `#2b44e6` |
| `--brand-800` | `#2338c9` |
| `--brand-900` | `#1f309f` |
| `--brand-950` | `#151e5e` |

**Roles (light / dark)** — dark is designed separately, not inverted:

| Role | Token | Light | Dark |
|---|---|---|---|
| Page background | `--bg` | `#fafaf8` | `#1c1c1a` (never `#000`) |
| Card surface | `--surface-1` | `#ffffff` | `#232321` |
| Sidebar, quietest fill | `--surface-2` | `#f3f3f0` | `#161615` (darker than the page) |
| Hover, wells, chart tracks | `--surface-3` | `#efefeb` | `#2b2b28` |
| Selected (takes `--text` / `--text-2` only) | `--surface-4` | `#e7e7e2` | `#353531` |
| Border | `--border` | `#e6e5e0` | `#30302c` |
| Strong border | `--border-strong` | `#d6d5cf` | `#45453f` |
| Outline of a control | `--control-border` | `#86857f` | `#797870` |
| Text (headings and body) | `--text` | `#1f1f1c` (never pure black) | `#ecebe6` (off-white, never `#fff`) |
| Secondary text | `--text-2` | `#55554f` | `#bebcb4` |
| Caption / section label | `--text-3` | `#6b6a63` | `#a7a59d` |
| Primary action, product mark | `--primary` / hover / press | `#3551f9` / `#2b44e6` / `#2338c9` | `#4466ee` / `#3f60e8` / `#3858e0` |
| Text on primary | `--text-on-primary` | `#ffffff` | `#ffffff` (a saturated fill in both themes) |
| Link / count / focus | `--accent`, `--accent-soft` | `#2b44e6`, `#eef1ff` | `#8aa2ff`, 20% primary tint |

**Governance semantics** — fixed, one colour per meaning, never decorative (§5.9 principle 2):

| Meaning | Token | Light |
|---|---|---|
| Observe / read-only / collector | `--observe` | `#0f766e` |
| Execute / pending / warn / medium impact | `--warn` | `#b45309` |
| High impact / irreversible / reject / failed | `--danger` | `#b42318` |
| Executed / published / healthy | `--ok` | `#157347` |
| System / proposal / default | `--info` | `#2b44e6` |
| Archived / superseded / residue | `--muted` | `#626b7b` |

Every semantic colour has a `-soft` background for chips. No orange CTA — amber already means
"pending", so a second warm accent would collide. Decorative multi-hue (icon tiles, data series) must
not reuse a governance colour; add a `--deco-*` token when a page first needs one.

Contrast is enforced by `packages/web/src/styles/tokens-contrast.test.ts`: every text token (and
`--accent`) ≥ 4.5:1 on every neutral and semantic-soft background, in both themes, plus the primary
label on all three primary states.

### Typography

- **Families:** Geist Sans (Latin UI, the reference console's face) + Noto Sans SC (CJK) + Geist Mono
  (ids, operations, code). Self-hosted and bundled (the console runs on a LAN host with no
  internet); Noto Sans SC is unicode-range sliced.
- **Scale (six stops, 12px floor):** 24/600 page title · 19/600 section · 16/600 dialog title ·
  14/400 body and chat (line-height 1.6) · 13/400 dense tables and forms · 12/400 caption.
- **Weights:** 400 / 500 / 600 / 700, all real faces (Noto Sans SC 600 and 700 included — CJK
  semibold stays semibold, never a synthesised bold). Prefer 500 / 600 over 700 for the soft, light
  read of the reference console; 700 only for the wordmark. Tabular numbers in data views.
- **Ink:** one neutral `--text` for headings and body, `--text-2` / `--text-3` below it. Section
  labels (`.section-title`, drawer-section titles) are `--text-3`, 12/600, uppercase, 0.08em
  tracking. No negative letter-spacing on CJK titles.

### Spacing

Dense console scale (density 8): 4 / 8 / 12 / 16 / 24 / 32 (`--space-1`…`--space-6`). Card padding 16;
page gutter 24; row padding 10×16.

### Shape and depth

- **Radius:** 6 chip · 8 control and nav item · 14 card.
- **Three surface levels:** page (`--bg`) → card (`--surface-1` + 1px `--border`, no shadow) → floating
  (`--shadow-1`: drawer, popover, dropdown, toast, dialog). `--shadow-raised` is the hover lift of an
  interactive card. `--shadow-card` is an empty shadow, kept so a card's rule stays in one place.

| Level | Token | Light value |
|---|---|---|
| Card | `--shadow-card` | none (1px `--border`) |
| Raised | `--shadow-raised` | `0 1px 2px rgba(31,31,28,.04), 0 6px 20px rgba(31,31,28,.06)` |
| Floating | `--shadow-1` | `0 12px 32px rgba(31,31,28,.12), 0 2px 6px rgba(31,31,28,.06)` |

### Motion

`--dur-fast` 150ms, `--dur` 200ms, `--ease-out` `cubic-bezier(0.2,0,0,1)`; `--transition` is the
default for hover / press / colour changes; open/close of sheets and dialogs 200ms fade + small
translate. `prefers-reduced-motion` collapses all of it (`base.css`). No bouncy / overshoot easing on
data UI.

---

## Component Specs

- **Buttons:** one brand primary per page (flat `--primary`, hover and press steps);
  secondary = `--surface-1` fill + `--control-border`; ghost = text-2, `--surface-3` on hover; danger =
  `--danger-soft` → solid `--danger` on hover; destructive solid stays disabled until the confirm is
  satisfied (typed target for irreversible). Height `--button-h`: 30, 36 below 960px (28 for in-row /
  toast); focus ring 2px
  `--accent`. Three or more secondary actions → overflow menu.
- **Navigation:** a `--surface-2` column; items 32px, 14/500, `--text-2` with `--text-3` icons, hover
  `--surface-3`; the active item is `--surface-4` with a `--text` label and icon. Counts are bare numbers
  in `--accent`; on the icon rail and the bell, a `--primary` pill.
- **Segmented tabs:** one `--control-border` outline as wide as its segments, a line between them; the
  selected segment is a `--surface-4` fill with a `--text` label.
- **Cards / lists:** `--surface-1`, 1px `--border`, radius 14; list rows 10×16 with
  hairline dividers, hover `--surface-2`, selected `--accent-soft`; header row with title left, actions
  right.
- **Inputs / selects:** `kit/select` / `kit/textarea` — 1px `--control-border`, radius 8, focus ring;
  height `--input-h` (32, 36 below 960px); width fits content (selects ≤ 360px), never a full-width
  native control.
- **Filters:** one row above the list (`kit/filter-bar`): search box with its icon, selects that read
  「状态：全部」, checkboxes, 「重置」 only while a filter is set. They apply as they change; 「应用」 stays
  only where a half-typed value would ask a wrong question (平台审计) or the address is written (图谱).
- **Tables:** `kit/data-table`, in a card of its own (`frame="none"` inside another card); cells 9×10,
  header 12px `--text-3`. A row's actions are `rowActions`, pinned at its end: one is a text button, two
  or more a 「⋯」 menu (`kit/row-menu`), where an unavailable one says why. Never a column of actions
  (`src/table-actions.guard.test.ts`). Several values in a cell: the first and 「+N」.
- **Chips:** height `--tag-h` (22), radius 6, semantic `-soft` background + semantic text; always paired with a label, never
  colour alone.
- **Ids:** name + type + truncated mono id + copy button (`RefChip`); a bare id only when no name
  resolves, greyed.
- **States:** every data view has loading (`kit/skeleton`), empty (`kit/empty-state`: icon, a title
  that names the object, a next action) and error (`ErrorBanner` with retry).
- **Dialogs / sheets:** floating level, overlay `--overlay`; confirm tiers low / medium / irreversible
  (`kit/confirm`).

## Page pattern

Left navigation in its own column (single-line items, grouped 使用 / 治理 / 平台, workspace card on
top, connection + user at the bottom, neutral fill for the current section); page header = breadcrumb +
24px title + one-line description + one primary action; content in white cards over the page background. Chat is three panes (nav / chat list / conversation). Approvals, tasks and the catalog are
master-detail (`kit/master-detail`): filters above both panes; on a desktop the first row opens by itself
(replacing the address, focus untouched), on a phone nothing opens until it is asked for.

## Anti-patterns (do not ship)

- Black / white / grey only with no brand colour anywhere; ink primary buttons; `#000` dark
  backgrounds or `#fff` dark-theme text.
- **Tinted ink** — navy / slate-navy headings or body text (design system v2.1, rejected 2026-09-27):
  colour goes into the primary, links, chips and data accents, not into running text.
- Gradients, glow or washes behind content (v3); a shadow on a card at rest.
- Controls without hover / focus / press feedback; instant snaps where a 150–200ms transition belongs.
- Unstyled native selects, tables, file inputs; full-width selects.
- Blank areas where loading / empty / error belongs; empty states that don't name the object.
- Bilingual residue in one locale ("来源 Source"); raw wire kinds shown to people.
- Emoji as icons; decorative colour that reuses a governance meaning.


## Pre-delivery checklist

- [ ] Tokens only (no raw hex outside `tokens.css`); `pnpm ci:guards` green.
- [ ] Contrast test green; axe baseline not regressed (never baseline an axe regression).
- [ ] Hover / focus-visible / active / disabled / loading on every control.
- [ ] Loading / empty / error on every data view.
- [ ] Screenshots reviewed at 1440 / 1280 / 768 (CI gate) against this file and the approved artboards;
      dark theme and ~390px reviewed for the changed pages.
- [ ] `prefers-reduced-motion` respected.
