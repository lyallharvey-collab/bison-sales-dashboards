/**
 * Diff the live dashboard against the ORIGINAL Dashboard Ninja SQL.
 *
 * WHY THIS EXISTS, and why `npm run livetest` was not enough: that check proves
 * the JS and the Python agree WITH EACH OTHER. Twice now they have agreed
 * perfectly while BOTH being wrong — the refund sign and the month-start
 * weekend fold were found by a human exporting the Ninja graph to xlsx and
 * diffing by hand, and the parity suite stayed green throughout. This file is
 * the independent source of truth those bugs slipped past.
 *
 * So: nothing here imports the aggregation logic. The four series are rebuilt
 * from raw read_group calls that transcribe the SQL directly. If this and
 * lib/buildSalesGraph.js agree, two independent readings of the business rules
 * agree — which is a real check.
 *
 * Reference SQL: revision 3 (Aug 2026). What each revision fixed:
 *   - refunds are subtracted: `case when move_type = 'out_invoice'
 *     then amount_untaxed else 0 - amount_untaxed end`.
 *   - service contracts are found by a LINE-LEVEL JOIN
 *     (account_move_line -> sale_order_line_invoice_rel -> sale_order_line ->
 *      sale_order) instead of `invoice_origin in (select code from
 *      sale_subscription)`, which read a legacy table holding only
 *      pre-migration SUB-coded contracts and so under-counted by every
 *      contract created since.
 *   - rev 3: the confirmed-orders leg now excludes contract orders
 *     (`plan_id is null and subscription_id is null`), so a contract is no
 *     longer counted once on confirmation and again on invoicing — worth
 *     £6,215.30 in August 2026 alone. And the contract population is scoped to
 *     `plan_id in (1,2)` rather than any subscription.
 *
 * TWO DELIBERATE DIVERGENCES, both asserted rather than ignored:
 *
 * 1. DAYS WITH NO TARGET. The SQL joins activity onto rows of
 *    x_daily_sales_targets, which has no rows for weekends, bank holidays or the
 *    Christmas shutdown, so activity on those days is silently dropped. The
 *    dashboard's days are those same rows (since Dec 2026 — it used to draw its
 *    own Monday–Friday calendar), and it folds the off-row activity onto the
 *    previous target day instead. The difference between the two series must
 *    therefore equal the folded money EXACTLY and nothing else — a stronger
 *    statement than "they match", and what this file asserts. The fold rule is
 *    restated here independently on purpose.
 *
 * 2. SERVICE-CONTRACT POPULATION. 20 invoices in 2026 (net GBP 5,800.64) carry a
 *    contract order in invoice_origin but have NO row in
 *    sale_order_line_invoice_rel, so the SQL's line-level join misses them and
 *    the dashboard's invoice_origin match catches them. Verified: e.g. invoice
 *    187375, origin 188656, whose order IS on a plan, whose single line has
 *    sale_line_ids = []. The dashboard is MORE complete here, so this file
 *    reports the gap and does not fail on it. None fall in August 2026, which
 *    is why the two agree exactly this month. It DOES fail if the gap inverts.
 *
 * It also fails if a sale.subscription.plan outside CONTRACT_PLAN_IDS appears:
 * both the SQL and the dashboard hardcode plans 1 and 2, so a third plan would
 * silently stop counting, which is the exact shape of the last three bugs.
 */
import { readFileSync } from 'node:fs';
import { OdooClient } from './odooClient.js';
import { buildSalesGraphPayload } from './buildSalesGraph.js';
import { SALES_GRAPH_CONFIG } from './configs.js';
// The ONE thing imported from the production layer: the plan list, so the drift
// guard below checks the value the dashboard actually uses.
import { CONTRACT_PLAN_IDS } from './specialSources.js';

const envText = readFileSync(new URL('../.env', import.meta.url), 'utf8');
const env = {};
for (const line of envText.split('\n')) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}
const newClient = () => new OdooClient({
  url: env.ODOO_URL, db: env.ODOO_DB, username: env.ODOO_USERNAME, password: env.ODOO_PASSWORD,
});

const iso = (d) => d.toISOString().slice(0, 10);
const money = (v) => (v < 0 ? '-' : '') + '£' + Math.abs(v).toLocaleString('en-GB', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
});

const today = new Date();
const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
const monthEnd = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0));
const todayIso = iso(today);

// --- the SQL's own components, transcribed ---------------------------------
const inMonth = (field) => [
  [field, '>=', iso(monthStart)], [field, '<=', iso(monthEnd)],
];

async function byDay(client, model, domain, dateField, measure) {
  const groups = await client.readGroup(model, [...domain, ...inMonth(dateField)],
    [measure], [`${dateField}:day`], false);
  const out = new Map();
  for (const g of groups) {
    const rng = g.__range && g.__range[`${dateField}:day`];
    if (rng && rng.from) out.set(String(rng.from).slice(0, 10), g[measure] || 0);
  }
  return out;
}

/** `case when move_type = 'out_invoice' then amount_untaxed else 0 - amount_untaxed end` */
async function signedTotal(client, domain) {
  const groups = await client.readGroup('account.move', domain, ['amount_untaxed'], ['move_type'], false);
  let net = 0;
  for (const g of groups) {
    const mt = Array.isArray(g.move_type) ? g.move_type[0] : g.move_type;
    const amt = g.amount_untaxed || 0;
    net += mt === 'out_refund' ? -amt : amt;
  }
  return net;
}

const MOVE_BASE = [
  ['state', '=', 'posted'],
  ['move_type', 'in', ['out_invoice', 'out_refund']],
  ...inMonth('invoice_date'),
];
// The SQL's EXISTS(...): so.plan_id in (1,2) OR its parent contract is.
// account.move.line.sale_line_ids IS the sale_order_line_invoice_rel table.
const RELATIONAL = ['|',
  ['invoice_line_ids.sale_line_ids.order_id.plan_id', 'in', CONTRACT_PLAN_IDS],
  ['invoice_line_ids.sale_line_ids.order_id.subscription_id.plan_id', 'in', CONTRACT_PLAN_IDS]];
// rev 3: `and s1.plan_id is null and s1.subscription_id is null` on the orders leg.
const NOT_A_CONTRACT = [['plan_id', '=', false], ['subscription_id', '=', false]];

async function sqlComponents(client) {
  const [axisRows, confirmed, proforma, invoiced, svcContracts] = await Promise.all([
    client.searchRead('x_daily_sales_targets',
      [['x_studio_date', '>=', iso(monthStart)], ['x_studio_date', '<=', todayIso]],
      { fields: ['x_studio_date', 'x_studio_company_daily_target', 'x_studio_company_daily_breakeven'],
        order: 'x_studio_date asc', limit: 100 }),
    byDay(client, 'sale.order', [['state', '=', 'sale'], ...NOT_A_CONTRACT], 'date_order', 'amount_untaxed'),
    byDay(client, 'sale.order',
      [['state', 'in', ['draft', 'sent']], ['machinary_stage_id', '=', 2]], 'date_order', 'amount_untaxed'),
    byDay(client, 'bison_core.account_move_gp_report',
      [['move_id.state', '=', 'posted'], ['move_id.move_type', 'in', ['out_invoice', 'out_refund']]],
      'sales_target_date', 'aml_total_net'),
    signedTotal(client, [...MOVE_BASE, ...RELATIONAL]),
  ]);
  return { axisRows, confirmed, proforma, invoiced, svcContracts };
}

/** Cumulative window sums over the target rows, exactly as the SQL does. */
function sqlSeries({ axisRows, confirmed, proforma, invoiced, svcContracts }) {
  const axis = axisRows.map((r) => r.x_studio_date);
  const lumpDay = axis[0];   // SQL: min(x_studio_date) of the month
  const out = { Target: new Map(), Breakeven: new Map(), Orders: new Map(), Invoiced: new Map() };
  let t = 0, b = 0, o = 0, i = 0;
  for (const r of axisRows) {
    const d = r.x_studio_date;
    t += r.x_studio_company_daily_target || 0;
    b += r.x_studio_company_daily_breakeven || 0;
    o += (confirmed.get(d) || 0) + (proforma.get(d) || 0) + (d === lumpDay ? svcContracts : 0);
    i += invoiced.get(d) || 0;
    out.Target.set(d, t); out.Breakeven.set(d, b); out.Orders.set(d, o); out.Invoiced.set(d, i);
  }
  return { axis, series: out, lumpDay };
}

/** Divergence 1, restated independently: activity on a day with no target row
 * (a weekend, a bank holiday, the Christmas shutdown) has nowhere to land in the
 * SQL, which drops it. The dashboard, whose days are those same target rows,
 * moves it to the latest target day before it — or to the first target day of
 * the month when there is none before it (the month-start data loss fixed in Aug
 * 2026). Applies to every series built from activity, Orders and Invoiced. */
function offAxisFolds(axis, maps) {
  const onAxis = new Set(axis);
  const folded = new Map();
  for (const d of new Set(maps.flatMap((m) => [...m.keys()]))) {
    if (onAxis.has(d)) continue;
    const amount = maps.reduce((a, m) => a + (m.get(d) || 0), 0);
    if (!amount) continue;
    const before = axis.filter((a) => a < d);
    folded.set(d, { amount, target: before.length ? before[before.length - 1] : axis[0] });
  }
  return folded;
}

// --- run -------------------------------------------------------------------
console.log('=== dashboard vs the corrected Dashboard Ninja SQL ===');
console.log(`today (UTC) ${todayIso}   month ${iso(monthStart)}..${iso(monthEnd)}\n`);

// Read the SQL side, then the dashboard, then the SQL side again. This is a
// live production system: an order confirmed between the two reads shifts
// TODAY's column and would otherwise look like a bug. Verified once already —
// a £583.30 order landed at 10:11:42 mid-run and produced exactly that.
const before = await sqlComponents(newClient());
const dash = await buildSalesGraphPayload(newClient(), SALES_GRAPH_CONFIG, today);
const after = await sqlComponents(newClient());

const { axis, series, lumpDay } = sqlSeries(after);
const dashSeries = {};
for (const s of dash.series) dashSeries[s.label] = new Map(dash.labels.map((l, i) => [l, s.data[i]]));

const folds = {
  Orders: offAxisFolds(axis, [after.confirmed, after.proforma]),
  Invoiced: offAxisFolds(axis, [after.invoiced]),
};
console.log(`service contracts (signed, whole month): ${money(after.svcContracts)} landing on ${lumpDay}`);
for (const [name, folded] of Object.entries(folds)) {
  console.log(`${name} on days with no target: ${folded.size
    ? [...folded].map(([d, f]) => `${d} ${money(f.amount)} -> ${f.target}`).join(', ')
    : 'none this month'}`);
}
console.log('');

// Expected cumulative offset on each day: off-axis money folded onto a day <= d,
// which the SQL drops entirely.
const offsetUpTo = (name, day) => [...(folds[name] || new Map()).values()]
  .filter((f) => f.target <= day).reduce((a, f) => a + f.amount, 0);

const moved = Math.abs((before.confirmed.get(todayIso) || 0) - (after.confirmed.get(todayIso) || 0)) > 0.005
  || Math.abs((before.proforma.get(todayIso) || 0) - (after.proforma.get(todayIso) || 0)) > 0.005;

let failures = 0;
for (const name of ['Target', 'Breakeven', 'Orders', 'Invoiced']) {
  console.log(`--- ${name} ---`);
  for (const d of axis) {
    const sql = series[name].get(d);
    const got = dashSeries[name].get(d);
    if (got === undefined || got === null) { console.log(`  ${d}  (not on the dashboard axis)`); continue; }
    const expectedOffset = offsetUpTo(name, d);
    const diff = got - sql - expectedOffset;
    const live = d === todayIso && moved;
    const ok = Math.abs(diff) < 0.01;
    const note = ok ? '' : (live ? '  LIVE MOVEMENT during the run — not a mismatch' : '  <-- MISMATCH');
    if (!ok && !live) failures++;
    console.log(`  ${d}  sql ${money(sql).padStart(14)}  dash ${money(got).padStart(14)}`
      + (expectedOffset ? `  (+${money(expectedOffset)} from days with no target)` : '')
      + (ok ? '  ok' : `  diff ${money(diff)}${note}`));
  }
}

console.log('\n--- contract plans (both the SQL and the dashboard hardcode this list) ---');
const c = newClient();
const plans = await c.searchRead('sale.subscription.plan', [], { fields: ['id', 'name'], limit: 100 });
const unknown = plans.filter((p) => !CONTRACT_PLAN_IDS.includes(p.id));
console.log(`  configured: [${CONTRACT_PLAN_IDS}]   exists in Odoo: `
  + plans.map((p) => `${p.id} ${p.name}`).join(', '));
if (unknown.length) {
  console.log(`  <-- PLAN DRIFT: ${unknown.map((p) => `${p.id} "${p.name}"`).join(', ')} `
    + 'is NOT counted anywhere. Add it to CONTRACT_PLAN_IDS (lib/specialSources.js\n'
    + '      and dashboards/special_sources.py) and to the SQL, or its invoicing is invisible.');
  failures++;
} else {
  console.log('  ok — no plan outside the configured list');
}

console.log('\n--- service-contract population (divergence 2, reported not enforced) ---');
const [relIds, originIds] = await Promise.all([
  c.searchRead('account.move', [...MOVE_BASE, ...RELATIONAL], { fields: ['id'], limit: 2000 }),
  (async () => {
    const names = (await c.searchRead('sale.order',
      ['|', ['plan_id', 'in', CONTRACT_PLAN_IDS], ['subscription_id.plan_id', 'in', CONTRACT_PLAN_IDS]],
      { fields: ['name'], limit: 10000 })).map((r) => r.name);
    return c.searchRead('account.move', [...MOVE_BASE, ['invoice_origin', 'in', names]],
      { fields: ['id'], limit: 2000 });
  })(),
]);
const rel = new Set(relIds.map((r) => r.id));
const org = new Set(originIds.map((r) => r.id));
const onlyOrigin = [...org].filter((i) => !rel.has(i));
const onlyRel = [...rel].filter((i) => !org.has(i));
console.log(`  SQL line-level join: ${rel.size} invoices`);
console.log(`  dashboard invoice_origin match: ${org.size} invoices`);
console.log(`  caught by the dashboard only (no rel row): ${onlyOrigin.length}`);
console.log(`  caught by the SQL only (blank/multi invoice_origin): ${onlyRel.length}`
  + (onlyRel.length ? '  <-- the dashboard is MISSING money; investigate' : ''));
if (onlyRel.length) failures++;

// --- the divisions must sum to the company Orders line ----------------------
// This cross-check is what exposed the per-division refund bug: the division
// board over-read by £834.00 on a single £417.00 credit note, and the only
// visible symptom was the three divisions no longer adding up to the line above
// them. Cheap to assert, so assert it every run.
console.log('\n--- division meters vs the company Orders line (month-to-date) ---');
const { divisionMeters } = await import('./divisionSources.js');
const dm = await divisionMeters(newClient(), { period: 'month', measure: 'orders' }, today);
const parts = dm.meters.filter((m) => !m.is_total).reduce((a, m) => a + m.actual, 0);
const dmTotal = dm.meters.find((m) => m.is_total).actual;
// The dashboard's own month-to-date Orders, i.e. the last non-null point.
const ordersSeries = dash.series.find((s) => s.key === 'orders').data.filter((v) => v !== null);
const companyMtd = ordersSeries[ordersSeries.length - 1];
console.log(`  divisions sum ${money(parts)}   TOTAL tube ${money(dmTotal)}   `
  + `Sales Graph Orders ${money(companyMtd)}`);
if (Math.abs(parts - dmTotal) > 0.01) {
  console.log(`  <-- the parts do not sum to the TOTAL tube (${money(parts - dmTotal)})`);
  failures++;
}
if (Math.abs(dmTotal - companyMtd) > 0.01) {
  const gap = dmTotal - companyMtd;
  console.log(`  <-- the division board disagrees with the company line by ${money(gap)}.`);
  console.log('      A gap of exactly 2x a credit note means refunds are being added '
    + 'somewhere instead of netted.');
  failures++;
} else {
  console.log('  ok — reconciles to the penny');
}

// --- rep activity: rebuilt from plain counts, not read_group ----------------
// The activity page has no Ninja SQL behind it, so the independent reading here
// is the scoring rule restated from scratch and applied to search_count — a
// different ORM path from the read_group the page uses. Only the list of people
// is imported (who is on the board is config, not logic). Checked on LAST week:
// it is closed, so nothing marked done during the run can land in it, and a
// difference is a real one, never churn.
console.log('\n--- rep activity, last week, vs per-type search_count ---');
{
  const { REPS, repActivity } = await import('./activitySources.js');
  const c = newClient();
  const day = (d) => d.toISOString().slice(0, 10);
  const dow = (today.getUTCDay() + 6) % 7;
  const thisMonday = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - dow));
  const lastMonday = new Date(thisMonday.getTime() - 7 * 86400000);
  const window = [['date', '>=', `${day(lastMonday)} 00:00:00`], ['date', '<', `${day(thisMonday)} 00:00:00`]];
  // Restated: calls (17 out, 2 in) 1 point whatever the tick; visits (3
  // Appointment, 32 Site Demo) 5 with Contacted Call ticked, else 1; showroom
  // (18) 5; emails (1) an activity but 0 points.
  const RULES = [
    { types: [17, 2], contacted: null, points: 1 },
    { types: [3, 32], contacted: true, points: 5 },
    { types: [3, 32], contacted: false, points: 1 },
    { types: [18], contacted: null, points: 5 },
    { types: [1], contacted: null, points: 0 },
  ];
  const board = (await repActivity(newClient(), today)).find((p) => p.key === 'last_week');
  console.log(`  window ${day(lastMonday)} .. ${day(new Date(thisMonday.getTime() - 86400000))}`
    + `  (page says ${board.from} .. ${board.to})`);
  if (board.from !== day(lastMonday)) { console.log('  <-- the page has a different last week'); failures++; }
  for (const rep of REPS) {
    let points = 0, activities = 0;
    for (const rule of RULES) {
      const dom = [['author_id', '=', rep.partnerId], ['mail_activity_type_id', 'in', rule.types], ...window];
      if (rule.contacted !== null) dom.push(['contacted_call', '=', rule.contacted]);
      const n = await c.searchCount('mail.message', dom);
      points += rule.points * n;
      activities += n;
    }
    const shown = board.reps.find((r) => r.key === rep.key);
    const ok = points === shown.points && activities === shown.activities;
    if (!ok) failures++;
    console.log(`  ${rep.name.padEnd(18)} counted ${String(points).padStart(5)} pts ${String(activities).padStart(4)} acts`
      + `   page ${String(shown.points).padStart(5)} pts ${String(shown.activities).padStart(4)} acts`
      + (ok ? '' : '   <-- MISMATCH'));
  }

  // Year-to-date orders per rep, recounted by month rather than in one group,
  // with the Orders rules restated: confirmed (state sale) with no plan and no
  // subscription, plus proformas (draft/sent at Machinery Stage 2). Orders are
  // edited all day, so anything written since this check started is churn.
  const started = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const ytd = (await repActivity(newClient(), today)).find((p) => p.key === 'ytd');
  const yStart = `${today.getUTCFullYear()}-01-01 00:00:00`;
  const tomorrow = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1));
  const yEnd = `${day(tomorrow)} 00:00:00`;
  const legs = [
    [['state', '=', 'sale'], ['plan_id', '=', false], ['subscription_id', '=', false]],
    [['state', 'in', ['draft', 'sent']], ['machinary_stage_id', '=', 2]],
  ];
  for (const rep of REPS) {
    let recount = 0;
    for (const leg of legs) {
      const months = await c.readGroup('sale.order',
        [['user_id', '=', rep.userId], ['date_order', '>=', yStart], ['date_order', '<', yEnd], ...leg],
        ['amount_untaxed'], ['date_order:month'], false);
      recount += months.reduce((a, g) => a + (g.amount_untaxed || 0), 0);
    }
    const shown = ytd.reps.find((r) => r.key === rep.key).orders;
    const gap = Math.abs(recount - shown);
    let note = '';
    if (gap >= 0.01) {
      const moved = await c.readGroup('sale.order',
        [['user_id', '=', rep.userId], ['write_date', '>=', started]], ['amount_untaxed'], [], false);
      const churn = moved.length ? Math.abs(moved[0].amount_untaxed || 0) : 0;
      if (gap <= churn + 0.01) note = `   CHURN (£${churn.toFixed(2)} of orders edited during the run)`;
      else { note = '   <-- MISMATCH'; failures++; }
    }
    console.log(`  ${rep.name.padEnd(18)} YTD orders recount £${recount.toFixed(2).padStart(12)}   page £${shown.toFixed(2).padStart(12)}${note}`);
  }

  // Drift guard: a new activity type that sounds like a call or a visit would
  // silently score nothing, the same shape as the subscription-plan bug above.
  const KNOWN = [17, 2, 3, 32, 18, 1, 34];   // 34 = Online Meeting, left out on purpose
  const types = await c.searchRead('mail.activity.type',
    ['|', ['active', '=', true], ['active', '=', false]], { fields: ['name'] });
  const suspects = types.filter((t) => !KNOWN.includes(t.id)
    && /call|phone|visit|appoint|demo|meeting|showroom/i.test(t.name));
  if (suspects.length) {
    console.log(`  <-- activity type(s) that look like calls or visits but score nothing: `
      + suspects.map((t) => `${t.id} ${t.name}`).join(', '));
    failures++;
  } else {
    console.log('  no unscored call/visit-like activity types');
  }
}

console.log(`\n=== ${failures === 0 ? 'MATCHES THE SQL' : `${failures} MISMATCH(ES) — DO NOT SHIP`} ===`);
if (moved) console.log("(today's column moved during the run; the book was open)");
process.exit(failures === 0 ? 0 : 1);
