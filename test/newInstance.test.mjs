// Multi-instance scaffolding: pure functions only. Nothing here copies the
// repository or touches the live config -- the CLI's main() is guarded by
// import.meta.url and is not executed by importing the module.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { slugify, portFree, findFreePort, buildInstanceConfig } from '../scripts/new-instance.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('slugify produces a safe mount and directory name', () => {
  assert.equal(slugify('Radio B'), 'radio-b');
  assert.equal(slugify('Čebelji  Radio!!'), 'cebelji-radio');
  assert.equal(slugify('  --  '), 'instance');
  assert.equal(slugify(''), 'instance');
  assert.ok(slugify('x'.repeat(100)).length <= 32);
});

test('ports are detected as free or busy', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const busy = server.address().port;
  assert.equal(await portFree(busy), false);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await portFree(busy), true);
});

test('findFreePort skips ports already reserved by this run', async () => {
  const first = await findFreePort(45000);
  const second = await findFreePort(45000, new Set([first]));
  assert.notEqual(first, second);
});

test('instance config isolates every station-specific key', () => {
  const base = {
    dataDir: '/src/data',
    web: { port: 3000, publicPaths: ['/logo.svg'] },
    icecast: { port: 8000, mount: '/stream', sourcePassword: 'a', publicStreamUrl: 'http://old/stream' },
    liquidsoap: { telnetHost: '127.0.0.1', telnetPort: 1234 },
    broadcast: { publicStreamUrl: 'http://old/stream', discordWebhook: null },
    backup: { dir: '/src/backups', intervalMinutes: 60 },
    autoRadio: { stationName: 'Radio Markec', music: { source: 'local' } },
  };
  const out = buildInstanceConfig(base, {
    dataDir: '/new/data',
    webPort: 3001,
    icecastPort: 8001,
    telnetPort: 1235,
    mount: '/stream-b',
    name: 'Radio B',
  });
  assert.equal(out.dataDir, '/new/data');
  assert.equal(out.web.port, 3001);
  assert.equal(out.icecast.port, 8001);
  assert.equal(out.icecast.mount, '/stream-b');
  assert.equal(out.liquidsoap.telnetPort, 1235);
  assert.equal(out.broadcast.publicStreamUrl, null);
  assert.equal(out.icecast.publicStreamUrl, undefined, 'stale public URL must not survive');
  assert.equal(out.backup.dir, path.join('/new/data', 'backups'));
  assert.equal(out.autoRadio.stationName, 'Radio B');
  // Shared content settings are inherited on purpose.
  assert.deepEqual(out.web.publicPaths, ['/logo.svg']);
  assert.deepEqual(out.autoRadio.music, { source: 'local' });
  // The source object is never mutated.
  assert.equal(base.dataDir, '/src/data');
  assert.equal(base.icecast.port, 8000);
});

test('the copy skips git, runtime data and backups', () => {
  const script = fs.readFileSync(path.join(REPO, 'scripts/new-instance.mjs'), 'utf8');
  assert.match(script, /const SKIP = new Set\(\['\.git', 'data', 'sample-data', 'backups'/);
  assert.match(script, /if \(fs\.existsSync\(dir\) && fs\.readdirSync\(dir\)\.length > 0\)/, 'never overwrites an instance');
  assert.match(script, /OPOZORILO: nova instanca je dobila KOPIJO uporabniških imen in gesel/, 'credentials warning');
  assert.match(script, /%include "streams\.liq"/, 'the static include is documented as the reason for the copy');
});

test('the CLI runs on Windows and can be previewed without side effects', () => {
  const script = fs.readFileSync(path.join(REPO, 'scripts/new-instance.mjs'), 'utf8');
  // argv[1] is C:\... on Windows; string concatenation would never match.
  assert.match(script, /import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)\.href/);
  assert.match(script, /const dryRun = args\['dry-run'\] === true;/);
  assert.match(script, /if \(dryRun\) \{[\s\S]*?return;/, 'dry run exits before copying');
});

test('package.json exposes the command', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['new-instance'], 'node scripts/new-instance.mjs');
});
