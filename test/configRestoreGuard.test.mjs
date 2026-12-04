// Guard for the LIVE config.json. On 2026-12-04 a full suite was interrupted
// by an external SIGTERM: Node's 'exit' hook never ran, so config.json stayed
// as a test config (dataDir = data/test-<name>) and the station was left
// pointing at a test directory. These pins keep both layers of the fix in
// place without touching the real config file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(REPO, 'test', 'fixtures.mjs'), 'utf8');

test('fixtures self-heal a config left behind by an interrupted run', () => {
  const setupAt = SRC.indexOf('export function setupTestConfig');
  assert.ok(setupAt >= 0, 'setupTestConfig must exist');
  const body = SRC.slice(setupAt, setupAt + 1400);
  // The heal must happen BEFORE the "original" snapshot is taken, otherwise
  // a test config would be backed up as if it were the station's real one.
  assert.match(body, /if \(fs\.existsSync\(backupPath\)\)/, 'backup presence is checked');
  const healAt = body.indexOf('if (fs.existsSync(backupPath))');
  const readAt = body.indexOf("original = fs.readFileSync(CONFIG_PATH, 'utf8')");
  assert.ok(healAt >= 0 && readAt >= 0 && healAt < readAt, 'self-heal precedes the original snapshot');
  assert.match(body, /fs\.writeFileSync\(CONFIG_PATH, fs\.readFileSync\(backupPath, 'utf8'\)\)/, 'the backup is restored');
  assert.match(body, /fs\.rmSync\(backupPath, \{ force: true \}\)/, 'the consumed backup is removed');
});

test('fixtures restore on SIGTERM and SIGINT, re-raising without looping', () => {
  assert.match(SRC, /process\.on\('exit', restore\)/, 'normal exit still restores');
  assert.match(SRC, /for \(const signal of \['SIGTERM', 'SIGINT'\]\)/, 'both termination signals are covered');
  assert.match(SRC, /process\.on\(signal, onSignal\)/, 'the signal handler is registered');
  // Re-raising a signal must first drop our handler, or the same handler
  // would be invoked again by process.kill() and loop forever.
  const raiseAt = SRC.indexOf('process.removeListener(signal, onSignal)');
  const killAt = SRC.indexOf('process.kill(process.pid, signal)');
  assert.ok(raiseAt >= 0 && killAt > raiseAt, 'listener removed before the signal is re-raised');
});

test('the restore writes the original bytes back, not a regenerated config', () => {
  assert.match(SRC, /if \(hadExisting\) fs\.writeFileSync\(CONFIG_PATH, original\)/, 'original bytes are written verbatim');
  assert.match(SRC, /else fs\.rmSync\(CONFIG_PATH, \{ force: true \}\)/, 'a config that did not exist is removed');
});
