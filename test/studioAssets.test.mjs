// Every studio JS module must be served by studioStatic.js. This guard exists
// because webdj.js shipped in Faza 3a without an ASSETS entry: app.js imported
// it, the browser got a 404, and the whole studio view died on a blank
// "Nalagam …" -- a failure no route test could see.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const staticSrc = fs.readFileSync(path.join(REPO, 'src/server/studioStatic.js'), 'utf8');
const jsDir = path.join(REPO, 'public/studio/js');
const files = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).sort();

test('every studio JS file has an ASSETS route', () => {
  const missing = files.filter((file) => !staticSrc.includes(`js/${file}`));
  assert.deepEqual(missing, [], `studioStatic.js is missing: ${missing.join(', ')}`);
});

test('every ASSETS JS route points at a real file', () => {
  const routes = [...staticSrc.matchAll(/route: '\/js\/([^']+)'/g)].map((m) => m[1]);
  assert.ok(routes.length > 0, 'no JS routes found');
  for (const route of routes) {
    assert.ok(fs.existsSync(path.join(jsDir, route)), `ASSETS lists a missing file: ${route}`);
  }
});

test('app.js imports only files that are actually served', () => {
  const app = fs.readFileSync(path.join(jsDir, 'app.js'), 'utf8');
  const imports = [...app.matchAll(/from '\.\/([^']+\.js)'/g)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  for (const imp of imports) {
    assert.ok(staticSrc.includes(`js/${imp}`), `app.js imports ${imp} but studioStatic.js does not serve it`);
  }
});
