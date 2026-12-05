// Duo Show Generator tests -- template rendering, turn splitting (anchor vs
// cohost voices), determinism and manifest output. No real TTS: the voice
// layer and template pools are injected as stubs, so these run offline like
// the rest of the suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const showSchema = {
  id: 'test-duo',
  title: 'Test duo oddaja',
  duoFormat: {
    anchor: 'marko',
    cohost: 'anja',
    banterWindows: [
      { atMinutes: [15, 45], durationSec: [90, 180], prompt: 'banter' },
      { atMinutes: [5, 35], durationSec: [60, 120], prompt: 'music-link' },
    ],
    benchmarks: {
      topOfHour: { role: 'anchor', include: ['news', 'id', 'music'] },
      bottomOfHour: { role: 'anchor', include: ['news-brief', 'id'] },
      trafficWeather: { role: 'cohost', everyMinutes: 10, offset: 8 },
    },
  },
};

const templates = {
  banter: [
    {
      turns: [
        { p: 'anchor', t: 'Pozdrav od {anchor} ob {time}.' },
        { p: 'cohost', t: 'Odgovor od {cohost} o {topic}.' },
      ],
    },
  ],
  'music-link': [{ p: 'cohost', t: 'Sledi {artist} s skladbo {title}.' }],
  tease: [{ p: 'anchor', t: 'Ob {nextHour} uri sledi {nextShow}.' }],
  traffic: [{ p: 'cohost', t: 'Promet ob {time}: {traffic}' }],
  weather: [{ p: 'cohost', t: 'Vreme: {weather}' }],
  topOfHour: [{ p: 'anchor', t: 'Tu {station}, je {time}. Novice: {news}' }],
  bottomOfHour: [{ p: 'anchor', t: 'Pol ure za nami: {news}' }],
};

// Deterministic stub: writes a wav-like file and records every call.
function stubSynth() {
  const calls = [];
  const fn = async ({ persona, text, outPath }) => {
    calls.push({ persona, text, outPath });
    fs.writeFileSync(outPath, 'RIFF-stub');
    return true;
  };
  fn.calls = calls;
  return fn;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'duo-gen-'));
}

async function run(opts = {}) {
  const { generateDuoShowClips } = await import('../src/auto/duoShowGenerator.js');
  const synth = stubSynth();
  const out = tmpDir();
  const res = await generateDuoShowClips({
    show: showSchema,
    date: new Date('2026-12-05T00:00:00Z'),
    startHour: 6,
    endHour: 7,
    getNextTrack: async () => ({ artist: 'Neznani', title: 'Skladba' }),
    getNews: async () => 'Novice dneva.',
    getTraffic: async () => 'Promet gladko.',
    getWeather: async () => 'Sončno.',
    nextShow: 'Popoldanska pausa',
    synthesize: synth,
    templates,
    outputDir: out,
    ...opts,
  });
  return { res, synth, out };
}

test('generates clips for every speech slot; music slots skipped', async () => {
  const { res } = await run();
  assert.ok(res.generated.length > 0, 'has generated clips');
  for (const g of res.generated) {
    assert.ok(
      ['id-news', 'traffic', 'weather', 'banter', 'music-link', 'tease'].includes(g.type),
      `unexpected type ${g.type}`
    );
  }
  assert.equal(res.errors.length, 0, `no errors: ${JSON.stringify(res.errors)}`);
});

test('banter turns alternate anchor and cohost personas', async () => {
  const { res } = await run();
  const banterClips = res.generated.filter((g) => g.type === 'banter');
  assert.ok(banterClips.length >= 2, 'banter produced multiple turns');
  const banterSlots = [...new Set(banterClips.map((g) => g.atSec))];
  for (const at of banterSlots) {
    const turnsAtSlot = banterClips.filter((g) => g.atSec === at);
    assert.ok(turnsAtSlot.some((g) => g.persona === 'marko'), 'anchor turn present');
    assert.ok(turnsAtSlot.some((g) => g.persona === 'anja'), 'cohost turn present');
  }
});

test('substitution fills placeholders with real context values', async () => {
  const { synth } = await run();
  const top = synth.calls.find((c) => c.text.startsWith('Tu '));
  assert.ok(top, 'topOfHour clip exists');
  assert.ok(top.text.includes('Radio Markec'), 'station substituted');
  assert.ok(top.text.includes('Novice dneva.'), 'news substituted');
  assert.ok(!top.text.includes('{'), `no leftover placeholders: ${top.text}`);

  const ml = synth.calls.find((c) => c.text.startsWith('Sledi'));
  assert.ok(ml, 'music-link clip exists');
  assert.ok(ml.text.includes('Neznani'), 'artist substituted');
  assert.ok(ml.text.includes('Skladba'), 'title substituted');

  const tease = synth.calls.find((c) => c.text.includes('Popoldanska pausa'));
  assert.ok(tease, 'tease clip exists with nextShow substituted');
});

test('deterministic: same inputs produce identical plan and texts', async () => {
  const a = await run();
  const b = await run();
  assert.deepEqual(
    a.res.generated.map((g) => [g.atSec, g.persona, g.text]),
    b.res.generated.map((g) => [g.atSec, g.persona, g.text]),
    'same variant + same takes on rebuild'
  );
});

test('manifest.json written with schedule for the director', async () => {
  const { res, out } = await run();
  assert.ok(res.manifestPath, 'manifest path returned');
  assert.ok(fs.existsSync(res.manifestPath), 'manifest file exists');
  const manifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'));
  assert.equal(manifest.showId, 'test-duo');
  assert.equal(manifest.anchor, 'marko');
  assert.equal(manifest.cohost, 'anja');
  assert.ok(manifest.segments.length === res.generated.length, 'manifest covers all clips');
  for (const s of manifest.segments) {
    assert.ok(s.file, 'segment has file');
    assert.ok(typeof s.atSec === 'number', 'segment has atSec');
    assert.ok(s.text, 'segment has rendered text');
  }
  const dir = path.dirname(res.manifestPath);
  for (const s of manifest.segments) {
    assert.ok(fs.existsSync(path.join(dir, s.file)), `clip exists: ${s.file}`);
  }
  assert.ok(fs.readdirSync(out).some((f) => f.startsWith('duo_test-duo_')), 'show dir under outputDir');
});

test('missing template pool becomes an error entry, not a throw', async () => {
  const brokenShow = {
    ...showSchema,
    id: 'broken-duo',
    duoFormat: {
      ...showSchema.duoFormat,
      banterWindows: [{ atMinutes: [15], durationSec: [90, 180], prompt: 'nope' }],
    },
  };
  const { generateDuoShowClips } = await import('../src/auto/duoShowGenerator.js');
  const res = await generateDuoShowClips({
    show: brokenShow,
    date: new Date('2026-12-05T00:00:00Z'),
    startHour: 6,
    endHour: 7,
    synthesize: stubSynth(),
    templates,
    outputDir: tmpDir(),
  });
  const nope = res.errors.find((e) => e.reason?.includes('nope'));
  assert.ok(nope, 'missing pool recorded as error');
  assert.ok(res.generated.length > 0, 'rest of the dayplan still generated (skip-not-fail)');
});

test('voice-layer false return is a skip entry (clips-mode contract)', async () => {
  const { generateDuoShowClips } = await import('../src/auto/duoShowGenerator.js');
  const res = await generateDuoShowClips({
    show: showSchema,
    date: new Date('2026-12-05T00:00:00Z'),
    startHour: 6,
    endHour: 7,
    synthesize: async () => false, // e.g. voice mode 'clips' found no take
    templates,
    outputDir: tmpDir(),
  });
  assert.equal(res.generated.length, 0, 'nothing counted as generated');
  assert.ok(res.skipped.length > 0, 'skips recorded');
  assert.equal(res.errors.length, 0, 'skips are not errors');
});
