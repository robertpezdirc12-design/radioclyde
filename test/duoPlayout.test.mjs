// Duo playout bridge tests: manifest -> script.md -> pre-generated clip
// resolution. No TTS, no real library scan needed for the voice part.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('duoManifestPath resolves a timezone-local date and manifest path', async () => {
  const { duoManifestPath } = await import('../src/auto/duoProducer.js');
  const m = duoManifestPath('jutranji-mikrofon', new Date('2026-12-05T12:00:00Z'));
  // config.weather.timezone in the test fixture is UTC; a UTC noon stays
  // 2026-12-05 either way -- the point is the shape, not a specific TZ.
  assert.match(m.dateStr, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(m.file.endsWith(`duo_jutranji-mikrofon_${m.dateStr}.manifest.json`));
  assert.ok(m.file.includes(`duo_jutranji-mikrofon_${m.dateStr}`));
});

test('readDuoManifest fails loudly on missing or empty manifest', async () => {
  const { readDuoManifest } = await import('../src/auto/duoProducer.js');
  assert.throws(() => readDuoManifest(path.join(os.tmpdir(), 'nope-manifest.json')), /Duo manifest missing/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-manifest-'));
  const file = path.join(dir, 'empty.json');
  fs.writeFileSync(file, JSON.stringify({ segments: [] }));
  assert.throws(() => readDuoManifest(file), /no clips/);
});

test('readDuoManifest sorts clips by absolute time', async () => {
  const { readDuoManifest } = await import('../src/auto/duoProducer.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-manifest-'));
  const file = path.join(dir, 'm.json');
  fs.writeFileSync(file, JSON.stringify({ segments: [
    { file: 'b.wav', atSec: 100, persona: 'anja', text: 'B', durSec: 10, type: 'weather' },
    { file: 'a.wav', atSec: 50, persona: 'marko', text: 'A', durSec: 10, type: 'id-news' },
  ] }));
  const { segments } = readDuoManifest(file);
  assert.deepEqual(segments.map((s) => s.file), ['a.wav', 'b.wav']);
});

test('voice layer resolves duo: slots by byte-copying the prepared clip', async () => {
  const { synthesizeNoModelSpeech } = await import('../src/auto/voice.js');
  // Point at a real prepared clip from the generated daypart.
  const base = path.join(process.cwd(), 'sample-data', 'pre-generated');
  const dir = path.join(base, 'duo_jutranji-mikrofon_2026-12-05');
  if (!fs.existsSync(dir)) return; // generated sample not present in a fresh checkout
  const clip = fs.readdirSync(dir).find((f) => f.startsWith('h06_000_') && f.endsWith('.wav'));
  if (!clip) return;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'duo-copy-')), 'speech.wav');
  const ok = await synthesizeNoModelSpeech({
    persona: 'marko',
    slot: `duo:duo_jutranji-mikrofon_2026-12-05/${clip}`,
    text: 'ne bi smelo biti uporabljeno',
    outPath: out,
  });
  assert.equal(ok, true);
  assert.equal(fs.statSync(out).size, fs.statSync(path.join(dir, clip)).size);
  assert.equal(fs.readFileSync(out).equals(fs.readFileSync(path.join(dir, clip))), true);
});

test('voice layer rejects duo: paths escaping the pre-generated namespace', async () => {
  const { synthesizeNoModelSpeech } = await import('../src/auto/voice.js');
  await assert.rejects(
    synthesizeNoModelSpeech({ persona: 'marko', slot: 'duo:../../config.json', text: 'x', outPath: path.join(os.tmpdir(), 'x.wav') }),
    /escapes pre-generated/
  );
});
