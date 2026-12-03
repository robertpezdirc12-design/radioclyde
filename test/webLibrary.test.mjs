// Web library (ccMixter CC BY) -- task A, user decision 2026-12-03:
// fill the missing show music from the web WITHOUT local file juggling,
// CC BY only, full attribution record, and a human approval gate before a
// track can ever reach the on-air library.
//
// The test runs the real pipeline against a local HTTP server that mimics
// the ccMixter query API + file hosting (no network, no real music): the
// license filter must hold both server-side results AND the client-side
// re-check, downloads must land in the review inbox with their credits
// sidecar, a second fetch must not re-download anything, and only
// approveTrack() may move a file into the scanned library -- where the real
// localLibrary scan must then find it as genre "rock".
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

import { setupTestConfig, writeWav, repoRoot } from './fixtures.mjs';

const config = setupTestConfig('web-library');
const musicDir = path.join(config.dataDir, 'music');
fs.mkdirSync(musicDir, { recursive: true });
config.autoRadio.music.localDirs = [musicDir];
// config.json was written by setupTestConfig BEFORE localDirs pointed at the
// fixture library -- rewrite with the final value, then import src modules
// (module load is what reads config.json).
fs.writeFileSync(path.join(repoRoot(), 'config.json'), JSON.stringify(config, null, 2));

const {
  isCcByLicense,
  sanitizeFilename,
  parseCandidates,
  searchCcMixter,
  fetchIntoInbox,
  approveTrack,
  rejectTrack,
  listTracks,
  webInboxDir,
  webLibraryRoot,
  creditsPathFor,
} = await import('../src/auto/webLibrary.js');
const { fetchLocalCandidateTracks } = await import('../src/auto/localLibrary.js');

// ---- fake ccMixter --------------------------------------------------------

const apiPayload = [
  {
    upload_id: 101,
    upload_name: 'Midnight Highway',
    user_name: 'the_testers',
    user_real_name: 'The Testers',
    artist_page_url: 'https://ccmixter.org/people/the_testers',
    file_page_url: 'https://ccmixter.org/files/the_testers/101',
    license_name: 'Attribution (4.0)',
    license_url: 'https://creativecommons.org/licenses/by/4.0/',
    upload_extra: { usertags: 'rock,guitar,instrumental' },
    files: [{ file_name: 'the_testers_-_midnight_highway.wav', download_url: 'http://127.0.0.1/placeholder', file_rawsize: 1234 }],
  },
  {
    upload_id: 102,
    upload_name: 'Broken Glass',
    user_name: 'solo',
    user_real_name: 'Solo Artist',
    artist_page_url: 'https://ccmixter.org/people/solo',
    file_page_url: 'https://ccmixter.org/files/solo/102',
    license_name: 'Attribution (3.0)',
    license_url: 'http://creativecommons.org/licenses/by/3.0/',
    upload_extra: { usertags: 'rock,vocals' },
    files: [{ file_name: 'solo_-_broken_glass.wav', download_url: 'http://127.0.0.1/placeholder', file_rawsize: 4321 }],
  },
  {
    // Must NEVER become a candidate: non-commercial license.
    upload_id: 201,
    upload_name: 'NC Song',
    user_name: 'nc',
    user_real_name: 'NC Artist',
    file_page_url: 'https://ccmixter.org/files/nc/201',
    license_name: 'Attribution-NonCommercial (3.0)',
    license_url: 'https://creativecommons.org/licenses/by-nc/3.0/',
    files: [{ file_name: 'nc_artist_-_nc_song.wav', download_url: 'http://127.0.0.1/missing', file_rawsize: 1 }],
  },
  {
    // Must NEVER become a candidate: no license URL we can prove.
    upload_id: 202,
    upload_name: 'Unknown License',
    user_name: 'ul',
    user_real_name: 'UL Artist',
    file_page_url: 'https://ccmixter.org/files/ul/202',
    license_name: 'Something Custom',
    license_url: '',
    files: [{ file_name: 'ul.wav', download_url: 'http://127.0.0.1/missing', file_rawsize: 1 }],
  },
  {
    // Download fails (404) -- must be retried later, never ledgered as pending.
    upload_id: 301,
    upload_name: 'Broken Download',
    user_name: 'bd',
    user_real_name: 'BD Artist',
    file_page_url: 'https://ccmixter.org/files/bd/301',
    license_name: 'Attribution (3.0)',
    license_url: 'https://creativecommons.org/licenses/by/3.0/',
    files: [{ file_name: 'bd_-_broken.wav', download_url: 'http://127.0.0.1/missing', file_rawsize: 1 }],
  },
];

let server;
let apiBase;

before(async () => {
  const wavA = writeWav(path.join(config.dataDir, 'fixture-a.wav'), 2);
  const wavB = writeWav(path.join(config.dataDir, 'fixture-b.wav'), 2);
  const wavBytes = { 101: fs.readFileSync(wavA), 102: fs.readFileSync(wavB) };

  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/query') {
      // Same contract as the real API: an array of upload objects; the test
      // stamps the (per-test) download URLs into files[].download_url.
      const body = apiPayload.map((e) => ({
        ...e,
        files: e.files.map((f) => ({
          ...f,
          // 101 goes through a 302 hop on purpose -- real ccMixter/CDN
          // downloads redirect, and the transport must follow them.
          download_url: f.download_url.includes('missing')
            ? `http://127.0.0.1:${server.address().port}/missing`
            : e.upload_id === 101
              ? `http://127.0.0.1:${server.address().port}/redirect/101`
              : `http://127.0.0.1:${server.address().port}/content/${e.upload_id}`,
        })),
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }
    const r = /^\/redirect\/(\d+)$/.exec(url.pathname);
    if (r) {
      res.writeHead(302, { location: `/content/${r[1]}` });
      res.end();
      return;
    }
    const m = /^\/content\/(\d+)$/.exec(url.pathname);
    if (m && wavBytes[m[1]]) {
      // Real ccMixter file hosting 403s a fetch without a Referer header
      // (hotlink protection) -- the test server enforces the same rule so
      // the transport can never regress to bare downloads.
      if (!req.headers.referer) {
        res.writeHead(403);
        res.end('hotlink protection');
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(wavBytes[m[1]]);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiBase = `http://127.0.0.1:${server.address().port}/api/query`;
});

after(() => server?.close());

// ---- license gate ---------------------------------------------------------

describe('CC BY license gate', () => {
  test('only the plain Attribution deed passes', () => {
    assert.equal(isCcByLicense('https://creativecommons.org/licenses/by/4.0/'), true);
    assert.equal(isCcByLicense('http://creativecommons.org/licenses/by/3.0/'), true);
    assert.equal(isCcByLicense('https://creativecommons.org/licenses/by-nc/3.0/'), false);
    assert.equal(isCcByLicense('https://creativecommons.org/licenses/by-nd/4.0/'), false);
    assert.equal(isCcByLicense('https://creativecommons.org/publicdomain/zero/1.0/'), false);
    assert.equal(isCcByLicense(''), false);
    assert.equal(isCcByLicense(undefined), false);
  });

  test('parseCandidates drops non-BY and unprovable entries before anything is stored', () => {
    const cands = parseCandidates(apiPayload, { queryTag: 'rock' });
    assert.deepEqual(cands.map((c) => c.id).sort(), ['101', '102', '301']);
    for (const c of cands) assert.equal(isCcByLicense(c.licenseUrl), true);
  });

  test('every candidate carries the full attribution record', () => {
    const [c] = parseCandidates(apiPayload, { queryTag: 'rock' });
    assert.equal(c.title, 'Midnight Highway');
    assert.equal(c.artist, 'The Testers');
    assert.equal(c.sourceUrl, 'https://ccmixter.org/files/the_testers/101');
    assert.equal(c.licenseUrl, 'https://creativecommons.org/licenses/by/4.0/');
    // The credit line must name the artist AND link the license.
    assert.ok(c.attribution.includes('The Testers'));
    assert.ok(c.attribution.includes('creativecommons.org/licenses/by/4.0'));
    assert.ok(c.attribution.includes(c.sourceUrl));
    assert.equal(c.queryTag, 'rock');
  });

  test('sanitizeFilename keeps names readable and legal on every OS', () => {
    assert.equal(sanitizeFilename('AC/DC - Shot / Thrash: Live?'), 'AC-DC - Shot - Thrash- Live-');
    assert.equal(sanitizeFilename('   '), 'track');
    assert.equal(sanitizeFilename('a'.repeat(300)).length, 100);
  });
});

// ---- fetch -> inbox -> approve -------------------------------------------

describe('fetch / approve / reject pipeline', () => {
  test('searchCcMixter parses the real API shape (array of uploads)', async () => {
    const found = await searchCcMixter({ tags: 'rock', limit: 10, apiUrl: apiBase });
    assert.equal(found.length, 3);
    assert.equal(found.every((c) => c.queryTag === 'rock'), true);
  });

  test('fetch stocks the review inbox with audio + credits sidecar, nothing airs', async () => {
    const added = await fetchIntoInbox({ tags: 'rock', limit: 5, apiUrl: apiBase });
    assert.deepEqual(added.map((e) => e.id).sort(), ['101', '102']);
    for (const e of added) {
      assert.equal(e.status, 'pending');
      assert.ok(fs.existsSync(e.inboxFile), `inbox file for ${e.id}`);
      const sidecar = JSON.parse(fs.readFileSync(creditsPathFor(e.inboxFile), 'utf8'));
      assert.equal(sidecar.licenseUrl, e.licenseUrl);
      assert.ok(sidecar.attribution.includes(e.artist));
      assert.equal(e.sha256.length, 64);
      // The failed download (301) is NOT in the ledger -- a later fetch retries it.
      assert.equal(listTracks().some((x) => x.id === '301'), false);
    }
    // Nothing has entered the scanned library yet -- the gate holds.
    assert.equal(fs.existsSync(webLibraryRoot()), false);
  });

  test('a second fetch downloads nothing twice', async () => {
    const added = await fetchIntoInbox({ tags: 'rock', limit: 5, apiUrl: apiBase });
    assert.deepEqual(added, []);
    assert.equal(listTracks().length, 2);
  });

  test('approveTrack is the ONLY path into the on-air library', async () => {
    const e = approveTrack('101');
    assert.equal(e.status, 'approved');
    assert.ok(e.approvedAt);
    assert.equal(e.libraryPath, path.join(webLibraryRoot(), 'rock', 'The Testers - Midnight Highway.wav'));
    assert.ok(fs.existsSync(e.libraryPath), 'audio moved into the library');
    assert.ok(fs.existsSync(creditsPathFor(e.libraryPath)), 'credits sidecar travels with the audio');
    assert.equal(fs.existsSync(e.inboxFile), false, 'inbox copy is gone');
    // The real localLibrary scan finds it as genre "rock" (per-tag folder),
    // so every existing show/filler query picks it up unchanged.
    const matched = await fetchLocalCandidateTracks({ genre: 'Rock' });
    assert.equal(matched.length, 1);
    assert.equal(matched[0].artist, 'The Testers');
    assert.equal(matched[0].title, 'Midnight Highway');
    // Idempotent: approving again is a no-op, not a duplicate file.
    const again = approveTrack('101');
    assert.equal(again.libraryPath, e.libraryPath);
  });

  test('reject removes the download and blocks later approval', async () => {
    const e = rejectTrack('102');
    assert.equal(e.status, 'rejected');
    assert.equal(fs.existsSync(path.join(webInboxDir(), '102.wav')), false);
    assert.throws(() => approveTrack('102'), /rejected/);
  });

  test('unknown ids fail loudly', () => {
    assert.throws(() => approveTrack('999'), /neznana/);
    assert.throws(() => rejectTrack('999'), /neznana/);
    // Never-downloaded non-BY track: not a candidate at all.
    assert.throws(() => approveTrack('201'), /neznana/);
  });
});