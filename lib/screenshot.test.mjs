/**
 * Tests static/screenshot.js's file naming. Like views.js it's a classic browser
 * script, so it's evaluated with a fake global rather than imported; with no
 * `document` it skips wiring up the button and just exposes its functions.
 */
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../static/screenshot.js', import.meta.url), 'utf8');
const fakeGlobal = {};
// eslint-disable-next-line no-new-func
new Function('self', src)(fakeGlobal);
const S = fakeGlobal.DashboardScreenshot;
assert.ok(S, 'screenshot.js should attach DashboardScreenshot to the global');

const fakeDoc = (title, pressed) => ({
  title,
  querySelector: () => (pressed ? { textContent: ` ${pressed} ` } : null),
});
const when = new Date(2026, 10, 22, 9, 5);   // local time, 22 Nov 2026 09:05

// The pressed view/period button names what is on screen.
assert.strictEqual(S.fileName(fakeDoc('Rep Activity', 'Last week'), when),
  'Rep Activity - Last week - 2026-11-22 0905.png');
// No view bar (kiosk-style page, or the meters): title and time only.
assert.strictEqual(S.fileName(fakeDoc('Divisions — Today', null), when),
  'Divisions — Today - 2026-11-22 0905.png');
// Characters Windows won't accept in a file name are dropped.
assert.strictEqual(S.fileName(fakeDoc('Sales: "Graph" / Month', null), when),
  'Sales Graph Month - 2026-11-22 0905.png');
assert.strictEqual(S.fileName(fakeDoc('', null), when), 'Dashboard - 2026-11-22 0905.png');
console.log('screenshot fileName: ok');
