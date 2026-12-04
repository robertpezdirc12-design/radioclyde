// P1 UX guard: local-only track ratings and strict embed colour validation.
// Static pins, so no test rewrites the live config.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const html = read('public/index.html');
const app = read('public/app.js');
const embed = read('public/embed.html');
const css = read('public/style.css');
const sw = read('public/sw.js');

test('ratings are local-only and toggling the same star removes the rating', () => {
  for (const id of ['track-rating', 'rating-stars', 'rating-list', 'rating-empty']) {
    assert.match(html, new RegExp(`id="${id}"`), `${id} present`);
  }
  assert.match(app, /const RATING_KEY = 'radioclyde-ratings';/);
  assert.match(app, /function readRatings\(\)/);
  assert.match(app, /if \(current === stars\) rows\.splice\(idx, 1\); \/\/ toggle off/);
  assert.match(app, /rows\.slice\(0, 300\)/, 'bounded storage');
  assert.match(app, /renderCurrentRating\(\);/, 'widget repaints after a vote');
  // No server call may be introduced by a rating.
  const ratingBlock = app.slice(app.indexOf('// ---------- ratings'), app.indexOf('const STAR_PATH'));
  assert.doesNotMatch(ratingBlock, /\bapi\(|fetch\(/, 'ratings never contact the server');
  assert.match(html, /samo lokalno v tvojem brskalniku/, 'the UI says so honestly');
});

test('ratings are shown on the current track and in history', () => {
  assert.match(app, /renderCurrentRating\(\);\n  renderChips\(\);/);
  assert.match(app, /li\.dataset\.trackKey = trackKey\(entry\.artist, entry\.title\);/);
  assert.match(app, /function syncHistoryRating\(row, artist, title\)/);
  assert.match(css, /\.row-rating-badge\[hidden\] \{ display: none; \}/);
  assert.match(css, /\.rating-star\.is-on \{ color: var\(--accent\); \}/);
});

test('embed colours are strictly validated on both sides', () => {
  for (const id of ['embed-bg', 'embed-accent']) {
    assert.match(html, new RegExp(`id="${id}" type="color"`), `${id} is a native colour input`);
  }
  assert.match(app, /if \(\/\^#\[0-9a-fA-F\]\{6\}\$\/\.test\(bg/);
  assert.match(app, /url \+= `&bg=\$\{encodeURIComponent\(bg\)\}`/);
  assert.match(app, /url \+= `&accent=\$\{encodeURIComponent\(accent\)\}`/);
  // The iframe re-validates -- a hand-edited URL cannot inject CSS.
  assert.match(embed, /var hex = \/\^#\[0-9a-fA-F\]\{6\}\$\/;/);
  assert.match(embed, /if \(bg && hex\.test\(bg\)\)/);
  assert.match(embed, /if \(accent && hex\.test\(accent\)\)/);
  assert.match(embed, /setProperty\('--accent2', accent\)/, 'button gradient follows the choice');
  assert.match(embed, /button\.play svg\[hidden\] \{ display: none; \}/, 'embed play/pause icons never overlap');
});

test('PWA shell bumped for the new ratings and colour controls', () => {
  assert.match(sw, /const VERSION = 'rc-pwa-v7';/);
});
