// Studio roles (Faza 1) -- pure policy tests plus wiring pins. The policy
// module imports NO config, so these tests never rewrite the live config.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLE_RANK, normalizeRole, roleAtLeast, requiredStudioRole } from '../src/lib/studioRoles.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');

test('missing or unknown role degrades to owner -- legacy configs keep working', () => {
  assert.equal(normalizeRole(undefined), 'owner');
  assert.equal(normalizeRole(null), 'owner');
  assert.equal(normalizeRole(''), 'owner');
  assert.equal(normalizeRole('admin'), 'owner');
  assert.equal(normalizeRole('viewer'), 'viewer');
  assert.equal(normalizeRole('dj'), 'dj');
  assert.deepEqual(Object.keys(ROLE_RANK), ['viewer', 'dj', 'owner']);
});

test('the role ladder is monotonic', () => {
  assert.ok(roleAtLeast('owner', 'dj'));
  assert.ok(roleAtLeast('owner', 'viewer'));
  assert.ok(roleAtLeast('dj', 'viewer'));
  assert.ok(!roleAtLeast('viewer', 'dj'));
  assert.ok(!roleAtLeast('dj', 'owner'));
  // Legacy user with no role is an owner -- this is the compatibility rule.
  assert.ok(roleAtLeast(undefined, 'dj'));
});

test('all reads are viewer-level; writes map to dj or owner by surface', () => {
  for (const url of ['/studio/api/shows', '/studio/api/diagnostics', '/studio/api/mcp']) {
    assert.equal(requiredStudioRole('GET', url), 'viewer', url);
  }
  for (const url of ['/studio/api/shows', '/studio/api/schedule/dates/2026-12-04', '/studio/api/requests/r1/status', '/studio/api/on-air/skip']) {
    assert.equal(requiredStudioRole('POST', url), 'dj', url);
  }
  for (const url of ['/studio/api/mcp', '/studio/api/voice', '/studio/api/push/test', '/studio/api/archives/2026-12-01', '/studio/api/diagnostics']) {
    assert.equal(requiredStudioRole('POST', url), 'owner', url);
  }
  assert.equal(requiredStudioRole('DELETE', '/studio/api/archives/2026-12-01'), 'owner');
  assert.equal(requiredStudioRole('PATCH', '/studio/api/schedule/monday/10:00'), 'dj');
  // Query strings must not change the decision.
  assert.equal(requiredStudioRole('POST', '/studio/api/mcp?x=1'), 'owner');
});

test('one central hook gates every studio route, no per-route checks', () => {
  const auth = read('src/server/studioAuth.js');
  assert.match(auth, /request\.studioUser = \{ username: user\.username, role: normalizeRole\(user\.role\) \}/);
  assert.match(auth, /const needed = requiredStudioRole\(request\.method, request\.url\);/);
  assert.match(auth, /if \(!roleAtLeast\(user\.role, needed\)\) return forbidden\(reply, needed\);/);
  // The OWNER poll endpoints on the public surface use the stricter helper.
  const polls = read('src/server/pollsApi.js');
  assert.match(polls, /import \{ parseBasicAuth, studioOwnerValid \}/);
  assert.match(polls, /!studioOwnerValid\(creds\.username, creds\.password\)/);
});

test('studio chrome shows the active role using the safe fetch wrapper', () => {
  const auth = read('src/server/studioAuth.js');
  assert.match(auth, /fastify\.get\('\/api\/me',/);
  const app = read('public/studio/js/app.js');
  assert.match(app, /import \{ api \} from '\.\/api\.js';/);
  assert.match(app, /await api\('\/api\/me'\)/, 'never a relative fetch with URL credentials');
  assert.match(app, /OWNER_VIEWS = new Set\(\['voice', 'diagnostics'\]\)/);
  const css = read('public/studio/style.css');
  assert.match(css, /\.nav-list a\[hidden\] \{ display: none; \}/);
});

test('config example documents the new role field', () => {
  const example = JSON.parse(read('config.example.json'));
  assert.equal(example.studio.users[0].role, 'owner');
});
