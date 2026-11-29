// Static regression guard for the "empty fetch" render crash class.
//
// `useFetch` starts with `data: null`. A component that renders `data.foo`
// before the request settles throws `Cannot read properties of null`, which
// blanks the page. These checks keep the two halves of that contract in place:
// the hook reports loading until the first response, and every consumer that
// dereferences a nested field handles the null case explicitly.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = (path) => readFileSync(join(here, '..', 'src', path), 'utf8');

test('useFetch keeps loading true until the first response settles', () => {
  const store = source('store.jsx');
  assert.match(store, /settled: false/);
  assert.match(store, /settled: true/);
  assert.match(store, /loading: state\.loading \|\| \(!skip && !state\.settled && !state\.error\)/);
});

test('the service queue renders an honest state when no camp is selected', () => {
  const workflows = source('components/StaffWorkflows.jsx');
  assert.match(workflows, /: !queue\.data \?/);
  // Every remaining dereference must sit behind that guard.
  const derefs = workflows.match(/queue\.data\.patients/g) || [];
  assert.equal(derefs.length, 2, 'queue.data.patients must only be read after the null guard');
});

test('the control room camp picker tolerates an empty camp list', () => {
  const controlRoom = source('pages/ControlRoom.jsx');
  assert.match(controlRoom, /const campOptions = camps\.data\?\.camps \|\| \[\];/);
  assert.doesNotMatch(controlRoom, /camps\.data\.camps/);
});

test('the readiness console handles a missing report', () => {
  const readiness = source('pages/Readiness.jsx');
  assert.match(readiness, /if \(data\.error \|\| !data\.data\)/);
});

test('a page render error is contained instead of blanking the app', () => {
  const app = source('App.jsx');
  assert.match(app, /import ErrorBoundary from '\.\/components\/ErrorBoundary\.jsx';/);
  assert.match(app, /<ErrorBoundary resetKey=\{page\}>/);
});

test('management screens use the scoped camp list, never the public one', () => {
  for (const path of ['pages/Manage.jsx', 'pages/ControlRoom.jsx']) {
    assert.match(source(path), /api\.manageableCamps\(\)/, `${path} must request scoped camps`);
  }
  assert.match(source('lib/api.js'), /manageableCamps: \(\) => call\('\/api\/camps\/manageable'\)/);
});

test('camp dates are formatted for people, not printed as raw ISO values', () => {
  const queue = source('components/LiveQueueTV.jsx');
  assert.doesNotMatch(queue, /c\.title\} · \{c\.campDate/);
  assert.match(queue, /fmtDate\(c\.campDate\)/);
  const controlRoom = source('pages/ControlRoom.jsx');
  assert.match(controlRoom, /fmtDate\(d\.camp\.campDate\)/);
});

test('live queue defaults are based on the calendar date, not an ISO timestamp', () => {
  const queue = source('components/LiveQueueTV.jsx');
  assert.match(queue, /String\(c\.campDate\)\.slice\(0, 10\)/);
  assert.doesNotMatch(queue, /new Date\(`\$\{c\.campDate\}T\$\{c\./);
});
