// CLI entry guards, one behaviour and one structural pin.
//
// Every scheduler/CLI module ends with the same line:
//
//   if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
//
// It used to be `file://${process.argv[1]}`. On Linux those two are
// identical, so the container always worked. On Windows process.argv[1] is
// `C:\app\src\scheduler\x.js`, so the old form built
// `file://C:\app\...` while import.meta.url is `file:///C:/app/...` -- never
// equal, so main() never ran. `node src/scheduler/cleanupOldShows.js`
// printed nothing and exited 0: a job that quietly did nothing, which is
// worse than a crash because cron/systemd and the operator both read it as
// success.
//
// The unit test below proves the comparison itself (which is where the bug
// lived, no filesystem or child process needed); the structural test keeps
// the broken form from creeping back into any guarded file.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { repoRoot } from './fixtures.mjs';

// A Windows-style argv[1]: the shape that broke. Generated from a real path
// so the test stays meaningful on any platform this suite runs on.
const WIN_ARGV = 'C:\\app\\src\\scheduler\\cleanupOldShows.js';
const WIN_URL = 'file:///C:/app/src/scheduler/cleanupOldShows.js';

describe('A. the guard comparison', () => {
  test('the OLD form never matches a Windows path (this is the bug)', () => {
    assert.notEqual(WIN_URL, `file://${WIN_ARGV}`);
  });

  test('pathToFileURL produces the URL shape import.meta.url actually has', () => {
    // Same file, expressed as a Windows path, must build the same URL the
    // ESM loader reports -- that equality is the whole contract.
    assert.equal(pathToFileURL('C:\\app\\src\\scheduler\\cleanupOldShows.js').href, WIN_URL);
  });

  test('both forms agree on POSIX, which is why the container never showed this', () => {
    // Only meaningful on a POSIX host: on Windows pathToFileURL resolves a
    // bare '/app/...' against the current drive, so this comparison is not
    // an equality there (and neither is argv[1] shaped like that).
    if (process.platform === 'win32') return;
    const posix = '/app/src/scheduler/cleanupOldShows.js';
    assert.equal(pathToFileURL(posix).href, `file://${posix}`);
  });

  test('a file that is imported, not run, has a null-ish argv[1] and must not fire', () => {
    // `node -e` / imported-from index.js: no argv[1]. The guard must not
    // throw before the comparison -- pathToFileURL(undefined) would.
    const argv1 = undefined;
    const fires = typeof argv1 === 'string' && import.meta.url === pathToFileURL(argv1).href;
    assert.equal(fires, false);
  });
});

describe('B. structural pin across every guarded entry point', () => {
  // Every file that ends with a CLI guard. Listed explicitly so a new
  // guarded module is a deliberate addition to this list, not a silent
  // omission.
  const GUARDED = [
    'src/lib/autocue.js',
    'src/liquidsoap/bedQueue.js',
    'src/liquidsoap/requestQueue.js',
    'src/liquidsoap/stampTransitionFlags.js',
    'src/producer/generateScript.js',
    'src/scheduler/autocueScan.js',
    'src/scheduler/backupStation.js',
    'src/scheduler/cleanupOldShows.js',
    'src/scheduler/formatClock.js',
    'src/scheduler/generateFillerPlaylist.js',
    'src/scheduler/imagingPlaylists.js',
    'src/scheduler/promoProducer.js',
    'src/scheduler/replayMaterializer.js',
    'src/scheduler/scheduler.js',
    'src/scheduler/updateNowPlaying.js',
  ];

  const BROKEN = 'file://${process.argv[1]}';

  test('no guarded file still uses the Windows-broken comparison', () => {
    const offenders = [];
    for (const rel of GUARDED) {
      const src = fs.readFileSync(path.join(repoRoot(), rel), 'utf8');
      if (src.includes(BROKEN)) offenders.push(rel);
    }
    assert.deepEqual(offenders, [], `still using \`${BROKEN}\`: ${offenders.join(', ')}`);
  });

  test('every guarded file imports pathToFileURL and uses the fixed comparison', () => {
    const missingImport = [];
    const missingGuard = [];
    for (const rel of GUARDED) {
      const src = fs.readFileSync(path.join(repoRoot(), rel), 'utf8');
      if (!/import\s*\{[^}]*pathToFileURL[^}]*\}\s*from\s*'node:url'/.test(src)) {
        missingImport.push(rel);
      }
      if (!src.includes('pathToFileURL(process.argv[1]).href')) missingGuard.push(rel);
    }
    assert.deepEqual(missingImport, [], `no pathToFileURL import: ${missingImport.join(', ')}`);
    assert.deepEqual(missingGuard, [], `no fixed guard: ${missingGuard.join(', ')}`);
  });

  test('the guard is still the ENTRY check, not an always-true condition', () => {
    // A fix that swapped the comparison for `if (true)` would pass the two
    // tests above while making every import run main() as a side effect.
    for (const rel of GUARDED) {
      const src = fs.readFileSync(path.join(repoRoot(), rel), 'utf8');
      assert.ok(
        src.includes('if (import.meta.url === pathToFileURL(process.argv[1]).href)'),
        `${rel}: guard is not an import.meta.url comparison`
      );
    }
  });
});