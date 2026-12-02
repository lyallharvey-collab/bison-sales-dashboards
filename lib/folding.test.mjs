/**
 * Folding and axis regression tests for the daily Sales Graph.
 *
 * The chart's days are the dates in Guy's Daily Sales Targets table
 * (x_daily_sales_targets) — "always trust Odoo". Activity on any other day (a
 * weekend, a bank holiday, the Christmas shutdown) folds onto the previous
 * chart day, or forward onto the first one at the start of a month.
 *
 * The month-start case is a real data-loss bug that shipped: weekend activity on
 * the 1st/2nd of a month rolled back into the PREVIOUS month, which isn't on the
 * chart's axis, so the money silently disappeared. August 2026 opens on a
 * Saturday and the service-contract invoices are dated the 1st.
 *
 * The axis bug that prompted the current rule: the chart drew its own
 * Monday–Friday calendar, so December 2026 ran on past the last target day (Thu
 * 24 Dec) to the 31st, and every bank holiday showed as a flat, target-less day.
 */
import assert from 'node:assert';
import { foldOntoAxis, axisDays, cumulativeOverBuckets } from './dataSources.js';
import { toUTCDate, isoDate } from './dates.js';

const iso = (dates) => dates.map(isoDate);
const AUG_1 = toUTCDate(2026, 7, 1);    // Saturday
const AUG_31 = toUTCDate(2026, 7, 31);  // Monday, summer bank holiday
const DEC_1 = toUTCDate(2026, 11, 1);
const DEC_31 = toUTCDate(2026, 11, 31);

// August 2026 as Odoo has it: weekdays, minus the bank holiday on Mon 31 Aug.
const AUG_TARGETS = [];
for (let d = 1; d <= 31; d++) {
  const dt = toUTCDate(2026, 7, d);
  if (dt.getUTCDay() % 6 !== 0 && d !== 31) AUG_TARGETS.push(isoDate(dt));
}
const AUG_AXIS = iso(axisDays(AUG_TARGETS, AUG_1, AUG_31));

// 1. The axis is the targets table, so the bank holiday isn't a day on it.
{
  assert.strictEqual(AUG_AXIS[0], '2026-08-03');
  assert.strictEqual(AUG_AXIS[AUG_AXIS.length - 1], '2026-08-28');
  assert.ok(!AUG_AXIS.includes('2026-08-31'), 'Mon 31 Aug (bank holiday) is not a chart day');
  console.log('axis follows the targets table, bank holiday left out: ok');
}

// 2. Mid-month weekend folds BACKWARD to the same week's Friday, so it shows up
//    immediately rather than waiting for Monday.
{
  const folded = foldOntoAxis(
    new Map([['2026-08-08', 100], ['2026-08-09', 50], ['2026-08-07', 10]]), AUG_AXIS);
  assert.strictEqual(folded.get('2026-08-07'), 160);
  assert.strictEqual(folded.size, 1);
  console.log('mid-month weekend folds backward: ok');
}

// 3. THE AUGUST BUG: a weekend at the start of the month must roll FORWARD,
//    because rolling back would leave the month and drop the value.
{
  const folded = foldOntoAxis(
    new Map([['2026-08-01', 5000], ['2026-08-02', 250], ['2026-08-03', 1000]]), AUG_AXIS);
  assert.strictEqual(folded.get('2026-08-03'), 6250, 'Sat+Sun+Mon all land on Monday the 3rd');
  assert.ok(!folded.has('2026-07-31'), 'nothing escapes into July');
  const cum = cumulativeOverBuckets(folded, axisDays(AUG_TARGETS, AUG_1, AUG_31));
  assert.strictEqual([...cum.values()].pop(), 6250, 'no loss between input and chart');
  console.log('month-start weekend rolls forward, nothing lost: ok');
}

// 4. The bank holiday weekend — Sat 29, Sun 30 and Mon 31 Aug — all lands on
//    Friday 28th, the last day with a target.
{
  const folded = foldOntoAxis(
    new Map([['2026-08-29', 10], ['2026-08-30', 20], ['2026-08-31', 300]]), AUG_AXIS);
  assert.deepStrictEqual([...folded.entries()], [['2026-08-28', 330]]);
  console.log('bank holiday folds onto the previous target day: ok');
}

// 5. December: the targets stop on Thu 24 Dec, so the chart does too, and an
//    order logged during the shutdown lands on the 24th instead of vanishing.
{
  const decTargets = [];
  for (let d = 1; d <= 24; d++) {
    const dt = toUTCDate(2026, 11, d);
    if (dt.getUTCDay() % 6 !== 0) decTargets.push(isoDate(dt));
  }
  const axis = iso(axisDays(decTargets, DEC_1, DEC_31));
  assert.strictEqual(axis.length, 18);
  assert.strictEqual(axis[axis.length - 1], '2026-12-24');
  const folded = foldOntoAxis(
    new Map([['2026-12-23', 100], ['2026-12-24', 50], ['2026-12-29', 30], ['2026-12-31', 20]]), axis);
  assert.deepStrictEqual([...folded.entries()], [['2026-12-23', 100], ['2026-12-24', 100]]);
  console.log('December ends on the 24th, shutdown activity kept: ok');
}

// 6. No target rows loaded for the month at all: fall back to Monday–Friday so
//    the chart still draws.
{
  const axis = iso(axisDays([], DEC_1, DEC_31));
  assert.strictEqual(axis.length, 23);
  assert.strictEqual(axis[axis.length - 1], '2026-12-31');
  console.log('no targets -> Monday to Friday: ok');
}

// 7. Totals are conserved for a whole month of daily values, every day of it
//    including weekends and the holiday — the property that actually matters.
{
  const daily = new Map();
  let expected = 0;
  for (let d = 1; d <= 31; d++) {
    daily.set(isoDate(toUTCDate(2026, 7, d)), d * 100);
    expected += d * 100;
  }
  const folded = foldOntoAxis(daily, AUG_AXIS);
  assert.strictEqual([...folded.values()].reduce((a, b) => a + b, 0), expected, 'folding conserves the total');
  const cum = cumulativeOverBuckets(folded, axisDays(AUG_TARGETS, AUG_1, AUG_31));
  assert.strictEqual([...cum.values()].pop(), expected, 'and so does the chart');
  console.log('totals conserved across the month: ok');
}

console.log('ALL FOLDING TESTS PASSED');
