# Dashboard — UI Structure and Design System

## Overview

The dashboard is a React 18 single-page app served from `dist/` by the same Elysia server that serves search traffic. It is an operator surface: the route chain, provider health, and request history are the primary content, not marketing copy. The visual system is a graphite control room with ruled panels, monospace data labels, a single amber signal color, and a live departure-board route chain.

The UI has no separate router dependency; it uses hash navigation (`#/overview`, `#/providers`, …) and same-origin `fetch`. Authentication state is derived from `/api/auth/state`; when auth is disabled, the UI acts as the system admin.

## Key files

| File | Purpose |
|---|---|
| `src/client/main.tsx` | React root, font imports, global CSS import. |
| `src/client/App.tsx` | Provider composition, splash/login gate, tab switch, command palette, toasts. |
| `src/client/index.css` | Tailwind 4 tokens, base styles, component classes, animations, responsive rules. |
| `src/client/lib/api.ts` | Typed API client, `ApiError`, all endpoint wrappers. |
| `src/client/lib/format.ts` | Date, relative time, duration, interval, number, percent, status, SQLite datetime helpers. |
| `src/client/lib/random.ts` | Secure-context-safe IDs for client-side toasts. |
| `src/client/hooks/useAuth.tsx` | Auth state, login/logout, refresh, `isAdmin`. |
| `src/client/hooks/useToast.tsx` | Toast queue and auto-dismiss. |
| `src/client/hooks/useTheme.tsx` | Dark/light theme with `localStorage` persistence. |
| `src/client/hooks/useHashRoute.ts` | Tab type, hash parsing, navigation, scroll reset. |
| `src/client/components/Layout.tsx` | Sidebar rail, top bar, mobile drawer, theme/user controls. |
| `src/client/components/CommandPalette.tsx` | ⌘K/Ctrl+K page jump dialog. |
| `src/client/components/ToastContainer.tsx` | Bottom-right toast stack. |
| `src/client/components/ui.tsx` | Button, Input, Select, Textarea, Badge, Panel, Field, Toggle, Skeleton, EmptyState, ErrorNotice, Dialog, ConfirmDialog. |
| `src/client/components/status.tsx` | Health badge, credit badge, status dot, provider type marks. |
| `src/client/components/RouteBoard.tsx` | Primary/standby route chain with priority, health, credits, requests, success, latency. |
| `src/client/components/ProviderForm.tsx` | Add/edit provider dialog, type cards, presets, JSON config editor. |
| `src/client/pages/Login.tsx` | Login and first-run admin setup. |
| `src/client/pages/Overview.tsx` | Metrics, route board, health envelope, traffic chart, events, provider ledger, analytics and log links. |
| `src/client/pages/Analytics.tsx` | Usage analytics: range presets and date inputs, filters, stacked per-key chart, summary cards, breakdown panels. |
| `src/client/pages/Providers.tsx` | Provider table, filters, reorder, test, enable/disable, delete. |
| `src/client/pages/Routing.tsx` | Priority chain, recovery policy, last-resort toggle, time budget. |
| `src/client/pages/Logs.tsx` | Filtered request log with key and credit/spend columns, key filter, expandable attempt chain and redacted bodies. |
| `src/client/pages/Access.tsx` | Users tab, API keys tab with scope editing, create/edit scopes/reset/revoke flows. |
| `src/client/pages/Settings.tsx` | Auth toggle/setup, password change, rate limit, logging, beta Firecrawl passthrough, deployment info, reset. |

## How it works

### Boot and auth gate

```text
main.tsx
  ThemeProvider -> AuthProvider -> ToastProvider -> Shell
Shell:
  useAuth() -> GET /api/auth/state
  loading -> Splash
  enabled && !user -> LoginPage (needsSetup when no users)
  otherwise -> Layout + active tab
```

`AuthProvider.refresh()` runs after login, logout, setup, auth enable/disable, and settings reset. `isAdmin` is true when auth is disabled (system admin) or the session user has role `admin`.

### Navigation

`useHashRoute()` reads `window.location.hash`, accepts only the tabs in `TABS`, and falls back to `overview`. Add a page by updating all of:

1. `TABS` in `src/client/hooks/useHashRoute.ts`.
2. `NAV_ITEMS` in `src/client/components/Layout.tsx`.
3. The `tab === ...` switch in `src/client/App.tsx`.
4. The command palette `ITEMS` in `src/client/components/CommandPalette.tsx`.

The sidebar rail spans the full page height above 980 px: the navigation block is sticky and the theme/user/version footer is anchored to the bottom of the rail. It becomes a drawer at 980 px and below. The closed drawer is `inert` and `aria-hidden`; the hamburger exposes `aria-expanded`/`aria-controls`, opening moves focus to the first nav item, Escape closes the drawer, and focus returns to the hamburger. The top bar shows the active page title, description, a command-palette button, and a date badge.

`TABS` order is `overview`, `analytics`, `providers`, `routing`, `logs`, `access`, `settings`; `NAV_ITEMS` and the command palette mirror that order. Analytics is reachable at `#/analytics`, from the rail, from the command palette, and from Overview's `Open analytics` link.

### Data loading

- Overview polls `/api/overview` every 8 seconds and pauses when `document.hidden`.
- Analytics loads `/api/analytics` on mount and whenever the date range or filters change; it polls silently every 15 seconds while `document.hidden` is false.
- Providers polls every 10 seconds.
- Logs polls every 10 seconds only when no row is expanded.
- Routing and Settings load once and after saves.
- The traffic chart fetches 1h (5-minute buckets), 24h (60-minute buckets), or 7d (daily buckets).
- All fetch helpers throw `ApiError` with `status` and `issues`; forms show `ErrorNotice` with the issue list.
- A failed initial load renders `LoadError` with Retry, never an empty state or an endless skeleton. Empty states are reserved for successful zero-result responses.
- Overview counts only `health === "healthy"` as healthy. Unverified and auto-disabled providers are reported separately; zero-traffic rates and latencies render as `—`, not `0%`/`0ms`.
- Firecrawl, SerpApi, and Tavily providers expose a credit snapshot from their health probes. `CreditBadge` shows remaining credits in the route board and provider table; the badge tooltip carries the plan size, reset date when known, and last check time. Zero credits render as bad; the last tenth of the plan renders as a warning. Standby rows also state the credit reset date inline when `creditsPeriodEnd` is known, so a quota-disabled provider with a known period shows when it can recover without opening the tooltip. Tavily reports no period end, so its badge has no reset date.
- OpenCode providers expose a billing snapshot from the Console probe. Without a balance, `CreditBadge` shows the **web-search spend** for the configured usage range (`$X / 30d`); the tooltip lists the web-search spend + request count, available balance, and billing mode. The provider test panel's Billing row shows the same web-search figure. The workspace total spend is deliberately not displayed (it includes inference this router does not cause).

### Analytics page

The Analytics page (`#/analytics`) is a usage ledger over `proxy_logs` served by `GET /api/analytics`.

- **Range:** `7D`, `30D`, `90D` presets plus native `From` and `To` date inputs. Presets end today and include the selected number of local days (`7D` starts 6 days ago). Changing either date switches the preset to `custom`. The page converts local day boundaries to UTC SQLite timestamps (`YYYY-MM-DD HH:MM:SS`) before calling the API, sends `bucket=hour` only when `from === to`, and otherwise sends `bucket=day`. Both dates are required, dates must be valid, and `from` must be on or before `to`; invalid ranges show `ErrorNotice` and block the request.
- **Filters:** key, operation (all seven historical operation values including `proxy`), and provider selectors combine with AND; `Clear filters` appears when any is active. Key options accumulate from `byKey` rows in loaded reports, and provider options come from `GET /api/providers`. Historical operation values remain filterable; routing is search-only by default, with Firecrawl non-search passthrough available only through the off-by-default beta setting.
- **Refresh and polling:** the `Refresh` button triggers a non-silent load; a 15 second interval polls silently while the tab is visible.
- **Summary cards:** `Credits`, `Spend (USD)`, `Requests` with success/error counts, and `Top key` (highest credits, then requests; shows a dash when there is no usage).
- **Usage trend chart:** stacked `BarChart` by key with a `Credits` / `Spend` / `Requests` metric toggle. The top seven named keys by the selected metric are drawn individually, plus `Anonymous` when present; remaining keys aggregate into `Other keys`. Legend rows show per-series totals. Zero requests shows `No usage in this window`.
- **Breakdown tables:** `Usage by API key` lists key, owner, requests, credits, spend, errors, and last use; clicking a row or its expand button reveals per-key `Operations` and `Providers` tables from `byKeyOperation` and `byKeyProvider`. `Usage by operation` and `Usage by provider` panels sit below; `Usage by user` renders only when auth is enabled.
- **States:** first load shows skeleton cards, chart, and table; a failed initial load renders `LoadError` with Retry; later errors render `ErrorNotice` while keeping the loaded report; each panel has an `EmptyState` for zero rows.

### Access and key scopes

The Access page has `Users` and `API keys` tabs. Admins see all keys from `GET /api/keys`; non-admins see their own keys from `GET /api/keys/mine`.

- Active keys expose an `Edit scopes` button that opens the scopes dialog; revoked keys do not.
- The dialog loads the key's current scopes and uses the same scope picker as key creation (`all operations` plus `search`, `scrape`, `crawl`, `map`, `extract`, `batch_scrape`). Historical scopes remain selectable for existing keys even though routing supports `search` only by default; Firecrawl non-search passthrough requires the beta setting. The picker help text states that `all operations` permits every operation scope and narrow scopes are checked before routing.
- Saving sends `PATCH /api/keys/:id` for admins and `PATCH /api/keys/mine/:id` for non-admins, updating the key in place. The dialog states that changes apply immediately to new requests.
- At least one scope is required: the dialog disables `Save scopes` when the selection is empty, shows `At least one scope is required.`, and the submit handler refuses an empty selection before calling the API. Selecting `all operations` sets `["*"]`; selecting a narrow scope while `all operations` is active clears the wildcard first.
- Success shows a `Scopes updated` toast and reloads the key table; API errors render in the dialog with `ErrorNotice`.

### Settings and beta controls

The Settings page edits persisted policy in grouped panels: Authentication, Rate limiting, Request logging, Deployment, and the Beta panel. The Beta panel contains one switch, `Legacy Firecrawl passthrough`, bound to `settings.beta.firecrawlPassthrough`. It carries a `beta` badge and an `off (default)` state badge until enabled, and it is disabled for non-admin users. Saving sends `beta: settings.beta` with the other editable groups through `PATCH /api/settings`. Reset defaults calls `POST /api/settings/reset`, which restores `beta.firecrawlPassthrough` to `false`. Turning the switch on restores Firecrawl scrape, crawl, map, extract, batch scrape, and proxy passthrough on the next request; turning it off blocks those paths again immediately. Provider capabilities are not edited by the switch and stay `["search"]`.

### Request logs

The Logs page filters requests by search text, status, provider, operation, key, and a local `datetime-local` range converted to SQLite UTC. The `Key` drop-down is populated from `GET /api/keys` for admins and `GET /api/keys/mine` for non-admins.

- **Key column:** shows `keyName`, or `Deleted key` when a key ID has no matching key row, or `Anonymous` when there is no key; a second line joins owner username and key prefix with `·` when present. Expanded details also show the key ID, key name, owner, client IP, and error kind.
- **Credits column:** shows `creditsUsed` or a dash when null, with `costUsd` beneath it only when greater than 0. The server supplies `keyName`, `keyPrefix`, `keyUsername`, `creditsUsed`, and `costUsd` on each row.

### Design system

| Token | Dark | Light |
|---|---|---|
| Page ground | `#0a0b0c` | `#f3f1ea` |
| Panel | `#111315` | `#fbfaf6` |
| Raised panel | `#16191c` | `#ffffff` |
| Rail | `#070809` | `#e9e6dd` |
| Ink | `#f2f0e9` | `#17191b` |
| Muted | `#a0a4a9` | `#5b6064` |
| Dim | `#858a90` | `#6b7075` |
| Line | `rgba(242,240,233,.08)` | `rgba(22,24,26,.10)` |
| Accent | `#f0b35a` | `#8a5204` |
| Healthy | `#5dd39e` | `#167a56` |
| Warning | `#e8b04b` | `#8a5800` |
| Danger | `#f06d65` | `#b03a31` |

- Typography: Manrope Variable for UI; JetBrains Mono Variable for labels, metrics, IDs, and code. Fixed rem sizes; no fluid display type.
- Panels are ruled rectangles with 4 px radius, hairline borders, and a small uppercase header label. Avoid large rounded cards.
- Accent is reserved for the live lane, current navigation, focus, and primary-action hover. Status colors are semantic only.
- Status is never color-only: health badges include text (`healthy`, `auto-disabled`, `unverified`, `disabled`) and a dot.
- Motion is state-driven: 150–250 ms transitions, a one-time row entrance, live pulse on healthy dots, toast entrance. Reduced-motion media query disables all animation.
- Responsive: route rows collapse to two columns under 640 px; sidebar becomes a drawer under 980 px; filters wrap; tables scroll horizontally.

### Component conventions

- `Button` variants: `primary` (bone fill), `secondary` (outline), `ghost`, `danger`; sizes `sm`, `md`, `icon`.
- `Panel` owns the ruled module: header + body; use `bodyClassName="p-0"` for tables/route rows.
- `Dialog` uses Radix Dialog with overlay, title, description, body, footer; `wide` for provider/log detail.
- `Field` wraps label, control, and help text; inputs use `.input`, `.select`, `.textarea`.
- `ProviderTypeMark` is the only place that maps type → icon.
- `RouteBoard` is the signature element: priority box, provider identity, live badge, metrics, Firecrawl credit badge, health badge; standby lane below a labeled divider. Primary rows expose reorder controls, standby rows expose a probe action and the Firecrawl credit reset date, and the empty-primary warning states whether last-resort failover is on.
- `LoadError` is the failed-initial-load state. It carries `role="alert"` and a Retry action; do not use `ErrorNotice` as a substitute for a missing surface.
- Toggle buttons use `aria-pressed`; Access tabs use `role="tablist"`/`role="tab"` with `aria-selected`.
- Empty states teach the next action (add provider, send a request) instead of saying “nothing here”. Overview’s add-provider actions open the provider form, not just the Providers page.

## Gotchas & invariants

- **`dist/` is the served UI.** The backend watch mode does not rebuild the dashboard. Run `bun run build` or `bun run build:watch` after UI changes.
- **Hash navigation must be updated in four places.** Adding a page only to `App.tsx` leaves it unreachable from the rail and command palette.
- **Auth disabled means system admin, not no auth.** The UI shows an open control plane banner; mutations still work. Enabling auth requires an admin account.
- **The theme is stored in `localStorage` under `wsr-theme`.** Browser `prefers-color-scheme` is only the first-run default.
- **`crypto.randomUUID` is secure-context-only.** A dashboard served over plain HTTP on a LAN does not have it, even though `localhost` does. Client IDs go through `src/client/lib/random.ts`, which falls back to `getRandomValues` and then a time/random suffix. Do not call `crypto.randomUUID` directly in browser code.
- **Provider config is raw JSON in the form.** Type changes replace the config with the new adapter’s default; review the JSON before saving. Invalid JSON is rejected client-side and by the API.
- **Per-provider probe interval is a first-class form field.** It is a top-level `probeIntervalSeconds`, not part of the JSON config. Blank means use the global health interval; DeepSeek probes can bill.
- **Disabling authentication is a confirmed downgrade.** The Settings toggle opens a confirmation dialog and keeps the toggle on until the user confirms.
- **The first Access user defaults to Admin.** Creating a read-only first account would make Settings refuse to enable authentication. The empty state and dialog label the first account as the admin setup path.
- **API keys created while auth is off belong to the hidden `system` owner.** The Access dialog states this instead of showing an owner picker; those keys remain valid after authentication is enabled.
- **A provider secret is shown only once.** `apiKeySet`/`apiKeyHint` identify a saved key; clearing requires the “Clear saved key” checkbox, which sends `apiKey: ""`.
- **Reorder uses the full sorted provider list, not the filtered table.** Moving a row while a filter is active still computes order across all providers.
- **Logs are already redacted by the server.** Do not add client-side secret rendering; the body shown is what SQLite stored.
- **Credits are provider-reported; unknown values render as dash in Logs and 0 in analytics totals.** `creditsUsed` comes from provider response bodies. The Logs table shows a dash when `creditsUsed` is null; analytics sums treat nulls as 0, so totals and breakdowns show 0 (the chart footnote states that requests without a reported credit value count as 0 credits).
- **OpenCode and DeepSeek spend is an estimate.** `costUsd` is a fixed per-request estimate (`$0.01` OpenCode, `$0.00075` DeepSeek) computed from successful routed searches, not a provider invoice; the Analytics Spend card labels it `Computed from provider rates`.
- **Sub-cent spend uses extra decimals.** Nonzero spend below one cent renders with four to six decimal places; zero renders as `$0.00`, and provider billing totals keep two decimals.
- **Analytics only covers retained log rows.** The page reads `GET /api/analytics` from `proxy_logs`; cleanup removes rows older than `logging.retentionDays`, so older ranges show partial or zero usage. There is no separate analytics store.
- **Usage by user is hidden when auth is disabled.** The panel renders only when `/api/auth/state` reports `enabled: true`; owner data still appears inline in the API key table.
- **Analytics date inputs use local days converted to UTC.** `From` is local midnight and `To` is local 23:59:59, then both are converted to UTC SQLite timestamps; a single-day range sends `bucket=hour` and a multi-day range sends `bucket=day`.
- **The Analytics key filter is report-derived.** Options accumulate from `byKey` rows returned by loaded reports, not from `/api/keys`, so a key with no matching usage in any loaded range does not appear in the dropdown.
- **Overview chart empty state is expected on a fresh database.** Send a search request to populate it.
- **Credit data is a probe snapshot, not live billing.** `creditsCheckedAt` states its age. Firecrawl `readiness` mode never populates credits; use `auto`/`credit` with an API key.
- **The probe dialog explains quota failures.** A failed probe shows the failure kind, the persisted balance, and a note that an exhausted balance disables the provider immediately instead of counting toward the failure threshold; other failures keep the threshold note.
- **The beta Firecrawl passthrough toggle is runtime-only.** Saving it updates settings only; provider capabilities remain `["search"]`. Turning it off blocks new non-search requests immediately and reset defaults turns it off.
- **`formatDate()` treats space-separated timestamps as UTC.** SQLite stores `YYYY-MM-DD HH:MM:SS`; the helper appends `T`/`Z` before parsing.
- **The mobile drawer uses a fixed rail and a backdrop.** Do not set `overflow: hidden` on a parent of the rail; the dialog/topbar layering depends on the existing z-index order. Keep the closed rail `inert`; otherwise its controls remain in the tab order while off-screen.
- **E2E selectors rely on accessible names.** Buttons use `aria-label` with provider names (`Test <name>`, `Disable <name>`), switches have labels, and page headings are level 2. Keep those names stable.

## Related docs

- [`screenshots/README.md`](screenshots/README.md) — screenshot provenance and capture method.
- [`design.md`](design.md) — durable visual system and component language.
- [`api.md`](api.md) — management endpoints used by the UI.
- [`architecture.md`](architecture.md) — routing state the UI renders.
- [`testing.md`](testing.md) — Playwright coverage and selectors.
