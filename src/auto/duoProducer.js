// Duo playout bridge: turns a READY duo clip manifest (produced by
// auto/duoShowGenerator.js) into a normal .script.md that the existing
// director/playlist/asrun pipeline can consume unchanged.
//
// Why a script instead of a direct playlist.m3u: the director owns speech-run
// concatenation, loudness alignment, track rating-key mapping, speech
// metadata annotations, live segments and asrun. Reimplementing any of that
// here would drift. A dj segment carries `slot: duo:<relative wav path>`;
// auto/voice.js recognizes that prefix and byte-copies the pre-generated clip
// instead of calling Edge/Piper/espeak again at direct time.
//
// Honest failures: a missing/stale manifest throws an actionable error
// instead of quietly airing a normal auto show with the wrong voices.

import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { renderScript } from '../script/format.js';
import { buildTrackQueue } from '../producer/trackSelection/queue.js';

function localDateString(date, timezone) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(date);
}

export function duoManifestPath(showId, date) {
  const tz = config.weather?.timezone ?? 'UTC';
  const dateStr = localDateString(date instanceof Date ? date : new Date(date), tz);
  const dir = path.join(config.dataDir, 'pre-generated', `duo_${showId}_${dateStr}`);
  return {
    dateStr,
    dir,
    file: path.join(dir, `duo_${showId}_${dateStr}.manifest.json`),
  };
}

/**
 * Read a manifest and return its segments sorted by absolute start second.
 * A manifest produced with an empty segment list is treated as missing.
 */
export function readDuoManifest(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`Duo manifest missing: ${file} -- generate it with pre-generate-clips.mjs (duo shows) before directing this show.`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Duo manifest unreadable: ${file} (${err.message})`);
  }
  if (!Array.isArray(manifest.segments) || manifest.segments.length === 0) {
    throw new Error(`Duo manifest has no clips: ${file} -- clips were never generated.`);
  }
  return { manifest, segments: [...manifest.segments].sort((a, b) => a.atSec - b.atSec) };
}

/**
 * Build music segments for the gaps between speech clips. Tracks come from
 * the shared deterministic selection code (same cooldown/repeat rules as
 * every other show) so a duo show burns the same rotation ledger.
 * @returns {Array<Object>} track script segments
 */
async function selectMusic({ id, show, durationMinutes, totalSpeechSec, trackSeconds }) {
  const query = {};
  // trackSelection is a human brief ("pop-rock 80-00, noviji hiti, lokalni
  // izvajalci"), not a machine query; the library selector understands a
  // genre/folder/decade query, so only pass what it can honor. Keep the
  // brief text in debug (and in the show description) for humans.
  if (show.genre) query.genre = show.genre;
  if (show.folder) query.folder = show.folder;
  if (show.decade) query.decade = show.decade;
  // buildTrackQueue requires at least one selection criterion. The duo show
  // brief is deliberately broad (pop-rock + new hits + local artists), so the
  // default is the station's whole web-sourced library folder rather than a
  // narrow genre: a 2-hour daypart needs ~30 tracks, and genre 'pop' alone
  // only leaves ~14 after the 7-day cooldown.
  if (!query.genre && !query.folder && !query.decade) query.folder = show.folder ?? 'web';
  const musicMinutes = Math.max(1, Math.round((durationMinutes * 60 - totalSpeechSec) / 60));
  const result = await buildTrackQueue({
    ...query,
    targetDurationMinutes: Math.min(musicMinutes, durationMinutes),
    repeatWindowDays: show.repeatWindowDays ?? 7,
  });
  if (!result.tracks?.length) {
    throw new Error(`Track selection for duo show "${id}" resolved zero tracks.`);
  }
  const overheadSec = 2; // same short inter-segment breathing room as the auto pipeline
  const tracks = [];
  let budgetSec = trackSeconds;
  let i = 0;
  while (i < result.tracks.length && (budgetSec > overheadSec || tracks.length === 0)) {
    const t = result.tracks[i++];
    // Keep the FULL track object -- the director resolves the playable path
    // from localPath/plexPath in the sidecar tracks.json. Copying only
    // artist/title/ratingKey here yields a script with tracks that cannot be
    // played (toLocalPath(undefined) throws).
    tracks.push({ ...t, type: 'track' });
    budgetSec -= Math.round((t.durationMs ?? 180_000) / 1000) + overheadSec;
  }
  return { tracks, queue: result, musicMinutes };
}

/**
 * Run the duo producer pipeline for one occurrence.
 * @param {Object} opts
 *   - id: show id from station.json (matches config.duoShows.shows[].id)
 *   - date: Date or YYYY-MM-DD
 *   - durationMinutes: scheduled slot length
 * @returns {Promise<{markdown, tracks, debug}>}
 */
export async function runDuoProducerPipeline({ id, date, durationMinutes } = {}) {
  const show = (config.duoShows?.shows ?? []).find((s) => s.id === id) ?? config.duoShows?.shows?.[0];
  if (!show) {
    throw new Error(`No duo show configured for "${id}" (config.duoShows.shows).`);
  }
  const { file, dir, dateStr } = duoManifestPath(show.id, date);
  const { manifest, segments: clips } = readDuoManifest(file);

  // Only clips inside the directed slot's window air today. The manifest may
  // cover a longer daypart (e.g. 06:00-10:00) than the scheduled occurrence
  // (e.g. 06:00-08:00) -- never let a 09:00 line into the 06:00 show.
  const startSec = clips[0].atSec;
  const slotSec = durationMinutes * 60;
  const inSlot = clips.filter((s) => s.atSec - startSec < slotSec);

  const totalSpeechSec = inSlot.reduce((sum, s) => sum + (s.durSec ?? 0), 0);
  const { tracks } = await selectMusic({
    id,
    show,
    durationMinutes,
    totalSpeechSec,
    // Total music time IS the slot minus all speech; the per-gap loop below
    // distributes it. Do not also subtract the last clip's timestamp here.
    trackSeconds: Math.max(slotSec - totalSpeechSec, 0),
  });

  // Interleave: fill each gap before a speech clip with tracks long enough
  // to cover it, then place the clip itself (voice.js resolves the file).
  const scriptSegments = [];
  let trackIdx = 0;
  let cursorSec = 0;
  for (const clip of inSlot) {
    const clipAt = clip.atSec - startSec;
    while (trackIdx < tracks.length && cursorSec + Math.round((tracks[trackIdx].durationMs ?? 180_000) / 1000) <= clipAt) {
      const t = tracks[trackIdx++];
      scriptSegments.push({ type: 'track', artist: t.artist, title: t.title, ratingKey: t.ratingKey });
      cursorSec += Math.round((t.durationMs ?? 180_000) / 1000) + 2;
    }
    const rel = path.join(path.basename(dir), clip.file);
    scriptSegments.push({
      type: 'dj',
      persona: clip.persona,
      body: clip.text,
      slot: `duo:${rel.replace(/\\/g, '/')}`,
      seed: 'duo',
      segment: clip.type === 'banter' ? 'panel' : 'story',
    });
    cursorSec = Math.max(cursorSec, clipAt + (clip.durSec ?? 0));
  }
  // Any remaining tracks after the last speech clip fill the rest of the slot.
  for (; trackIdx < tracks.length; trackIdx++) {
    const t = tracks[trackIdx];
    scriptSegments.push({ type: 'track', artist: t.artist, title: t.title, ratingKey: t.ratingKey });
  }

  const markdown = renderScript({ title: show.title, durationMinutes, segments: scriptSegments });
  return {
    markdown,
    tracks,
    debug: {
      mode: 'duo',
      manifest: file,
      manifestDate: dateStr,
      clips: inSlot.length,
      tracks: tracks.length,
      sourceSegmentCount: manifest.segments.length,
      slotSec,
      generatedAt: new Date().toISOString(),
    },
  };
}
