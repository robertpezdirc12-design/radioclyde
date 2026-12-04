// Generic outbound webhooks (Faza 2). Everything runs against an injected
// fetch and an explicit cfg object -- no network, no config.json rewrite.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  webhooksConfigured,
  webhookWantsEvent,
  signWebhookBody,
  buildWebhookPayload,
  pushWebhook,
  pushWebhooks,
  pushTrackWebhook,
} from '../src/broadcast/webhooks.js';

const CFG = {
  autoRadio: { stationName: 'Test Station' },
  broadcast: {
    webhooks: [
      { url: 'https://example.test/all', name: 'all' },
      { url: 'https://example.test/tracks', name: 'tracks', events: ['track'], secret: 's3cret' },
      { url: 'https://example.test/shows', name: 'shows', events: ['show.start'] },
    ],
  },
};

function recorder() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200 };
  };
  return { calls, fetchImpl };
}

test('only http(s) entries with a url are configured', () => {
  const cfg = {
    broadcast: {
      webhooks: [
        { url: 'https://ok.test/a' },
        { url: 'http://ok.test/b' },
        { url: 'ftp://nope.test/c' },
        { url: '' },
        {},
        null,
      ],
    },
  };
  assert.equal(webhooksConfigured(cfg).length, 2);
  assert.equal(webhooksConfigured({ broadcast: {} }).length, 0);
  assert.equal(webhooksConfigured({}).length, 0);
});

test('event allow-lists filter delivery; an empty list means everything', () => {
  assert.equal(webhookWantsEvent({}, 'track'), true);
  assert.equal(webhookWantsEvent({ events: [] }, 'track'), true);
  assert.equal(webhookWantsEvent({ events: ['track'] }, 'track'), true);
  assert.equal(webhookWantsEvent({ events: ['track'] }, 'show.start'), false);
});

test('payload is small, stamped and carries the station name', () => {
  const payload = buildWebhookPayload('track', { title: 'Pesem' }, CFG);
  assert.equal(payload.event, 'track');
  assert.equal(payload.station, 'Test Station');
  assert.equal(payload.data.title, 'Pesem');
  assert.match(payload.at, /^\d{4}-\d{2}-\d{2}T/);
});

test('HMAC signature covers the exact body and is verifiable by the receiver', async () => {
  const { calls, fetchImpl } = recorder();
  const entry = { url: 'https://example.test/tracks', name: 'tracks', secret: 's3cret' };
  const result = await pushWebhook(entry, 'track', { title: 'X' }, { fetchImpl, cfg: CFG });
  assert.deepEqual(result, { channel: 'tracks', ok: true });
  const { init } = calls[0];
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['content-type'], 'application/json');
  const expected = `sha256=${crypto.createHmac('sha256', 's3cret').update(init.body, 'utf8').digest('hex')}`;
  assert.equal(init.headers['x-radioclyde-signature'], expected);
  assert.equal(signWebhookBody('s3cret', init.body), expected);
});

test('an unsigned entry sends no signature header', async () => {
  const { calls, fetchImpl } = recorder();
  await pushWebhook({ url: 'https://example.test/x', name: 'plain' }, 'track', {}, { fetchImpl, cfg: CFG });
  assert.equal(calls[0].init.headers['x-radioclyde-signature'], undefined);
});

test('fan-out respects each endpoint event list and never throws', async () => {
  const { calls, fetchImpl } = recorder();
  const results = await pushWebhooks('track', { title: 'Pesem' }, { fetchImpl, cfg: CFG });
  assert.deepEqual(calls.map((c) => c.url), ['https://example.test/all', 'https://example.test/tracks']);
  assert.deepEqual(results, [
    { channel: 'all', ok: true },
    { channel: 'tracks', ok: true },
    { channel: 'shows', skipped: 'event' },
  ]);
});

test('a failing endpoint is reported, not thrown, and does not stop the rest', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('all')) throw new Error('ECONNREFUSED');
    return { ok: false, status: 500 };
  };
  const results = await pushWebhooks('track', {}, { fetchImpl, cfg: CFG });
  assert.equal(results.find((r) => r.channel === 'all').ok, false);
  assert.match(results.find((r) => r.channel === 'all').error, /ECONNREFUSED/);
  assert.equal(results.find((r) => r.channel === 'tracks').status, 500);
  assert.equal(calls.length, 2, 'the third endpoint is filtered before any call');
});

test('no configured webhooks means zero network calls', async () => {
  let called = 0;
  const fetchImpl = async () => { called += 1; return { ok: true, status: 200 }; };
  assert.deepEqual(await pushWebhooks('track', {}, { fetchImpl, cfg: { broadcast: { webhooks: [] } } }), []);
  assert.equal(called, 0);
});

test('track helper shapes one event and skips a trackless entry', async () => {
  const { calls, fetchImpl } = recorder();
  const results = await pushTrackWebhook(
    { title: 'Pesem', artist: 'Izvajalec', album: 'Album', durationMs: 215000 },
    { isFiller: true, fetchImpl, cfg: CFG }
  );
  assert.equal(results.filter((r) => r.ok).length, 2);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.event, 'track');
  assert.equal(body.data.title, 'Pesem');
  assert.equal(body.data.artist, 'Izvajalec');
  assert.equal(body.data.durationSec, 215);
  assert.equal(body.data.isFiller, true);

  const none = await pushTrackWebhook({ artist: 'Brez naslova' }, { fetchImpl, cfg: CFG });
  assert.deepEqual(none, []);
});
