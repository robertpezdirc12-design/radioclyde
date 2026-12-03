// Web-first source (task goal 2026-12-03): the station answers every track
// query from the web (ccMixter CC BY) and treats local disk as a rolling
// cache -- never an operator-fed library. The test runs the real module
// against a local HTTP server that mimics the ccMixter query API + file
// hosting (with the same hotlink Referer rule as production), and checks:
//   * query mapping (genre -> tags) and the honest filter semantics
//     (excludeKeywords + duration caps are HARD; artist is HARD-FAIL;
//     decade/folder/album filters are dropped, not faked);
//   * caching: every returned track exists on disk with its credits sidecar,
//     a second resolution downloads NOTHING, and the rolling cache prunes;
//   * the audit handle: purge removes a track and blocks its source id so
//     the automatic path can never bring it back;
//   * librarySource routes "web" queries here at all.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

import { setupTestConfig, writeWav, repoRoot } from './fixtures.mjs';

const config = setupTestConfig('web-source', {
  autoRadio: {
    enabled: true,
    stationName: 'Test Station',
    music: { source: 'web', localDirs: [] },
    rules: { artistCooldownHours: 3 },
    voice: { mode: 'none' },
  },
  webLibrary: {
    enabled: false,
    tags: 'rock',
    lic: 'by',
    candidateLimit: 10,
    minCacheTracks: 5,
    cacheMaxTracks: 5,
  },
});
const musicDir = path.join(config.dataDir, 'music');
fs.mkdirSync(musicDir, { recursive: true });
config.autoRadio.music.localDirs = [musicDir];
fs.writeFileSync(path.join(repoRoot(), 'config.json'), JSON.stringify(config, null, 2));

const {
  genreToTags,
  fetchWebCandidateTracks,
  fetchAllWebTracks,
  scanCache,
  purgeCachedTrack,
  isBlocked,
} = await import('../src/auto/webSource.js');
const { fetchCandidateTracksAny, listGenreTagsAny } = await import('../src/auto/librarySource.js');
const { creditsPathFor, webLibraryRoot } = await import('../src/auto/webLibrary.js');
// The module's own config object -- setupTestConfig's return is a written
// FILE, and the module reads its own copy. The existing apiBase seam patches
// the module object; the Audius block has to land there too.
const { config: srcConfig } = await import('../src/config/index.js');

// ---- fake ccMixter --------------------------------------------------------

function apiEntry(id, artist, title, tags, ps, licenseUrl = 'https://creativecommons.org/licenses/by/3.0/') {
  return {
    upload_id: id,
    upload_name: title,
    user_name: artist.toLowerCase().replace(/\s+/g, '_'),
    user_real_name: artist,
    artist_page_url: `https://ccmixter.org/people/${id}`,
    file_page_url: `https://ccmixter.org/files/${id}/${id}`,
    license_name: licenseUrl.includes('/by/') ? 'Attribution (3.0)' : 'Attribution-NonCommercial (3.0)',
    license_url: licenseUrl,
    upload_extra: { usertags: tags },
    files: [
      {
        file_name: `${id}.wav`,
        download_url: '',
        file_rawsize: 100,
        file_format_info: { ps },
      },
    ],
  };
}

const DATASET = [
  apiEntry('r1', 'The Testers', 'Hard Line', 'rock,guitar', '3:30'),
  apiEntry('r2', 'Solo Artist', 'Broken Glass', 'rock,vocals', '4:00'),
  apiEntry('r3', 'Band Three', 'Christmas Storm', 'rock', '3:00'),
  apiEntry('r4', 'Long Player', 'Epic Six', 'rock', '6:00'),
  apiEntry('r5', 'Four', 'Short And Loud', 'rock', '2:00'),
  apiEntry('r6', 'Six', 'Late Bloom', 'rock', '3:20'),
  apiEntry('p1', 'Pop One', 'Sugar Rush', 'pop', '2:30'),
  apiEntry('p2', 'Pop Two', 'Neon Sky', 'pop', '3:10'),
  apiEntry('n1', 'NC Artist', 'No Commercial', 'rock', '3:00', 'https://creativecommons.org/licenses/by-nc/3.0/'),
];

const downloads = new Map(); // id -> count
const AUDIUS = [
  { id: 'a1', tags: 'jazz', json: { id: 'a1', title: 'Blue Hour', duration: 200, permalink: '/tester/blue-hour', user: { name: 'Audius Tester', handle: 'tester' } } },
  { id: 'a2', tags: 'jazz', json: { id: 'a2', title: 'Night Bus', duration: 180, permalink: '/tester/night-bus', user: { name: 'Audius Tester', handle: 'tester' } } },
];
const audiusDownloads = new Map(); // id -> count
let server;
let apiBase;

before(async () => {
  const wav = writeWav(path.join(config.dataDir, 'fixture.wav'), 1);
  const wavBytes = fs.readFileSync(wav);
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/query') {
      // Same contract as the real API, including tags / limit / offset.
      const tags = String(url.searchParams.get('tags') ?? '');
      const limit = Number(url.searchParams.get('limit') ?? 10);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const byTag = DATASET.filter((e) => e.upload_extra.usertags.split(',').includes(tags));
      const body = byTag.slice(offset, offset + limit).map((e) => ({
        ...e,
        files: e.files.map((f) => ({
          ...f,
          download_url: `http://127.0.0.1:${server.address().port}/content/${e.upload_id}`,
        })),
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }
    const m = /^\/content\/([a-z0-9]+)$/.exec(url.pathname);
    if (m && DATASET.some((e) => e.upload_id === m[1])) {
      // Real ccMixter 403s downloads without a Referer -- enforce it here too.
      if (!req.headers.referer) {
        res.writeHead(403);
        res.end('hotlink protection');
        return;
      }
      downloads.set(m[1], (downloads.get(m[1]) ?? 0) + 1);
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(wavBytes);
      return;
    }
    // ---- Audius (second catalog): search + stream ----
    if (url.pathname === '/v1/tracks/search') {
      const q = String(url.searchParams.get('query') ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: AUDIUS.filter((t) => t.tags === q).map((t) => t.json) }));
      return;
    }
    const st = /^\/v1\/tracks\/([a-z0-9]+)\/stream$/.exec(url.pathname);
    if (st && AUDIUS.some((t) => t.id === st[1])) {
      // The real API serves streams only with the operator's bearer token.
      if (req.headers.authorization !== 'Bearer test-token') {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      audiusDownloads.set(st[1], (audiusDownloads.get(st[1]) ?? 0) + 1);
      // Like the real chain: 302 to a PRE-SIGNED URL on ANOTHER host (the
      // "localhost" vs "127.0.0.1" pair is the cross-origin hop) which, like
      // S3/R2, rejects any request that still carries an Authorization
      // header -- "only one auth mechanism allowed".
      res.writeHead(302, { location: `http://localhost:${server.address().port}/signed/${st[1]}` });
      res.end();
      return;
    }
    const sg = /^\/signed\/([a-z0-9]+)$/.exec(url.pathname);
    if (sg && AUDIUS.some((t) => t.id === sg[1])) {
      if (req.headers.authorization) {
        res.writeHead(400);
        res.end('only one auth mechanism allowed');
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(wavBytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiBase = `http://127.0.0.1:${server.address().port}/api/query`;
  // The router (librarySource) has no apiUrl seam -- point the MODULE's
  // config at the fake server so routed calls can never touch the network.
  const { config: srcConfig } = await import('../src/config/index.js');
  srcConfig.webLibrary.apiBase = apiBase;
});

after(() => server?.close());

function totalDownloads() {
  return [...downloads.values()].reduce((a, b) => a + b, 0);
}

// ---- mapping + resolution -------------------------------------------------

describe('query mapping and honest filters', () => {
  test('genre lines map to ccMixter tags', () => {
    assert.deepEqual(genreToTags('Pop/Rock'), ['pop', 'rock']);
    assert.deepEqual(genreToTags('Hip-Hop/Rap'), ['hip-hop', 'rap']);
    assert.deepEqual(genreToTags('Rock'), ['rock']);
    assert.deepEqual(genreToTags(undefined), []);
  });

  test('resolution returns real, cached, fully-attributed tracks', async () => {
    const tracks = await fetchWebCandidateTracks(
      { genre: 'Rock', excludeKeywords: ['christmas'], maxTrackDurationSeconds: 300 },
      { apiUrl: apiBase }
    );
    // r3 dropped (christmas keyword), r4 dropped (6:00 > 300 s), n1 dropped
    // (not CC BY) -- exactly r1, r2, r5, r6 remain.
    assert.deepEqual(tracks.map((t) => t.title).sort(), ['Broken Glass', 'Hard Line', 'Late Bloom', 'Short And Loud']);
    for (const t of tracks) {
      assert.ok(fs.existsSync(t.localPath), 'returned track exists on disk (playlists are written from it)');
      assert.match(t.ratingKey, /^[0-9a-f]{12}$/);
      assert.deepEqual(t.genre, ['rock']);
      const sidecar = JSON.parse(fs.readFileSync(creditsPathFor(t.localPath), 'utf8'));
      assert.equal(sidecar.licenseUrl, 'https://creativecommons.org/licenses/by/3.0/');
      assert.ok(sidecar.attribution.includes(sidecar.artist));
      assert.ok(sidecar.sourceUrl.startsWith('https://ccmixter.org/files/'));
      assert.equal(t.web.id, sidecar.id);
      assert.ok(t.web.attribution.includes(t.artist));
    }
    const hardLine = tracks.find((t) => t.title === 'Hard Line');
    assert.equal(hardLine.durationMs, 210000); // 3:30 from the API's ps field
    assert.equal(hardLine.artist, 'The Testers');
  });

  test('a named artist is a HARD failure -- the catalog cannot carry it', async () => {
    await assert.rejects(() => fetchWebCandidateTracks({ artist: 'Runrig' }, { apiUrl: apiBase }), /Runrig/);
  });

  test('decade/folder/album filters drop softly -- the show still fills', async () => {
    const before = totalDownloads();
    const tracks = await fetchWebCandidateTracks(
      { genre: 'Rock', decade: 1980, folder: '/volume1/soundtracks', albumKeyword: 'greatest', excludeKeywords: ['christmas'], maxTrackDurationSeconds: 300 },
      { apiUrl: apiBase }
    );
    assert.ok(tracks.length >= 4, 'the genre answer is unaffected by un-mappable filters');
    assert.equal(totalDownloads(), before, 'cached tracks are reused -- nothing re-downloaded');
  });
});

// ---- rolling cache + audit -----------------------------------------------

describe('rolling cache and the audit handle', () => {
  test('purge removes the file and blocks the SOURCE id for good', async () => {
    const tracks = scanCache();
    const victim = tracks.find((t) => t.title === 'Short And Loud');
    assert.ok(victim);
    const sourceId = victim.web.id;
    purgeCachedTrack(victim.ratingKey);
    assert.equal(fs.existsSync(victim.localPath), false);
    assert.equal(fs.existsSync(creditsPathFor(victim.localPath)), false);
    assert.equal(isBlocked(sourceId), true);

    // The automatic path must NOT bring it back, even though the catalog
    // still offers it.
    const again = await fetchWebCandidateTracks(
      { genre: 'Rock', excludeKeywords: ['christmas'], maxTrackDurationSeconds: 300 },
      { apiUrl: apiBase }
    );
    assert.equal(again.some((t) => t.title === 'Short And Loud'), false, 'blocked track stayed blocked');
  });

  test('cache tops up to its floor and prunes back to its ceiling', async () => {
    // Floor 5: after the purge there are 3 rock tracks cached, so
    // fetchAllWebTracks tops up (its top-up has no show-level keyword caps --
    // those live in the filler/show layer and apply later).
    const all = await fetchAllWebTracks({ apiUrl: apiBase });
    assert.equal(scanCache().length, 5, 'topped up to minCacheTracks and pruned to cacheMaxTracks');
    assert.equal(all.length, 5);
    // The rolling cache only ever prunes AUTO-cached entries; its size cap
    // holds no matter how much the catalog offers.
    assert.ok(scanCache().length <= 5);
  });
});

// ---- router ---------------------------------------------------------------

describe('librarySource "web" routing', () => {
  test('candidate queries route to the web source', async () => {
    const tracks = await fetchCandidateTracksAny({ genre: 'Pop' }, { apiUrl: apiBase });
    assert.deepEqual(tracks.map((t) => t.title).sort(), ['Neon Sky', 'Sugar Rush']);
    assert.deepEqual(tracks.map((t) => t.genre), [['pop'], ['pop']]);
  });

  test('the brief matcher gets the web genre vocabulary', async () => {
    const tags = await listGenreTagsAny();
    assert.ok(tags.includes('rock') && tags.includes('pop'));
  });
});

// ---- Audius (second catalog) ---------------------------------------------

describe('Audius provider (second catalog)', () => {
  const audiusBase = () => `http://127.0.0.1:${server.address().port}`;

  test('Audius tracks resolve with honest NON-CC provenance and a real stream', async () => {
    srcConfig.webLibrary.audius = { enabled: true, apiBase: audiusBase(), token: 'test-token', limit: 5 };
    srcConfig.webLibrary.cacheMaxTracks = 1000;
    const tracks = await fetchWebCandidateTracks({ genre: 'Jazz' }, { apiUrl: apiBase });
    assert.deepEqual(tracks.map((t) => t.title).sort(), ['Blue Hour', 'Night Bus']);
    for (const t of tracks) {
      assert.ok(fs.existsSync(t.localPath), 'Audius audio is cached locally like any other track');
      assert.match(t.web.id, /^audius:/);
      const sidecar = JSON.parse(fs.readFileSync(creditsPathFor(t.localPath), 'utf8'));
      // The one honesty rule that matters here: Audius content is NOT CC --
      // the sidecar must say so and never fabricate a CC claim.
      assert.equal(sidecar.licenseUrl, 'https://audius.co/terms');
      assert.match(sidecar.licenseName, /Audius/);
      assert.ok(!sidecar.licenseUrl.includes('creativecommons'), 'no fabricated CC claim');
      assert.ok(sidecar.attribution.includes(sidecar.artist), 'attribution names the artist');
      assert.ok(sidecar.sourceUrl.startsWith('https://audius.co/'));
    }
    assert.equal(audiusDownloads.get('a1'), 1, 'stream fetched exactly once through the API');
    assert.equal(audiusDownloads.get('a2'), 1);
  });

  test('cache reuse: a second Jazz resolution downloads nothing', async () => {
    const before = audiusDownloads.get('a1') ?? 0;
    const tracks = await fetchWebCandidateTracks({ genre: 'Jazz' }, { apiUrl: apiBase });
    assert.equal(tracks.length, 2);
    assert.equal(audiusDownloads.get('a1'), before, 'cached Audius tracks are reused');
  });

  test('a wrong token skips the track gracefully -- never crashes production', async () => {
    srcConfig.webLibrary.audius = { enabled: true, apiBase: audiusBase(), token: 'WRONG', limit: 5 };
    // Delete WITHOUT purgeCachedTrack's block: the download must be ATTEMPTED,
    // fail authorization (401) and be dropped -- the crash-shape this pins.
    const victim = scanCache().find((t) => t.title === 'Blue Hour');
    fs.rmSync(victim.localPath, { force: true });
    fs.rmSync(creditsPathFor(victim.localPath), { force: true });
    const tracks = await fetchWebCandidateTracks({ genre: 'Jazz' }, { apiUrl: apiBase });
    assert.deepEqual(tracks.map((t) => t.title), ['Night Bus'], 'the unauthorized download is dropped, the rest fills');
  });

  test('an Audius outage degrades to a clean selection miss -- the ladder takes over', async () => {
    srcConfig.webLibrary.audius = { enabled: true, apiBase: 'http://127.0.0.1:9', token: 'test-token', limit: 5 };
    await assert.rejects(
      () => fetchWebCandidateTracks({ genre: 'Blues' }, { apiUrl: apiBase }),
      (err) => err.code === 'SELECTION_MISS'
    );
  });
});