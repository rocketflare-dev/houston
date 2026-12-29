---
paths:
  - src/**
  - index.html
  - public/**
  - shared/colors.ts
  - shared/chart.ts
  - shared/format.ts
  - shared/theme-contrast.test.ts
---

# UI Patterns

React 19 SPA, Tailwind v4 + daisyUI 5. Pages, components and helpers: `src/CLAUDE.md`.

## Look (`src/theme.css`, `src/index.css`)
- Themes `houston-dark` (default) and `houston-light`, daisyUI themes on the Rocketflare blue (hue ~250): cool blue
  surfaces (light: #f2fafe canvas, white panels; dark: #0c182a canvas, #16273d panels), navy ink, primary #2e6fb0 /
  #6fb2e8. The switch (`ThemeSwitch`, in the rail and on the sign-in pages; `src/lib/theme.ts`, `src/store/theme.ts`)
  is system / light / dark, saved as `hs:theme`; `public/theme-init.js` (a blocking script in `index.html`; no inline
  scripts under the CSP) applies it before first paint and follows
  `prefers-color-scheme` while it's system.
- Type: IBM Plex Sans + JetBrains Mono (`@fontsource-variable`), 13px body; mono for ids, timestamps, durations, JSON.
- Sharp and dense: radius 3px controls / 4px panels and popovers (`--radius-*` tokens), `.panel` = base-100 with a
  1px base-300 border and no shadow, `btn-xs` / `btn-sm`, `input-sm`, `.table-dense` (26px rows, sticky head). The rail
  (`.rail`, `--rail-*`) is deep navy (#10243a) in both themes: group headings brightest (`.rail-heading`,
  `--rail-heading`), items a step dimmer, the current page a bright blue block with navy text. Overlays (the detail
  drawers, popovers, `.dropdown-content`, `.modal-box`) sit on `--surface-raised` with a `--border-raised` edge and
  the only shadows in the app (`--shadow-drawer`, `--shadow-popover`), so they read apart from the page.
- Text reads well above AA on the blue surfaces: body and muted text (placeholders too, in `--text-muted`) ≥ 7:1, rail
  text ≥ 9:1 (`shared/theme-contrast.test.ts`).
- Colour carries meaning only: state colours for severity and status (`.tone-*`, `shared/colors.ts`), `--series-1…5`
  per service, or per model on the AI page (stable by hash, distinct up to 5), `--span-*` per span type (`shared/span-types.ts`; bars are a
  `--bar-fill` tint with a 2px edge in the tone, self time hatched at `--bar-hatch`), primary for actions and
  selection. Nothing decorative. The colour of Home's band is a state colour too (`--band-ok|problem|unknown-*`: teal,
  deep red, blue), always with its icon and words, and it agrees with the project cards under it.
- **Colour literals live only in `src/theme.css`.** Components and `index.css` use daisyUI classes and `var(--…)`
  tokens. The exceptions can't read tokens: the static art in `public/` (logo, favicon) and the email HTML in
  `worker/email.ts` and `worker/lib/monitors/notify.ts` (the same blues; issue alerts use its frame); the inlined `LogoMark` uses `currentColor`
  and the `--logo-*` tokens. `shared/theme-contrast.test.ts` holds every pair to WCAG AA (`.claude/rules/testing.md`):
  add a row for a new token.
- Copy is English, inline (an internal tool, no i18n). No "AI" wording for Ask or notebooks, which are houston's own (the AI page, `/llm`, is about the model calls a project's services make; drizzle-cube's notebook
  copy is overridden through `translations` in `components/CubeRoot.tsx`).

## Routing and state
- `src/lib/router.ts`: `parse(path)` → a `Route` union, `navigate(path, replace?)`, `onLinkClick` on every in-app
  `<a href>` (plain left clicks only, so modified clicks open tabs), `useRoute()`, `useSearch()`. A new page is a
  `Route` case, a `parse` rule and a case in `App.tsx`; admin-only pages go in `ADMIN_ONLY`.
- zustand stores in `src/store/`: `session` (user, projects, the switcher's selection in localStorage `hs:project`: a
  slug or `*`, every project) and `theme`.
  Keep server data out of stores: pages fetch with `useAsync(key, fn)` (`src/lib/useAsync.ts`, aborts on key change;
  `useSettled` around it on a page that refreshes itself, so nothing blinks).
- Query state lives in the URL, not in component state: `shared/query/url.ts` reads and writes it, so a search is
  shareable and back/forward replays it. Every API call for a query route goes through `withProject()`
  (`src/lib/api.ts`).
- A page that looks at a project is listed in `PROJECT_PAGES` (`App.tsx`) as `list`, `one` or `item`, which keeps
  `?project=` and the switcher in step around it (`src/CLAUDE.md`). It reads its project with `useProjectParam` (never
  `*`), or `useProjectScope` on a list that supports every project; never `useSession().current`. In a list of every
  project, links and actions use the row's own slug, never `*`.

## Links over a whole card or row
One real `<a href>` with `.stretch-link` in a positioned card: its hit area, hover and focus ring cover the card. No
`onClick` on the box and no other link in it (a row may raise a second one over it, `relative z-1`). Tooltips under it
don't show, so the link's `title` says it all.

## Page chrome
- The Shell owns the header (`src/CLAUDE.md` → `components/Shell.tsx`): row 1 is the same on every page (title;
  project, time range, Refresh), row 2 is the page's toolbar. A new page uses `<PageTitle>` and `<PageBar>` (or
  `<PageHeader>`) from `components/PageChrome.tsx` and the `useTimeControl` / `useTimeLock` / `useRefreshControl` / `useProjectLock`
  hooks (`useItemProject` on one issue's or monitor's page); it never renders its own header bar and
  never places the project switcher or a time picker itself.
- Controls that don't apply stay where they are, disabled with a `title` saying why; nothing moves between pages.
- The rail's nav is grouped (`NAV` in `Shell.tsx`): Home on its own, then Analysis (Dashboards, Notebooks, Database, AI),
  Observability (Explorer, Traces, Events, Issues, Services, Tail, Monitors), then Admin (Settings, for everyone: the heading balances
  the rail). A new page joins a
  group.
- Settings pages (`/settings/*`) sit in `components/SettingsLayout.tsx`, wrapped by `App.tsx` (`SETTINGS_ROUTES`): a
  second, lighter nav on the page surface (`.settings-item`; the current page an inset `--surface-active` tint with a
  primary edge, `aria-current="page"`), groups You (Account), Reference (Model prices) and Admin (Users, Projects, Channels, MCP server; admins
  only). The page's toolbar (`PageBar`) sits at the top of the panel, right of that nav, not across both
  (`panelBarEl` in the chrome store). A new settings page is an item there (and `ADMIN_ONLY` if it is admin only).
- A page that moves keeps its old URL as a redirect (replace, query string kept): `shared/settings.ts` (`movedPath`),
  answered by `parse` as a `redirect` route.

## Components and helpers
- Reuse before writing: `Usage` (totals strip, `Choice`, sortable heads: Database and AI), `FilterBar`, `AggControls`, `TimeRangePicker`, `TimeChart` / `HistogramPanel`, `Results`,
  `RowDetail` / `Detail`, `Popover`, `States` (`Loading`, `Empty`, `ErrorState`), `Icon`.
- Text from telemetry (messages, stacks, titles) is rendered as text only: never as HTML or markdown, no links made from
  it. Long text scrolls in its own focusable region (`tabIndex={0}`, `role="region"`, a label).
- Logic that can be pure goes in `shared/` with a test: chart maths (`shared/chart.ts`), waterfall layout
  (`shared/waterfall.ts`), formatting (`shared/format.ts`), colours, URL state, field kinds. Components render.
- Charts are hand-rolled SVG (`TimeChart`); no chart library, except on dashboard (and notebook) pages: drizzle-cube
  with recharts, loaded lazily (`components/DashboardCanvas.tsx`) so the rest of the app never pays for it.
- drizzle-cube's look comes from its `--dc-*` variables, mapped per theme in `src/theme.css`
  (`:root[data-theme="houston-…"]`, which beats its own `:root` / `.dark` blocks) mostly onto houston's tokens; its
  dark mode follows the theme store through `.dark` on `<html>`. `--series-6…8` exist for dashboard charts only.

## Accessibility
- Real elements: `<button>` for actions, `<a href>` for navigation, labelled inputs; icon-only buttons get an
  `aria-label`. `Popover` closes on Esc (focus back to its trigger) and on an outside click; the drawer closes on Esc.
- Keyboard paths stay working: `/` focuses search, Esc closes the drawer, arrows move through rows, ⌘K / Ctrl K opens
  Ask. Focus rings use `--focus-ring` (contrast-tested); never remove an outline without a replacement.
- State is never colour alone: severity and status also show their text.

## CSS habits
- daisyUI classes and Tailwind utilities first; a shared look becomes a small class in `src/index.css` using tokens.
- Layout with grid and flex (`gap`, `minmax`, intrinsic sizing) rather than breakpoint ladders or wrapper divs; let
  dense tables scroll inside their panel with sticky heads.
- Inline `style` only for computed values: geometry (chart and waterfall positions) and a per-row token
  (`background: var(--series-N)` via `seriesVar`), never a literal.
