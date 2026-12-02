# Bison Sales Dashboards

Standalone project that turns Odoo data into self-contained HTML dashboards for
the office TV screens — kiosk display, not a chat tool. Phase 1 reproduces the
Dashboard Ninja "Sales Graph" (cumulative daily Target / Breakeven / Orders /
Invoiced for the current month) using only Odoo's ORM (`search_read` /
`read_group`), no raw SQL, then generalises into a small YAML-config system so
new dashboards mostly don't need new code.

This is separate from the `../outputs/server.py` MCP server, though it reuses
the same `OdooClient` connection pattern (env-var creds, XML-RPC, the same TLS
relaxation for this network's inspection appliance).

## Architecture

There are two moving parts: a static HTML shell, and one Pages Function per
dashboard that queries Odoo when asked.

```
Cloudflare Pages Function  functions/<dashboard>/data.json.js
  → serves GET /<dashboard>/data.json
  → queries Odoo at request time via /jsonrpc (lib/)
  → computes cumulative sums, weekend folding, CRM weighting, returns JSON
  → Odoo credentials are Pages secrets; nothing else can reach them
  → same domain as the HTML, so Cloudflare Access gates it with the same
    policy — verified by requesting it unauthenticated and confirming a
    302 to the Access login rather than a 200 with data

Static shell  (generate.py --shell → Cloudflare Pages)
  → Jinja renders title/theme/panel grid from config/*.yaml only
  → contains NO Odoo data and needs NO Odoo credentials to build
  → deployed by GitHub Actions on push, not on a schedule

TV browser
  → opens the Pages URL once, authenticates through Cloudflare Access
  → fetches data.json immediately, then every `refresh_seconds` (120s)
  → redraws Chart.js in place; no page reload, no flash
```

### How it got here, and what was wrong with the previous designs

**GitHub Actions on a cron** (first attempt) failed twice over: its
`schedule:` trigger is unreliable at short intervals (multi-hour gaps observed
against a nominal `*/10` cron), and Actions minutes are billed per run, so a
2-minute cadence would have cost roughly **$150+/month** on a private repo.

**A cron Worker writing to KV** (second attempt) fixed the reliability and the
cost, but broke in two ways of its own:

1. *KV write quota.* Two keys × 720 cron firings/day = 1,440 writes against a
   free-tier cap of 1,000/day. Writes silently began failing partway through
   each day. Fixed at the time by combining both dashboards into one write.
2. *CPU limit.* The free tier allows **10ms CPU per invocation**, and the job
   exceeded it (`outcome: "exceededCpu"`), so KV stopped being written
   entirely and the screens went hours stale. The main cost was pulling ~734
   `crm.lead` rows and parsing them all to produce five numbers — now done
   with `read_group` so Postgres aggregates and five rows come back.

The current design removes the Worker, the KV namespace, the cron trigger and
the write quota altogether: the Function does the query when the page asks. A
single screen polling every 2 minutes is ~720 Odoo queries/day, the same
volume the cron was doing, so nothing is worse off for load.

### Two things to know about the current design

**The 10ms CPU ceiling applies, but there is now ~18x headroom.** Pages
Functions run on the Workers runtime, so the free tier's 10ms CPU/invocation
limit is overhead. Measured with `npm run cpucheck`:

| | XML-RPC (original) | JSON-RPC (current) |
|---|---|---|
| Parsing, per request | **11.28 ms** — over budget by itself | **0.57 ms** |
| Share of the 10 ms budget | >100% | **5.7%** |
| Data received | 283 KB | 62 KB |
| Wall clock | 6.3 s | 2.3 s |

Two changes got it there: Odoo's `/jsonrpc` endpoint instead of `/xmlrpc/2/*`
(native `JSON.parse` rather than a hand-written parser — ~35x cheaper on the
same data, verified identical results), and request-scoped call dedup in
`OdooClient` so repeats like the subscription-name lookup happen once.

Run `npm run cpucheck` before adding a panel or if the screens go stale — it
prints the per-call breakdown and warns above 50% of budget. **If it is ever
genuinely breached, the fix is the Workers Standard plan at $5/month** (30s
CPU), not an architecture change.

**The aggregation logic exists in two languages.** `dashboards/*.py`
(Python/pandas) and `lib/*.js` are independent implementations of the same
rules, because Cloudflare's Python runtime can't give `xmlrpc.client` a working
socket transport. `lib/` is what production uses; the Python path is kept for
local preview and — more usefully — as the reference the JS is diff-tested
against (`npm run livetest` compares every series, panel, KPI and table row on
live data). They are *not* mechanically kept in sync: change a business rule
and you must change it in both, then run the parity check. `lib/configs.js`
likewise duplicates `config/*.yaml`. This is the real remaining cost of the
design and it is not an oversight.

## Project layout

```
sales-dashboards/
  dashboards/
    odoo_client.py       OdooClient (XML-RPC — fine here, no CPU limit)
    data_sources.py      generic read_group-by-day/-month/-team helpers
    special_sources.py   composite sources (the Orders line, see below)
    crm_sources.py       the KPI count and the pipeline table
    division_sources.py  per-division actual-vs-target scalars (the meters)
    config_schema.py     YAML -> DashboardConfig/SeriesConfig
    build.py             config -> data.json payload (cumulative sums, pandas)
    shell_build.py       config -> data-less payload for the deployed HTML
    render.py            payload -> index.html + data.json (Jinja2)
  templates/
    dashboard.html.j2       single-chart TV layout
    multi_dashboard.html.j2 multi-panel grid layout
  config/
    sales_graph.yaml      single-chart dashboard
    sales_dashboard.yaml  multi-panel dashboard
    division_meters.yaml  the per-division thermometer board
  scripts/
    generate.py           CLI entrypoint (--shell for the no-Odoo render)
  functions/              Cloudflare Pages Functions. THE only thing that
                          talks to Odoo in production. Same domain as the
                          HTML, so they inherit the Access gate.
    <dashboard>/data.json.js
  lib/                    the JS data layer the Functions import (a parallel
                          implementation of dashboards/*.py — see Architecture)
    jsonrpc.js             JSON-RPC codec (replaced a hand-rolled XML parser;
                           see the CPU table above for why)
    divisionSources.js     the division mapping + meter scalars
    index.js               buildDashboardPayload(env, name)
    *.test.mjs             unit tests — `npm test`, no network or creds needed
    *.livetest.mjs         live-Odoo tests + the JS-vs-Python parity check —
                          `npm run livetest`
  .github/workflows/
    refresh.yml            push/manual-triggered shell build + Pages deploy
  output/                 generated HTML/JSON (gitignored, deploy artifact only)
```

## Local setup

```bash
cd sales-dashboards
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt      # Windows
# .venv/bin/pip install -r requirements.txt        # macOS/Linux

cp .env.example .env
# edit .env: ODOO_URL / ODOO_DB / ODOO_USERNAME / ODOO_PASSWORD
```

Two ways to run it locally, for different jobs.

**Preview the HTML with real data baked in** (no Cloudflare involved):

```bash
.venv/Scripts/python scripts/generate.py --all
```

Then serve `output/` over HTTP (`python -m http.server`) — not `file://`,
because the page fetches `./data.json` on a relative path.

**Exercise the real production path** — the Pages Function querying Odoo live,
which is what actually runs in production:

```bash
cp .env .dev.vars                       # gitignored; how wrangler passes secrets
.venv/Scripts/python scripts/generate.py --all --shell
cp -r functions output/
npx wrangler pages dev output --port 8811
curl -s http://127.0.0.1:8811/sales_graph/data.json | head -c 400
```

This is the check that matters before deploying, because it runs the Function
code, the `lib/` data layer and the shell HTML together. Note that Cloudflare
Access does not apply locally, so the local endpoint is unauthenticated —
that's expected, and it's why production must be verified separately (see
"Keeping it running").

Tests:

```bash
npm test         # unit tests: JSON-RPC codec, date/weekend logic, folding, refunds. No creds.
npm run livetest # live Odoo: JS-vs-Python parity, THEN dashboard-vs-original-SQL
npm run sqlcheck # just the dashboard-vs-SQL diff
```

### Why there are two different live checks

`compare.livetest.mjs` proves the JS and the Python agree **with each other**.
That is worth having, but it is not a correctness check — and twice now they have
agreed perfectly while **both being wrong**. The refund sign and the month-start
weekend fold were each found by a human exporting the Ninja graph to xlsx and
diffing by hand; the parity suite was green through both.

`sqlparity.livetest.mjs` is the fix for that blind spot. It rebuilds all four
series from raw `read_group` calls that transcribe the original Dashboard Ninja
SQL, importing **none** of the aggregation logic, and diffs the result against
the live dashboard. Two independent readings of the business rules agreeing is a
real check; one implementation agreeing with its own twin is not.

It also encodes the two places the dashboard **deliberately** differs from the
SQL, as assertions rather than silence:

1. **Days with no target.** The SQL joins activity onto `x_daily_sales_targets`
   rows, which don't exist at weekends, bank holidays or the Christmas shutdown,
   so orders and invoices on those days vanish. The dashboard folds them onto the
   previous target day. The check asserts the gap between the two equals the
   folded money *exactly and nothing else*, for Orders and Invoiced — a stronger
   claim than "the totals match".
2. **Service-contract population.** See below. The check reports the difference
   and fails only if the *dashboard* is the one missing money.

It also asserts that the **division board sums to the company Orders line**. That
reconciliation is what exposed the per-division refund bug, so it is now checked
every run rather than by eye.

### Churn: both live checks run against a moving target

This is a live, in-use ERP. Orders are confirmed and edited while the checks run,
and the difference always lands on **today's** bucket, which looks exactly like a
bug. Observed on one afternoon: £583.30 at 10:11:42, £327.00 at 14:25:06, and a
£12,473.75 order at 14:20:15 that moved a whole day's figure between two runs
minutes apart. That produced a false "DO NOT SHIP" twice.

Both checks now account for it, and neither uses a blind fudge factor:

- `sqlparity` reads the SQL side **either side of** the dashboard build, and
  labels a figure that moved in between as live movement.
- `compare` (JS vs Python) can't re-read a payload another process wrote minutes
  ago, so it asks Odoo what actually changed: it sums `sale.order` records with
  `write_date` after the Python payload's `generated_at`, and accepts a difference
  on today's bucket only if it is within that. A difference on any earlier bucket,
  or larger than the measured churn, still fails.

If a check reports churn, re-run it when the book is quiet to get a clean pass.

## Adding a new dashboard

Most dashboards are just "one model, one date field, one measure, summed per
day" — that's a plain YAML file, no code:

```yaml
name: my_dashboard
title: "My Dashboard"
chart_type: line
unit: currency          # or "number"
currency_symbol: "£"
refresh_seconds: 300
theme:
  background: "#ffffff"
  font_color: "#111111"
  header_bg: "#2b6cb0"
  header_font_color: "#ffffff"
series:
  - key: some_series
    label: "Some Series"
    color: "#2b6cb0"
    source: read_group
    model: sale.order
    domain: [["state", "=", "sale"]]
    date_field: date_order
    measure: amount_untaxed
    cumulative: true
    extend_to_month_end: false   # true = draw the whole month (pace/reference lines)
```

Drop it in `config/`, run `generate.py --all`. That's the whole "config, not
code" path from requirement 4.

**A new YAML config alone will not go live.** The YAML drives the HTML shell
(title, theme, panel grid). The *data* comes from the Pages Function, which
reads `lib/configs.js` — so a new dashboard also needs:

1. its config added to `lib/configs.js`,
2. any new composite source added to `lib/specialSources.js` / `lib/crmSources.js`,
3. a Pages Function at `functions/<name>/data.json.js` (copy an existing one and
   change the dashboard name),
4. the name accepted in `buildDashboardPayload()` in `lib/index.js`.

Then `npm run livetest` to confirm the JS and Python agree. This four-step
duplication is the cost noted in Architecture; it's the price of the data layer
running on Cloudflare's JS runtime rather than in Python.

**When it doesn't fit that shape** — e.g. the Sales Graph's "Orders" line,
which is really three sums combined (confirmed orders + proformas +
a monthly subscription-invoicing lump, all by different domains/models) before
the running total is taken — write a small Python function in
`dashboards/special_sources.py`, register it in `COMPOSITE_SOURCES`, and
reference it from the config as `source: my_function_name` instead of
`source: read_group`. `sales_orders_component` is the existing example to
copy.

## Multi-panel dashboards

Some Dashboard Ninja exports are a whole screen, not one chart — e.g.
`config/sales_dashboard.yaml` (two line charts, a KPI tile, and a pipeline
table, in a 2-column grid). This is a **separate config shape**, detected
automatically by the presence of a top-level `panels:` key — `generate.py`
picks the right builder/template on its own, no flag needed.

Each panel has a `type` (`line_chart` | `kpi` | `meter_group` | `activity_bars` | `table`), a `col`
(`left`/`right`) and `flex` (relative height weight within that column —
e.g. a short KPI tile at `flex: 3` above a taller table at `flex: 6`), plus
its own `theme:` (panels can have wildly different colours, like the blue KPI
tile against otherwise-white panels).

- `line_chart` panels reuse the same `series:` shape as a single-chart
  dashboard, plus `granularity: day` or `month` (month-granularity panels use
  a full calendar year as their x-axis instead of the current month, and
  `extend: true` means "draw to December" rather than "draw to month-end").
  Composite sources need a monthly-bucketed twin if a daily one already
  exists for another panel — `orders_ytd_monthly_component` in
  `special_sources.py` is the Year-To-Date analogue of
  `sales_orders_component`, since the two charts bucket the same underlying
  data differently (daily-this-month vs monthly-this-year).
- `kpi` and `table` panels have no generic "config, not code" path — they're
  backed by a named Python function (`source: crm_new_opportunities_week`,
  `source: crm_pipeline_table`, both in `dashboards/crm_sources.py`) since a
  scalar count or a grouped-and-weighted table doesn't reduce to "one model,
  one measure, groupby date" the way a chart series does. `columns:` on a
  table panel just describes how to *format* whatever rows the source
  function returns (`text` | `number` | `currency`).

The zoom control on this template is intentionally independent from the
single-chart dashboard's (separate `localStorage` key) — they're different
pages, plausibly on different physical screens, and shouldn't fight over one
saved scale preference.

A column with no panels in it is not emitted at all — otherwise its `flex-grow`
would reserve half the screen for nothing, which is what a single-panel
dashboard like `division_meters` is.

## The division meters (`type: meter_group`)

`config/division_meters.yaml` brings back the per-division WIG scoreboard Bison
ran in Excel until 2023: **Machinery / Consumables / SAS / TOTAL**, each as a
vertical thermometer showing actual against target.

The point is the disaggregation, not the chart. The 2023 sheet's overall "72% of
target" was Machinery 72%, Consumables 7%, SAS 231% — three completely different
situations averaging into one unremarkable number, which is exactly what the
company-total panels still hide. On the day this was built it read 17% overall =
Machinery 0%, Consumables 88%, SAS 15%.

**It is a meter, not a chart, and deliberately not Chart.js.** One ratio against
a limit is a `div` track with a percentage-height fill: Chart.js has no gauge
type and faking one with a stacked bar fights the tool, while CSS gives
GPU-accelerated transitions for free and honours `prefers-reduced-motion` in one
media query. Chart.js animation is globally disabled here for kiosk stability, so
a CSS meter sidesteps that too.

Two config knobs, both live in `config/division_meters.yaml` **and**
`lib/configs.js`:

| Key | Values | Meaning |
|---|---|---|
| `period` | `day` (current) / `month` | today vs today's daily target, or month-to-date vs the **month-to-date** target |
| `measure` | `orders` (current) / `invoiced` | which actual to meter |

Things that are load-bearing rather than cosmetic:

- **All four tubes share one 0–100% scale.** Over target, the *fill* caps at the
  top and the overflow is signalled by a green cap band plus a `+131% over
  target` badge. Giving each tube its own max would make them non-comparable,
  which defeats the point of standing them side by side. The true percentage is
  *always* rendered as text, so no figure is ever gated by the visual.
- **A weekend rolls back to Friday.** `x_daily_sales_targets` has no weekend rows
  at all, so a Saturday would otherwise divide by a zero target while Saturday's
  orders sat invisible. The window becomes Friday–today, which is the same fold
  the charts already apply.
- **`period: month` compares to-date against to-date**, never against the
  full-month target. Settled precedent here — see the `summarise()` note in
  `static/views.js`.
- **Animation is one-shot only, and never load-bearing.** The fill height is set
  synchronously and the rise-from-empty is a CSS keyframe applied only when
  `document.visibilityState === 'visible'`. An earlier version primed a
  transition from a `requestAnimationFrame` callback, which does not fire in a
  hidden tab — a page opened in a background tab (what a rotation of dashboards
  does) painted empty tubes and stayed that way. A paused animation also *holds*
  the fill at its `from` keyframe of zero, hence the visibility gate. Values are
  only re-written when they actually changed, so the 120s refetch doesn't make the
  wall twitch on identical numbers.
- **TOTAL sums the source, not the three rows.** A record on no team, or on a
  fourth team someone adds in Odoo without mapping it, still reaches the company
  figure. `npm run livetest` prints the gap if the parts stop adding up to the
  whole. TOTAL's *target* is the company field, not the sum of the three, so this
  page and the Sales Graph can't disagree about what the company target is.
- **Credit notes must be netted per team, not summed.** They carry a positive
  `amount_untaxed` in Odoo, so `readGroupNetByTeam` groups by `team_id` AND
  `move_type` and subtracts `out_refund`. This was missed when the meters were
  first written — the company line already netted, the per-division split didn't,
  and a single £417.00 credit note made the board over-read by £834.00. The only
  visible symptom was the divisions no longer summing to the Orders line above
  them, so `npm run sqlcheck` now asserts that reconciliation on every run, and
  `lib/divisionrefunds.test.mjs` pins it offline.

## Rep activity (`type: activity_bars`)

`config/activities.yaml` (served at `/activities/`) brings back the per-rep
activity tracker Simon kept in Excel until Odoo went live: one split bar per rep,
its length the rep's **points**, its segments the share of those points from
each activity type.

**Points** (Lyall's rule, the same one used to backfill the old spreadsheet from
Odoo in `../activity-tracker/`): a call in or out is 1, contacted or not; a visit
(Appointment or Site Demo) is 1, or 5 if **Contacted Call** is ticked; a showroom
visit is 5. An **email** counts as an activity but scores 0 points, so it shows in
each rep's activity count and the legend but takes no width on the bar. Action and
Online Meeting aren't counted at all.

**Where the numbers come from.** Marking an activity done in Odoo deletes the
`mail.activity` and leaves a chatter `mail.message` carrying
`mail_activity_type_id` and `contacted_call`, authored by whoever marked it done.
So the source is one `read_group` on `mail.message` per period, grouped by
author, type and the tick — at most 60 rows back. Reps are matched by
**partner** id (the author), not user id; both lists live in
`lib/activitySources.js` and `dashboards/activity_sources.py`.

Things that are load-bearing rather than cosmetic:

- **The Contacted tick was adopted unevenly.** Simon from about April 2024, Braden
  and Angus from January 2025, Roddy almost never. An unticked visit scores 1 —
  that was decided, not overlooked, so don't "fix" it by scoring visits as 5.
- **Every period is in the payload** (this week, last week, this month, year to
  date — four small read_groups, concurrently), so the desktop period buttons cost
  no request, the same principle as the chart views. The period is read from the
  URL (`?period=last_week`), so a kiosk can be pinned to one and keeps it across
  reloads; without one it opens on the config's `period`.
- **One shared scale.** Bars are sized against the busiest rep in the period, so
  rows are comparable; reps are re-sorted by points on every render.
- **Detail lives in hover cards, not captions** (desktop only; a kiosk has no
  pointer). A rep's points total shows each type's points and share; a call or
  visit segment shows the Contacted Call split as a two-part bar with counts and
  shares. That split is why each rep carries `contacted` counts as well as
  `counts` — a call scores 1 either way, so the tick appears nowhere else.
  On **Year to date only**, a rep's name shows their orders and **£ per point** —
  the Sales Graph's Orders line (confirmed non-contract orders plus proformas)
  split by the order's Salesperson, divided by points. Shorter periods carry no
  orders on purpose: one machine order swings a week or month wildly. Billy has
  no orders credited to him in Odoo, so he reads £0.
  **Results, not workings**: figures and percentages only — no multipliers, no
  "count × points", no scoring rule on the page (it lives in this README). Show,
  don't tell: no helper text, no instructions for hovering, labels of 1–3 words.
- **Refreshes every 5 minutes**, not 2: activity moves slowly, and year-to-date is
  the heaviest query the dashboards put on `mail.message`.
- **UTC days**, like the rest of the project. During BST an activity marked done
  between 23:00 and midnight on a Sunday lands in the next week; nobody logs calls
  then.
- **Checks.** `lib/activity.test.mjs` pins the scoring, the period edges (Monday,
  Sunday, early January) and label contrast. `npm run sqlcheck` rebuilds *last*
  week from per-type `search_count` with the rule restated — last week is closed,
  so a difference there is real, never churn — and fails if a new activity type
  that looks like a call or visit appears unscored. `npm run livetest` diffs JS
  against Python, measuring activity churn since the Python run.

## Keeping it running

There is one deploy: the Pages project. It carries both the HTML shell and the
Functions.

```bash
npm test                                            # always, before deploying
npm run livetest                                    # if you touched lib/ or dashboards/
.venv/Scripts/python scripts/generate.py --all --shell
cp -r functions output/
npm run deploy                                      # wrangler pages deploy output
```

Pushing to `main` does the same thing via GitHub Actions, so normally you just
push. Deploy by hand only when you want to skip CI.

**Where the secrets live:**

- **Odoo credentials** — Cloudflare **Pages** secrets only (`wrangler pages
  secret put <NAME> --project-name bison-dashboards`). Four of them:
  `ODOO_URL`, `ODOO_DB`, `ODOO_USERNAME`, `ODOO_PASSWORD`. Nothing else in the
  system can reach Odoo; GitHub no longer holds these at all.
- **GitHub Actions** — only `CLOUDFLARE_API_TOKEN` (scoped to *Pages: Edit*)
  and `CLOUDFLARE_ACCOUNT_ID` (`5d255a554c200f7a0de4cd895d4d4073`). CI renders
  with `--shell`, so it has no reason to talk to Odoo.
- **Locally** — `.env` for the Python path, `.dev.vars` for `wrangler pages
  dev`. Both gitignored.

**Live now:**
- **https://bison-dashboards.pages.dev/sales_graph/**
- **https://bison-dashboards.pages.dev/sales_dashboard/**
- **https://bison-dashboards.pages.dev/division_meters/**
- **https://bison-dashboards.pages.dev/activities/**

All are gated by Cloudflare Access, including the `/data.json` endpoints —
confirmed by requesting them unauthenticated and getting a 302 to the Access
login rather than a 200 with data. The policy covers paths that don't exist yet
too (`/division_meters/data.json` returned 302 before it was ever deployed), so a
new route is gated on arrival rather than briefly open — but re-check anyway after
any change that adds one. Whoever administers Access should confirm the policy is
scoped to the right people; that policy was not configured from here.

### If the screens go stale

In order of likelihood:

1. **`/data.json` returning 502.** Open it in an authenticated browser tab. The
   body carries the error message. If it mentions CPU, see the 10ms ceiling
   note in Architecture — the answer is the $5/month Workers Standard plan.
2. **Check Cloudflare → Workers & Pages → your project → Functions metrics**
   for error rate and CPU time P90. A rising P90 near 10ms is the early
   warning that used to be invisible.
3. **Odoo unreachable or credentials rotated.** `npm run livetest` locally will
   fail the same way and tell you which.
4. The page shows a red stale banner after 4× the refresh interval without a
   successful fetch, so a dead feed announces itself rather than quietly
   showing old numbers.

## Pointing a screen at it

Any smart-TV/kiosk browser: open the Pages URL and leave the tab open.
- Disable the TV's screensaver/sleep timer for that input/app.
- The page redraws its data every `refresh_seconds` (2 min for the two live dashboards)
  without reloading, and does one full reload every 6 hours as a safety net
  against stuck JS state — you won't need to touch it day-to-day.
- If the data feed goes stale (no successful refresh for 4× the refresh
  interval) a red banner appears so you know it's showing old numbers rather
  than silently going wrong.

### Screenshot button (desktop only)

Every page has a camera button in its header outside kiosk mode
(`static/screenshot.js`, shared by both templates). It renders the page as it
stands — current view, period and zoom — to a PNG at 2x, downloads it as e.g.
`Rep Activity - Last week - 2026-11-22 1430.png`, and also copies it to the
clipboard where the browser allows. Elements marked `data-no-capture` (the button,
the zoom control) are left out; the stale-data banner deliberately is not.

- **Kiosk screens never load it.** The button is hidden under `data-mode="kiosk"`
  and the capture library is fetched from jsDelivr only on the first click.
- **It is html2canvas-pro, not html2canvas.** The browser reports the Sales
  Graph's `color-mix()` borders as `color(srgb …)`, which html2canvas 1.4.1 can't
  parse, so the whole capture failed. -pro is a drop-in that can.

## Phase 2 (not built): Dashboard Ninja JSON → config, via MCP

Feasible, with a caveat. A tool like `translate_dashboard_ninja_export(json)`
could have Claude read the export's `ks_custom_query`, `ks_ylabels`, colours
etc. and draft a `config/*.yaml` automatically — that part's straightforward
for exports shaped like this one (per-model sums grouped by date).

What it can't do reliably is fully automatic translation of *arbitrary* SQL:
Dashboard Ninja lets you write anything Postgres can express (arbitrary
joins, window functions, subqueries), and Odoo's ORM domains/read_group can't
represent all of that. The realistic version of this tool is an **assisted
draft generator** — it produces a best-effort config plus a plain-English
list of anything in the query it couldn't map (e.g. "this join has no ORM
equivalent, write a composite source for it manually"), the way this project
itself needed one hand-written `special_sources.py` function for the
Sales Graph's subscription-invoicing lump sum. Worth building once you have
2-3 more dashboards to migrate and can see the actual pattern of what maps
cleanly vs. what needs a human.

## Notes on the Odoo v18 field mapping (Sales Graph)

The original SQL referenced tables/fields that don't exist 1:1 in this Odoo
version; the config maps them as:

| SQL export | This Odoo instance (checked live) |
|---|---|
| `x_daily_sales_targets` (`x_studio_date`, `x_studio_company_daily_target`, `x_studio_company_daily_breakeven`) | same model/fields, still present |
| `bison_core_account_move_gp_report` | registered as model `bison_core.account_move_gp_report` (fields: `sales_target_date`, `aml_total_net`, `move_id`, `move_type`) |
| `sale_subscription` (table of contract `code`s) | **legacy table, do not use** — see below. Subscriptions are now `sale.order` records with `is_subscription = True`; matched to invoices via `account.move.invoice_origin` |
| `machinary_stage_id = 2` (Proforma) | confirmed live: stage id 2 = "PROFORMA" |

### The days come from the targets table — "always trust Odoo" (Dec 2026)

The daily chart's days are **exactly the dates in `x_daily_sales_targets`** for
the month (Guy's Daily Sales Targets page), the same rows the original Ninja
graph plotted. That table already leaves out weekends, bank holidays and the
Christmas shutdown — December 2026 stops on Thu 24 Dec; 31 Aug 2026 (bank
holiday) isn't there. The dashboard used to draw its own Monday–Friday calendar
instead, so the shutdown and every bank holiday appeared as target-less days and
the pace lines went flat across them.

Activity dated on a day that isn't in the table folds onto the **previous**
target day (so weekend and holiday orders show at once), or onto the **first**
target day if the month has none before it (the Aug 2026 month-start data-loss
fix). Nothing is ever dropped. `axisDays` / `foldOntoAxis` / `fetchTargetDays`
in `lib/dataSources.js`, mirrored by `_axis_days` / `_fold_onto_axis` /
`_target_days` in `dashboards/build.py`; pinned in `lib/folding.test.mjs`.

Consequences: if a month's targets haven't been loaded in full, the chart shows
only the days that have been; a month with **no** target rows falls back to
Monday–Friday so it still draws.

### Contract orders are excluded from the Orders leg (Aug 2026)

A service contract used to be counted **twice**: once when the contract order was
confirmed, and again when it invoiced. £6,542.30 in August 2026 alone, across six
orders. The confirmed-orders leg now excludes contract orders and their children
(`plan_id is null and subscription_id is null`), matching the reference SQL, so a
contract reaches Orders only through its invoicing.

Two things to know:

- **The proforma leg is deliberately NOT filtered the same way.** The reference
  SQL applies the exclusion only to confirmed orders, and this mirrors it.
- **`CONTRACT_PLAN_IDS = [1, 2]` is hardcoded**, in `lib/specialSources.js` and
  `dashboards/special_sources.py`, because the SQL says `plan_id in (1,2)`. Those
  are the only two `sale.subscription.plan` records that exist ("Upgraded Service
  Contract" monthly, "Upgraded Annual Contract"), so today it means "has a plan" —
  but **a third plan would silently stop counting in both**. `npm run sqlcheck`
  fails if a plan outside the list appears, which turns that drift into a loud
  error rather than quietly missing money. If you add one, update both files *and*
  the SQL.

### Which service contracts count — RESOLVED (Aug 2026)

This was the one open question left by the Ninja xlsx comparison: the dashboard
reported £8,581.93 more service-contract invoicing than Ninja did, and settling it
needed someone to inspect a table the ORM cannot reach. A corrected SQL query
settled it, and it **confirms the dashboard**.

The original SQL selected contract invoices with:

```sql
invoice_origin in (select code from sale_subscription)
```

`sale_subscription` is a **pre-migration legacy table**. It holds only the old
`SUB###`-coded contracts — 47 of them in August 2026, worth £15,506.25. The
contracts created since the migration have ordinary numeric `sale.order` names and
can never appear in it, so that query under-counted by every newer contract and
drifted further with each one added. Measured in August 2026: 47 invoices /
£15,506.25 against the correct 78 invoices / £28,952.80.

(Note the SUB codes are not lost — `SUB061`, `SUB037` etc. are live `sale.order`
records with `is_subscription = True`, so the dashboard's criterion catches those
47 as well as the 31 newer ones. The legacy table is a stale copy, not a
separate population.)

The corrected SQL finds them relationally instead, via a line-level join
`account_move_line → sale_order_line_invoice_rel → sale_order_line → sale_order`
where `is_subscription OR subscription_id IS NOT NULL`. In August 2026 that
selects **exactly the same 78 invoices** as the dashboard's `invoice_origin`
match, and all four series agree to the penny on every day of the month.

**Why the dashboard still matches on `invoice_origin` rather than switching to the
relational join:** over 2026 the join misses **20 invoices, net £5,800.64**. They
carry a subscription order in `invoice_origin` but have no row in
`sale_order_line_invoice_rel` at all — e.g. invoice `187375`, origin `188656`,
whose order *is* `is_subscription`, and whose single line has `sale_line_ids = []`.
Adopting the join verbatim would quietly drop that money from the Year-To-Date
chart. None of the 20 fall in August, which is why the two agree exactly this
month. `npm run sqlcheck` reports this gap every run, and fails if it ever
inverts — i.e. if the join starts finding contract invoices the dashboard misses,
which is what a blank or comma-joined `invoice_origin` would cause.

(The double-count this used to cause is fixed — see the section above.)

## Notes on the Odoo v18 field mapping (division meters)

Verified against live Odoo. There are exactly **three** `crm.team` records, so
this is a closed 1:1 mapping and the three divisions are the whole business.

| Division | `crm.team` id | Daily target field on `x_daily_sales_targets` |
|---|---|---|
| Machinery | **5** (`MACHINERY`) | `x_studio_machinery_daily_target` |
| Consumables | **7** (`CONSUMABLES`) | `x_studio_consumables_daily_target` |
| SAS (service) | **6** (`SAS`) | `x_studio_sas_daily_target` |

Both actuals sources carry `team_id` (`sale.order`, and
`bison_core.account_move_gp_report`), so per-division actuals are a `read_group`
on `team_id` — no joins, no new models. `account.move` carries it too, which is
how the subscription component gets attributed.

**Ignore the other `x_studio_*_daily_target` columns** (ARB, BC, CC, GBH, PCD,
RHB, SRH, Grange). They are per-salesperson, not divisions — and their labels
disagree with their field names (`x_studio_cc_daily_target` is labelled "CJB
Daily Target", `x_studio_gbh_daily_target` is "LMJ"), i.e. initials.

Two things worth knowing about the data:

- `x_daily_sales_targets` has **no weekend rows at all** — they're absent, not
  zero. Hence the Friday rollback.
- The division `orders` measure counts subscription invoicing on its real
  `invoice_date`, whereas the company Orders line pins the whole month's lump to
  the month's first day with activity (the original SQL joined one monthly total
  onto one row). A single-day meter has no "first day of the month" to pin to.
  The two therefore reconcile exactly whenever the month's subscription invoices
  all fall inside the window — they did on the day this was built: divisions
  month-to-date summed to £36,708.80 orders / £26,198.47 invoiced, matching the
  Sales Graph's cumulative figures to the penny.
