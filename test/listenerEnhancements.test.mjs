// P0 UX enhancements guard: stream-format choice, honest HTTP note and
// embed builder. Static pins (like configRestoreGuard) so no test rewrites
// the live config.json -- these surfaces are pure client-side contracts.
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

test('stream format picker only offers published mounts and keeps auto default', () => {
  for (const id of ['stream-format-wrap', 'stream-format-button', 'stream-format-popover']) {
    assert.match(html, new RegExp(`id="${id}"`), `${id} present in the shell`);
  }
  assert.match(app, /function streamFormatAvailable\(format\)/);
  assert.match(app, /function streamFormatUrl\(format\)/);
  assert.match(app, /if \(formatPreference === 'mp3'\) return '\/stream';/);
  // The old auto behaviour (Opus when supported, MP3 otherwise) must remain
  // byte-for-byte the fallback path.
  assert.match(app, /return opus \|\| '\/stream';/);
  // A format that the station stops publishing must be dropped, not left
  // pinned to a dead URL.
  assert.match(app, /if \(formatPreference !== 'auto' && !streamFormatAvailable\(formatPreference\)\)/);
  assert.match(app, /writeStreamFormatPreference\('mp3'\)/, 'failed mount persisted as downgrade');
});

test('HTTP note is honest and localhost-exempt', () => {
  assert.match(html, /id="transport-note"/);
  assert.match(app, /function showTransportNote\(\)/);
  assert.match(app, /location\.protocol !== 'http:' \|\| !remote/);
  assert.match(app, /'localhost', '127\.0\.0\.1', '::1'/);
  assert.match(css, /\.transport-note \{/);
});

test('embed builder uses location.origin and the embed page validates theme', () => {
  for (const id of ['embed-card', 'embed-theme', 'embed-width', 'embed-height', 'embed-code', 'embed-copy']) {
    assert.match(html, new RegExp(`id="${id}"`), `${id} present`);
  }
  assert.match(app, /function renderEmbedCode\(\)/);
  assert.match(app, /\$\{location\.origin\}\/embed\.html\?theme=/);
  assert.match(app, /Math\.min\(800, Math\.max\(240/, 'width clamped');
  assert.match(app, /Math\.min\(200, Math\.max\(80/, 'height clamped');
  // Defence in depth: the embed page re-validates the query parameter.
  assert.match(embed, /var allowed = \['klasika', 'jutro', 'vinil', 'terminal'\]/);
  assert.match(embed, /allowed\.indexOf\(wanted\) === -1 \? 'klasika' : wanted/);
  assert.match(embed, /\/stream/, 'embed still uses the same live stream');
});

test('both play icons cannot render at once and the PWA shell is bumped', () => {
  assert.match(css, /\.play-btn svg\[hidden\], \.mini-play svg\[hidden\] \{ display: none; \}/);
  assert.match(sw, /const VERSION = 'rc-pwa-v6';/);
});
