// Web DJ (Faza 3a) -- upload validation is pure, so these tests never touch
// the live config.json or the network. The route wiring is pinned statically.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_UPLOAD_BYTES,
  detectAudioFormat,
  decodeAudioPayload,
  uploadFileName,
  cleanDisplayName,
} from '../src/lib/audioUpload.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');

function bytes(head, size = 64) {
  const b = Buffer.alloc(size);
  Buffer.from(head, 'latin1').copy(b, 0);
  return b;
}

test('magic bytes decide the format, never the client filename', () => {
  assert.equal(detectAudioFormat(bytes('ID3')).format, 'mp3');
  const frame = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(detectAudioFormat(frame).format, 'mp3');
  assert.equal(detectAudioFormat(bytes('fLaC')).format, 'flac');
  assert.equal(detectAudioFormat(bytes('OggS')).format, 'ogg');
  const mp4 = Buffer.alloc(64);
  mp4.write('....ftypM4A ', 0, 'latin1');
  assert.equal(detectAudioFormat(mp4).format, 'm4a');
  const wav = Buffer.alloc(64);
  wav.write('RIFF', 0, 'latin1');
  wav.write('WAVE', 8, 'latin1');
  assert.equal(detectAudioFormat(wav).format, 'wav');
  assert.equal(detectAudioFormat(bytes('<!DOCTYPE html>')), null);
  assert.equal(detectAudioFormat(Buffer.alloc(4)), null);
  assert.equal(detectAudioFormat(null), null);
});

test('decode rejects empty, oversized and non-audio payloads with a reason', () => {
  assert.equal(decodeAudioPayload('').ok, false);
  assert.equal(decodeAudioPayload(undefined).ok, false);
  const huge = Buffer.alloc(MAX_UPLOAD_BYTES + 1, 1);
  const oversized = decodeAudioPayload(huge.toString('base64'));
  assert.equal(oversized.ok, false);
  assert.match(oversized.error, /prevelika/);
  const fake = decodeAudioPayload(Buffer.from('just text, not audio at all').toString('base64'));
  assert.equal(fake.ok, false);
  assert.match(fake.error, /podprta zvo/);
});

test('a real MP3 payload decodes with its extension from the signature', () => {
  const buf = Buffer.alloc(4096);
  buf.write('ID3', 0, 'latin1');
  const out = decodeAudioPayload(buf.toString('base64'));
  assert.equal(out.ok, true);
  assert.equal(out.format, 'mp3');
  assert.equal(out.ext, 'mp3');
  assert.equal(out.buffer.length, 4096);
});

test('filenames are server-generated and display names are path-stripped', () => {
  const name = uploadFileName('mp3', new Date('2026-12-04T18:52:37Z'), 'abcd1234');
  assert.equal(name, '20261204185237-abcd1234.mp3');
  assert.match(name, /^[0-9]{14}-[0-9a-f]{8}\.mp3$/);
  assert.equal(cleanDisplayName('C:\\Users\\x\\pesem.mp3'), 'pesem.mp3');
  assert.equal(cleanDisplayName('/tmp/../etc/passwd'), 'passwd');
  assert.equal(cleanDisplayName('a\u0000b\u001fc.mp3'), 'abc.mp3');
  assert.ok(cleanDisplayName('x'.repeat(400)).length <= 120);
});

test('the route uses the existing request queue and stays dj-level', () => {
  const route = read('src/server/studioDjApi.js');
  assert.match(route, /fastify\.post\('\/api\/dj\/upload', \{ bodyLimit: BODY_LIMIT \}/);
  assert.match(route, /pushRequestTrack\(\{/);
  assert.match(route, /ratingKey: null/, 'uploads never pretend to be library tracks');
  assert.match(route, /flag: 'wx'/, 'a collision never overwrites an upload');
  assert.match(route, /fs\.rmSync\(localPath, \{ force: true \}\)/, 'failed pushes do not leave orphans');
  const auth = read('src/server/studioAuth.js');
  assert.match(auth, /registerStudioDjApi\(fastify\)/);
  const roles = read('src/lib/studioRoles.js');
  assert.doesNotMatch(roles, /'\/api\/dj'/, '/api/dj must not be owner-only -- a dj may use it');
});

test('the studio view is wired and honest about what it is not', () => {
  const html = read('public/studio/index.html');
  for (const id of ['view-webdj', 'dj-file', 'dj-submit', 'dj-status']) {
    assert.match(html, new RegExp(`id="${id}"`), `${id} present`);
  }
  assert.match(html, /To ni mikrofon v živo/);
  const app = read('public/studio/js/app.js');
  assert.match(app, /webdj: startWebDjView/);
  const view = read('public/studio/js/webdj.js');
  assert.match(view, /api\('\/api\/dj\/upload'/);
  assert.match(view, /readAsDataURL/);
});
