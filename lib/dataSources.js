import { isoDate, businessDaysInRange } from './dates.js';

/** Sum `measure` per calendar day of `dateField`, for dateField in
 * [dayFrom, dayTo] inclusive, aggregated server-side via read_group.
 * Returns Map<isoDateString, number>. */
export async function readGroupDaily(client, model, domain, dateField, measure, dayFrom, dayTo) {
  const fullDomain = [
    ...domain,
    [dateField, '>=', isoDate(dayFrom)],
    [dateField, '<=', isoDate(dayTo)],
  ];
  const groups = await client.readGroup(model, fullDomain, [measure], [`${dateField}:day`], false);
  const out = new Map();
  for (const g of groups) {
    const rng = g.__range && g.__range[`${dateField}:day`];
    if (!rng || !rng.from) continue;
    out.set(String(rng.from).slice(0, 10), g[measure] || 0);
  }
  return out;
}

/** Same as readGroupDaily but at month granularity — Map<isoDateString (first
 * of month), number>. */
export async function readGroupMonthly(client, model, domain, dateField, measure, monthFrom, monthTo) {
  const fullDomain = [
    ...domain,
    [dateField, '>=', isoDate(monthFrom)],
    [dateField, '<=', isoDate(monthTo)],
  ];
  const groups = await client.readGroup(model, fullDomain, [measure], [`${dateField}:month`], false);
  const out = new Map();
  for (const g of groups) {
    const rng = g.__range && g.__range[`${dateField}:month`];
    if (!rng || !rng.from) continue;
    out.set(String(rng.from).slice(0, 10), g[measure] || 0);
  }
  return out;
}

/** A single server-side sum, no groupby — for one-off scalars. */
export async function readGroupTotal(client, model, domain, measure) {
  const groups = await client.readGroup(model, domain, [measure], [], false);
  if (!groups.length) return 0;
  return groups[0][measure] || 0;
}

/** SEVERAL server-side sums in ONE call, no groupby. Returns
 * Record<measure, number>.
 *
 * Deliberately not a loop over readGroupTotal: CPU is charged per response
 * parsed, and N measures off one model with one domain is one response. See
 * the 10ms-ceiling note in README. */
export async function readGroupTotals(client, model, domain, measures) {
  const groups = await client.readGroup(model, domain, measures, [], false);
  const out = {};
  for (const m of measures) out[m] = (groups.length && groups[0][m]) || 0;
  return out;
}

/** Like readGroupByTeam, but NETS credit notes instead of adding them: groups by
 * team_id AND move_type and subtracts `out_refund`.
 *
 * Needed because credit notes carry a POSITIVE amount_untaxed in Odoo. The
 * company Orders line has netted them since Aug 2026; the per-division split
 * did not, and summed them, so the division board over-read by twice every
 * refund — £834.00 on a single £417.00 credit note, which is how it was caught
 * (the divisions stopped summing to the company line). Same bug, second
 * location: any per-team money coming off account.move must use this. */
export async function readGroupNetByTeam(client, model, domain, dateField, measure, dayFrom, dayTo) {
  const fullDomain = [
    ...domain,
    [dateField, '>=', isoDate(dayFrom)],
    [dateField, '<=', isoDate(dayTo)],
  ];
  const groups = await client.readGroup(model, fullDomain, [measure], ['team_id', 'move_type'], false);
  const out = new Map();
  for (const g of groups) {
    const id = Array.isArray(g.team_id) ? g.team_id[0] : 0;
    const type = Array.isArray(g.move_type) ? g.move_type[0] : g.move_type;
    const amount = g[measure] || 0;
    out.set(id, (out.get(id) || 0) + (type === 'out_refund' ? -amount : amount));
  }
  return out;
}

/** Sum `measure` per sales team (`team_id`), for dateField in
 * [dayFrom, dayTo] inclusive. Returns Map<teamId, number>.
 *
 * Records with no team land under key 0 rather than being dropped — a
 * division scoreboard whose parts don't add up to the whole is worse than
 * one that shows an unattributed remainder. */
export async function readGroupByTeam(client, model, domain, dateField, measure, dayFrom, dayTo) {
  const fullDomain = [
    ...domain,
    [dateField, '>=', isoDate(dayFrom)],
    [dateField, '<=', isoDate(dayTo)],
  ];
  const groups = await client.readGroup(model, fullDomain, [measure], ['team_id'], false);
  const out = new Map();
  for (const g of groups) {
    // read_group returns a many2one as [id, display_name], or false when unset.
    const id = Array.isArray(g.team_id) ? g.team_id[0] : 0;
    out.set(id, (out.get(id) || 0) + (g[measure] || 0));
  }
  return out;
}

export function addMaps(a, b) {
  const out = new Map(a);
  for (const [k, v] of b) out.set(k, (out.get(k) || 0) + v);
  return out;
}

/**
 * The chart's days: the dates in Guy's Daily Sales Targets table
 * (x_daily_sales_targets) for the month, exactly as Odoo has them — "always
 * trust Odoo". That table already leaves out weekends, bank holidays and the
 * Christmas shutdown (December 2026 stops on Thu 24 Dec), and the original
 * Dashboard Ninja graph plotted precisely these rows.
 *
 * An earlier version drew its own Monday–Friday calendar instead, so 25–31 Dec
 * (and every bank holiday) appeared as days with no target and the pace lines
 * went flat across them. Only a month with no target rows at all falls back to
 * Monday–Friday, so the chart still draws before targets are loaded.
 */
export function axisDays(targetIsoDates, monthStart, monthEnd) {
  if (!targetIsoDates || !targetIsoDates.length) return businessDaysInRange(monthStart, monthEnd);
  return [...new Set(targetIsoDates.map((d) => String(d).slice(0, 10)))]
    .sort()
    .map((d) => new Date(d + 'T00:00:00Z'));
}

export async function fetchTargetDays(client, monthStart, monthEnd) {
  const rows = await client.searchRead('x_daily_sales_targets',
    [['x_studio_date', '>=', isoDate(monthStart)], ['x_studio_date', '<=', isoDate(monthEnd)]],
    { fields: ['x_studio_date'], limit: 100, order: 'x_studio_date asc' });
  return rows.map((r) => r.x_studio_date).filter(Boolean);
}

/**
 * Activity on a day that isn't on the chart (a weekend, a bank holiday, the
 * shutdown) folds BACKWARD onto the previous chart day, so it shows up at once
 * rather than waiting for the next working day — and FORWARD onto the first
 * chart day when there is no earlier one in the month, so money dated the 1st
 * of a month that opens on a weekend or holiday never escapes into the previous
 * month (a real data-loss bug, Aug 2026). Nothing is ever dropped. Mirrors
 * build.py's _fold_onto_axis exactly.
 */
export function foldOntoAxis(dailyMap, axisIso) {
  const out = new Map();
  for (const [isoDay, val] of dailyMap) {
    let key = axisIso[0];
    for (const a of axisIso) {
      if (a <= isoDay) key = a;
      else break;
    }
    out.set(key, (out.get(key) || 0) + val);
  }
  return out;
}

/** Cumulative sum over an ordered list of Date "buckets" (business days or
 * months), filling any bucket absent from `dailyMap` with 0 — matches
 * pandas' reindex(fill_value=0.0).cumsum(). */
export function cumulativeOverBuckets(dailyMap, buckets) {
  let running = 0;
  const out = new Map();
  for (const b of buckets) {
    const key = isoDate(b);
    running += dailyMap.get(key) || 0;
    out.set(key, running);
  }
  return out;
}
