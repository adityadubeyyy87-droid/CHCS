// Static regression guard for account self-service.
//
// Patients can now correct the email/phone that every confirmation and reminder
// is delivered to, and change their own password. These checks keep the client
// wired to the real endpoints and keep the password guard on contact changes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = (path) => readFileSync(join(here, '..', 'src', path), 'utf8');

test('the API client exposes both self-service endpoints', () => {
  const api = source('lib/api.js');
  assert.match(api, /updateProfile: \(payload\) => call\('\/api\/users\/me', \{ method: 'PATCH'/);
  // Password change is async because the server revokes the old token and the
  // client must persist the replacement token from the response.
  assert.match(api, /changePassword: async \(payload\) =>/);
  assert.match(api, /call\('\/api\/auth\/change-password', \{ method: 'POST'/);
  assert.match(api, /if \(data\?\.token\) setToken\(data\.token\)/);
});

test('the store can replace the signed-in user after a profile update', () => {
  const store = source('store.jsx');
  assert.match(store, /const applyUser = useCallback\(/);
  assert.match(store, /applyUser,/);
});

test('settings renders the account editor, not a read-only contact block', () => {
  const settings = source('pages/Settings.jsx');
  assert.match(settings, /import AccountEditor from '\.\.\/components\/AccountEditor\.jsx';/);
  assert.match(settings, /<AccountEditor \/>/);
});

test('changing email or phone requires the current password', () => {
  const editor = source('components/AccountEditor.jsx');
  assert.match(editor, /if \(contactChanged && !form\.currentPassword\)/);
  assert.match(editor, /if \(payload\.email \|\| payload\.phone\) payload\.currentPassword/);
});

test('an expired session signs out instead of leaving a stale identity', () => {
  const api = source('lib/api.js');
  assert.match(api, /SESSION_EXPIRED_EVENT/);
  assert.match(api, /response\.status === 401/);
  const store = source('store.jsx');
  assert.match(store, /addEventListener\(SESSION_EXPIRED_EVENT, onExpired\)/);
});
