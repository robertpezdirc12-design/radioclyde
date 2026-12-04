// Generic outbound webhooks -- the station's own event feed for whatever the
// owner wants to wire up (Discord, Slack, Home Assistant, a stats page).
//
// Deliberately separate from nowPlayingPush.js: that module owns the two
// FIXED integrations (TuneIn AIR metadata + the single Discord webhook) and
// its tests pin the exact call count and result shape. Adding a variable
// number of extra channels there would make every one of those assertions
// depend on the owner's config. This module is additive: it is called from
// scrobbleTrack.js next to pushNowPlaying and can never change that path.
//
// Contract, stated plainly:
//  - config.broadcast.webhooks is an array of { url, events?, secret?, name? }
//  - an entry with no `events` receives every event (simplest setup)
//  - `events` is an allow-list of event names ("track", "show.start")
//  - `secret` turns on HMAC-SHA256: X-Radioclyde-Signature: sha256=<hex>
//    over the exact raw body, so a receiver can prove the payload is ours
//  - every failure is a returned result, never a throw -- a dead endpoint
//    must never affect playout or the Plex scrobble that triggered it
//  - no new npm dependency: node:crypto + global fetch
import crypto from 'node:crypto';
import { config } from '../config/index.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('station');
const PUSH_TIMEOUT_MS = 5000;

export function webhooksConfigured(cfg = config) {
  const list = cfg?.broadcast?.webhooks;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (w) => w && typeof w.url === 'string' && /^https?:\/\//i.test(w.url.trim())
  );
}

export function webhookWantsEvent(entry, event) {
  if (!Array.isArray(entry?.events) || entry.events.length === 0) return true;
  return entry.events.includes(event);
}

export function signWebhookBody(secret, body) {
  return `sha256=${crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

// The payload is intentionally small and stable: consumers get the event
// name, when it happened, the station name and the event's own fields. No
// internal paths, no credentials, nothing that changes per deployment.
export function buildWebhookPayload(event, fields = {}, cfg = config) {
  return {
    event,
    at: new Date().toISOString(),
    station: cfg?.autoRadio?.stationName ?? 'Radio Markec',
    data: fields,
  };
}

export async function pushWebhook(entry, event, fields, { fetchImpl = fetch, cfg = config } = {}) {
  const name = entry.name ?? 'webhook';
  if (!webhookWantsEvent(entry, event)) return { channel: name, skipped: 'event' };
  const body = JSON.stringify(buildWebhookPayload(event, fields, cfg));
  const headers = { 'content-type': 'application/json', 'user-agent': 'radioclyde-webhook/1' };
  if (typeof entry.secret === 'string' && entry.secret) {
    headers['x-radioclyde-signature'] = signWebhookBody(entry.secret, body);
  }
  try {
    const res = await fetchImpl(entry.url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    if (!res.ok) return { channel: name, ok: false, status: res.status };
    return { channel: name, ok: true };
  } catch (err) {
    return { channel: name, ok: false, error: err?.message ?? String(err) };
  }
}

// Fan out to every configured endpoint that subscribes to this event.
// Sequential on purpose: a handful of webhooks, and serial delivery keeps
// the result order stable for tests and logs.
export async function pushWebhooks(event, fields = {}, { fetchImpl = fetch, cfg = config } = {}) {
  const entries = webhooksConfigured(cfg);
  if (entries.length === 0) return [];
  const results = [];
  for (const entry of entries) {
    results.push(await pushWebhook(entry, event, fields, { fetchImpl, cfg }));
  }
  for (const r of results) {
    if (r.skipped) continue;
    if (r.ok) log(`webhook ${r.channel}: ${event} delivered`);
    else log(`webhook ${r.channel}: ${event} failed${r.status ? ` (${r.status})` : ''}${r.error ? ` -- ${r.error}` : ''}`);
  }
  return results;
}

// Track event helper: one call site, one shape. `isFiller` is included so a
// receiver can filter the rotation out without guessing.
export async function pushTrackWebhook(track, { isFiller = false, fetchImpl = fetch, cfg = config } = {}) {
  if (!track?.title) return [];
  return pushWebhooks(
    'track',
    {
      title: track.title,
      artist: track.artist ?? null,
      album: track.album ?? null,
      durationSec: Number(track.durationMs) > 0 ? Math.round(track.durationMs / 1000) : null,
      isFiller: Boolean(isFiller),
    },
    { fetchImpl, cfg }
  );
}
