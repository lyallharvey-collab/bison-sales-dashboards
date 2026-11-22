/**
 * Completed sales activities per rep, scored in points — the data behind the
 * /activities/ page's split bars.
 *
 * Brings back the per-rep activity tracker Simon kept in Excel until Odoo went
 * live (Dec 2023). The scoring is Lyall's rule, and it is the same one used to
 * backfill that spreadsheet from Odoo (../activity-tracker/), so the page and
 * the sheet agree on what a point is:
 *
 *   call, in or out, contacted or not   1
 *   visit (Appointment / Site Demo):    1 if not contacted, 5 if contacted
 *   showroom visit                      5
 *   email                               0 — counted as an activity, no points
 *
 * "Contacted" is the Contacted Call tick on the activity (mail.message
 * `contacted_call`). Reps took it up at different times — Simon from about
 * April 2024, Braden and Angus from January 2025, Roddy almost never — and a
 * visit logged without the tick scores 1. That was decided, not overlooked:
 * do not re-score those as 5.
 *
 * Where the numbers come from: marking an activity done in Odoo deletes the
 * mail.activity and leaves a chatter message carrying `mail_activity_type_id`
 * and `contacted_call`, authored by whoever marked it done. So this counts
 * mail.message, grouped by author, type and the tick — one small read_group
 * per period, never a row fetch.
 *
 * Mirrored in dashboards/activity_sources.py; `npm run livetest` diffs the two.
 */

import { addDays, isoDate, isoWeekBounds, monthBounds, toUTCDate } from './dates.js';
import { NOT_A_CONTRACT_ORDER, PROFORMA_STAGE_ID } from './specialSources.js';

/**
 * Who is on the board, by the res.partner id Odoo puts on their messages (the
 * `author_id` of a done-activity message is the user's partner, not the user),
 * and by user id for the orders they're the Salesperson on. Verified against
 * live Odoo on 18 and 22 Nov 2026. The first four are the A/B/R/S
 * columns of the old spreadsheet; Billy and Laurie were added for this page.
 * Jonathan Robins (the old J column) is deliberately left off for now.
 */
export const REPS = [
  { key: 'angus', name: 'Angus Bushnell', partnerId: 132062, userId: 27 },
  { key: 'braden', name: 'Braden Carvell', partnerId: 132063, userId: 28 },
  { key: 'roddy', name: 'Roddy Bushnell', partnerId: 132068, userId: 33 },
  { key: 'simon', name: 'Simon Harvey', partnerId: 132070, userId: 35 },
  { key: 'billy', name: 'Billy Hodgkinson', partnerId: 134942, userId: 55 },
  { key: 'laurie', name: 'Laurie Jackson', partnerId: 132751, userId: 50 },
];

/** mail.activity.type ids. Emails are counted as activities but earn no points
 * (Lyall, Nov 2026); Online Meeting (34) and Action (4) are not counted at all. */
export const ACTIVITY_TYPES = {
  callOut: 17,      // Phone Call Out
  callIn: 2,        // Phone Call In
  appointment: 3,   // Appointment
  siteDemo: 32,     // Site Demo (Translas) — a site visit
  showroom: 18,     // Showroom Visit
  email: 1,         // Email — an activity, but 0 points
};

/**
 * The bar segments, in the order they are drawn. Colour follows the category:
 * calls are blues, visits are oranges (dark = the 5-point kind), showroom is
 * teal. Purple (Target) and the status green/red are reserved elsewhere in this
 * project and never used here. Dark fills carry white labels and light fills a
 * dark ink of the same hue, each at least 4.5:1.
 *
 * Emails score 0, so they take no width on a points bar; they show in each
 * rep's activity count and in the legend instead, in a neutral grey.
 */
export const CATEGORIES = [
  { key: 'calls_out', label: 'Calls out', points: 1, color: '#2f5d8a', ink: '#ffffff' },
  { key: 'calls_in', label: 'Calls in', points: 1, color: '#9cbbdc', ink: '#14304d' },
  { key: 'visits_contacted', label: 'Visits, contacted', points: 5, color: '#a6520b', ink: '#ffffff' },
  { key: 'visits_not_contacted', label: 'Visits, not contacted', points: 1, color: '#f2c38f', ink: '#5a2e05' },
  { key: 'showroom', label: 'Showroom', points: 5, color: '#1f7a70', ink: '#ffffff' },
  { key: 'emails', label: 'Emails', points: 0, color: '#6b7079', ink: '#ffffff' },
];

/**
 * £ per point is year-to-date only (Lyall, Nov 2026): a single machine order
 * swings a week or a month wildly — £271 a point for Laurie's year was £3,595
 * for her November — so shorter periods carry no orders at all.
 */
export const ORDERS_PERIODS = ['ytd'];

export const PERIODS = [
  { key: 'week', label: 'This week' },
  { key: 'last_week', label: 'Last week' },
  { key: 'month', label: 'This month' },
  { key: 'ytd', label: 'Year to date' },
];

/** Which category a done-activity message falls in, or null if not counted. */
export function categoryOf(typeId, contacted) {
  const T = ACTIVITY_TYPES;
  if (typeId === T.callOut) return 'calls_out';
  if (typeId === T.callIn) return 'calls_in';
  if (typeId === T.appointment || typeId === T.siteDemo) {
    return contacted ? 'visits_contacted' : 'visits_not_contacted';
  }
  if (typeId === T.showroom) return 'showroom';
  if (typeId === T.email) return 'emails';
  return null;
}

/**
 * Inclusive date bounds of each period, by UTC calendar date like everything
 * else in this project. "Last week" is the whole previous Monday–Sunday; the
 * others run to today.
 *
 * During British Summer Time a UK day starts at 23:00 UTC the day before, so an
 * activity marked done between 23:00 and midnight on a Sunday lands in the
 * following week here. Nobody is logging calls then; the spreadsheet backfill
 * used UK time and agrees in practice.
 */
export function periodBounds(key, today) {
  const [monday] = isoWeekBounds(today);
  if (key === 'week') return [monday, today];
  if (key === 'last_week') return [addDays(monday, -7), addDays(monday, -1)];
  if (key === 'month') return [monthBounds(today)[0], today];
  if (key === 'ytd') return [toUTCDate(today.getUTCFullYear(), 0, 1), today];
  throw new Error(`unknown activity period '${key}'`);
}

/** mail.message.date is a datetime in UTC, so bound it by datetime strings:
 * from midnight on the first day up to (not including) midnight after the last. */
export function periodDomain(from, to) {
  return [
    ['mail_activity_type_id', 'in', Object.values(ACTIVITY_TYPES)],
    ['author_id', 'in', REPS.map((r) => r.partnerId)],
    ['date', '>=', `${isoDate(from)} 00:00:00`],
    ['date', '<', `${isoDate(addDays(to, 1))} 00:00:00`],
  ];
}

const m2oId = (v) => (Array.isArray(v) ? v[0] : (v || null));

/**
 * Pure assembly from read_group rows — separated out so the scoring can be
 * unit-tested without Odoo (lib/activity.test.mjs).
 *
 * Rows always come back for every rep in REPS order, zeros included, so a rep
 * with a quiet week still appears on the board rather than silently vanishing.
 * Sorting by points is the renderer's job.
 *
 * `contacted` is how many of each category had the Contacted Call tick — the
 * hover split on the page. For calls it's the only place the tick shows (a call
 * scores 1 either way); for visits it repeats the category split.
 */
export function assembleActivity(groups) {
  const byPartner = new Map(REPS.map((r) => [r.partnerId, r]));
  const zeros = () => Object.fromEntries(CATEGORIES.map((c) => [c.key, 0]));
  const counts = new Map(REPS.map((r) => [r.key, zeros()]));
  const contacted = new Map(REPS.map((r) => [r.key, zeros()]));
  for (const g of groups) {
    const rep = byPartner.get(m2oId(g.author_id));
    const cat = categoryOf(m2oId(g.mail_activity_type_id), !!g.contacted_call);
    if (!rep || !cat) continue;
    counts.get(rep.key)[cat] += g.__count || 0;
    if (g.contacted_call) contacted.get(rep.key)[cat] += g.__count || 0;
  }
  const pointsOf = (c) => CATEGORIES.reduce((s, k) => s + c[k.key] * k.points, 0);
  const activitiesOf = (c) => CATEGORIES.reduce((s, k) => s + c[k.key], 0);

  const reps = REPS.map((r) => {
    const c = counts.get(r.key);
    return {
      key: r.key, name: r.name, counts: c, contacted: contacted.get(r.key),
      points: pointsOf(c), activities: activitiesOf(c),
    };
  });
  const totals = Object.fromEntries(CATEGORIES.map((k) => [k.key, reps.reduce((s, r) => s + r.counts[k.key], 0)]));
  return { reps, totals, points: pointsOf(totals), activities: activitiesOf(totals) };
}

/**
 * Order value per rep: the Sales Graph's Orders line split by the order's
 * Salesperson — confirmed orders (not contracts, which invoice separately) plus
 * proformas, dated in the period. The contract and proforma rules are imported,
 * not restated, so this can't drift from the company line. The subscription
 * invoicing leg is left out: contracts aren't won by a rep in the period.
 * Returns Map<userId, £>.
 */
export async function ordersByUser(client, from, to) {
  const window = [
    ['user_id', 'in', REPS.map((r) => r.userId)],
    ['date_order', '>=', `${isoDate(from)} 00:00:00`],
    ['date_order', '<', `${isoDate(addDays(to, 1))} 00:00:00`],
  ];
  const [confirmed, proforma] = await Promise.all([
    client.readGroup('sale.order', [...window, ['state', '=', 'sale'], ...NOT_A_CONTRACT_ORDER],
      ['amount_untaxed'], ['user_id'], false),
    client.readGroup('sale.order',
      [...window, ['state', 'in', ['draft', 'sent']], ['machinary_stage_id', '=', PROFORMA_STAGE_ID]],
      ['amount_untaxed'], ['user_id'], false),
  ]);
  const out = new Map();
  for (const g of [...confirmed, ...proforma]) {
    const id = m2oId(g.user_id);
    if (id) out.set(id, (out.get(id) || 0) + (g.amount_untaxed || 0));
  }
  return out;
}

/** Pure: put each rep's orders and £ per point on the period's rows. A rep
 * with no points gets null, never Infinity — "no points" and "£0 a point" are
 * different statements. */
export function withOrders(period, byUser) {
  const userOf = new Map(REPS.map((r) => [r.key, r.userId]));
  for (const r of period.reps) {
    r.orders = Math.round((byUser.get(userOf.get(r.key)) || 0) * 100) / 100;
    r.per_point = r.points ? Math.round((r.orders / r.points) * 100) / 100 : null;
  }
  return period;
}

export async function activityForPeriod(client, key, today) {
  const [from, to] = periodBounds(key, today);
  const [groups, byUser] = await Promise.all([
    client.readGroup(
      'mail.message', periodDomain(from, to), [],
      ['author_id', 'mail_activity_type_id', 'contacted_call'], false,
    ),
    ORDERS_PERIODS.includes(key) ? ordersByUser(client, from, to) : null,
  ]);
  const label = PERIODS.find((p) => p.key === key).label;
  const period = { key, label, from: isoDate(from), to: isoDate(to), ...assembleActivity(groups) };
  return byUser ? withOrders(period, byUser) : period;
}

/** Every period in one payload, so switching between them on the desktop costs
 * no request — the same principle as the chart views in static/views.js. Four
 * small read_groups, issued concurrently. */
export async function repActivity(client, today) {
  return Promise.all(PERIODS.map((p) => activityForPeriod(client, p.key, today)));
}
