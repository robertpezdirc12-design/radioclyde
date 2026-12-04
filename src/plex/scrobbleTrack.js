#!/usr/bin/env node
// Invoked once per track start by radio.liq's on_track hook, as a detached
// OS process (Liquidsoap's on_track callback runs in the main streaming
// thread and must stay fast, so it can't make the Plex HTTP call itself --
// see liquidsoap/radio.liq). Fires optimistically at track start rather than
// waiting for playback to complete; that tradeoff is fine here since the
// goal is just keeping Plex's counts/history roughly in sync with what
// airs, not a verified play confirmation.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { createLogger } from '../lib/logger.js';
import { toLocalISOString } from '../lib/time.js';
import { scrobbleTrack } from './scrobble.js';
import { lookupRatingKey } from './ratingKeyIndex.js';
import { readTrackMeta } from '../auto/localLibrary.js';
import { getTrackByRatingKey } from './tracks.js';
import { readNowPlayingState, confirmOccurrenceStart, updateNowPlaying } from '../scheduler/updateNowPlaying.js';
import { recordFillerPlays } from '../scheduler/fillerRotation.js';
import { occurrenceDir } from '../scheduler/scheduleUtil.js';
import { getListenerCount } from '../icecast/listeners.js';
import { pushNowPlaying } from '../broadcast/nowPlayingPush.js';
import { pushTrackWebhook } from '../broadcast/webhooks.js';
import { submitScrobbles } from '../broadcast/scrobble.js';

const log = createLogger('station');
const filePath = process.argv[2];
const djName = process.argv[3]; // director/playlist.js's annotate: "dj" field -- "" for track entries and the jingle

// Real-time counterpart to producer/history.js's played.jsonl: that file is
// written at production time (up to scriptLeadTimeMinutes ahead of air), so
// it can't answer "what's airing right now" for the web page. This fires
// exactly when a track actually starts, so it's the accurate source for
// both now_playing_track.json (src/server/nowPlaying.js) and the web
// history API (src/server/historyApi.js).
// Exported since Paket C2 (Val 22): the aired-entry construction is a
// contract (the replay stamp below), and test/replayOccurrences.test.mjs
// drives it directly with a scratch state file instead of standing up the
// whole per-segment CLI (radio.liq's on_track hook) around it. Importing
// this module from a test is safe: main() no-ops honestly without a
// file-path argv, which radio.liq always passes on the real station.
export function recordNowPlaying(track) {
  const state = readNowPlayingState();
  const entry = {
    ratingKey: track.ratingKey,
    artist: track.artist,
    title: track.title,
    album: track.album,
    art: track.art,
    durationMs: track.durationMs,
    showId: state?.id ?? null,
    playedAt: toLocalISOString(),
    // Paket C2 (Val 22): a materialized replay's occurrence state carries
    // replayOf (updateNowPlaying.loadOccurrence passes it through from the
    // copied context.json) -- stamp the entry so as-run/analytics can tell a
    // repeat from a first air. `undefined` when absent: JSON.stringify drops
    // the key, so a normal entry stays byte-identical to pre-C2. The track
    // genuinely aired either way -- Plex play counts keep counting.
    replay: state?.replayOf ? true : undefined,
  };
  // Atomic tmp-<pid>+rename, same discipline as updateNowPlaying.writeState:
  // the web routes read this file on every /api/now-playing poll, and a torn
  // read there flashes "nothing on air" to listeners. Its readers are
  // tolerant, but the discipline is free -- one small JSON object per swap.
  const nowPlayingTmp = `${config.paths.nowPlayingTrackPath}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(config.paths.nowPlayingTrackPath), { recursive: true });
  fs.writeFileSync(nowPlayingTmp, JSON.stringify(entry));
  fs.renameSync(nowPlayingTmp, config.paths.nowPlayingTrackPath);
  fs.mkdirSync(path.dirname(config.paths.airedHistoryFile), { recursive: true });
  fs.appendFileSync(config.paths.airedHistoryFile, JSON.stringify(entry) + '\n');
}

// DJ speech isn't a "play" (no aired.jsonl entry, no Plex scrobble) -- just
// overwrites now_playing_track.json so the web page can show "<persona>
// talking" instead of freezing on whatever track played last.
function recordDjTalking(persona) {
  // Atomic for the same reason as recordNowPlaying above.
  const tmp = `${config.paths.nowPlayingTrackPath}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(config.paths.nowPlayingTrackPath), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ dj: persona, startedAt: toLocalISOString() }));
  fs.renameSync(tmp, config.paths.nowPlayingTrackPath);
}

// The track that was on air BEFORE this segment started -- the OUTGOING half
// of the external-scrobble transition (broadcast/scrobble.js, SUB/WAVE's
// model: now-playing on the incoming, submit on the outgoing). Must be read
// from now_playing_track.json before anything in this run overwrites it
// (recordDjTalking below for speech, recordNowPlaying for music), which is
// why the caller snapshots it at the very top of main(). Only music entries
// count: a {dj:...} entry means the previous segment was speech, and speech
// is not a scrobblable play. Tolerant by design -- a missing or torn file
// (first track after boot) just means "no outgoing".
//
// Val 35: the returned half now carries durationSec alongside durationMs.
// The wire contract (broadcast/scrobble.js: isEligibleScrobble,
// lastfmTrackParams, listenbrainzTrackMetadata) speaks SECONDS, and the
// recorded entry speaks milliseconds -- until now the outgoing half of every
// transition arrived with "unknown duration", so Last.fm's half-duration
// eligibility branch never engaged for it (the >30 s floor stood in) and the
// submitted entry went out with no duration parameter at all. Same one-line
// mapping the incoming half has always used at the call site below; with it,
// a song cut short by a transition is correctly held back (half not heard)
// and a fully-heard one submits richer metadata.
// Exported (like recordNowPlaying) so the tests drive the real mapping
// against a scratch state file -- see test/scrobble.test.mjs section G.
export function readOutgoingTrack() {
  try {
    const parsed = JSON.parse(fs.readFileSync(config.paths.nowPlayingTrackPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.artist && parsed.title && parsed.playedAt) {
      const durationMs = Number(parsed.durationMs);
      return {
        artist: parsed.artist,
        title: parsed.title,
        album: parsed.album ?? null,
        durationMs: parsed.durationMs,
        durationSec: durationMs > 0 ? durationMs / 1000 : null,
        playedAt: parsed.playedAt,
      };
    }
  } catch {
    // Missing/unreadable/corrupt -- nothing was on air as far as we know.
  }
  return null;
}

// Val 35: the external-scrobble half of a segment start, extracted from
// main()'s tail so the DJ-speech branch can run it too. SUB/WAVE's transition
// model is unchanged -- now-playing on the incoming track, the
// eligibility-gated submit on the outgoing -- but a speech segment is a
// transition whose incoming half is NOT a track: it sends no now-playing
// anywhere (submitScrobbles already skips a metadata-less incoming), while
// its OUTGOING half, the song that ended the instant the DJ started talking,
// still deserves its scrobble. Before Val 35 the speech branch returned
// before the block ever ran, and the {dj:...} state it wrote left the next
// music track with no outgoing page to submit -- every pre-speech song was a
// silent miss (documented in docs/scrobbling.md section 9 as a conscious
// simplification of "one state, one file"; now it is simply submitted, at
// the same moment the song ended, under the same listener gate and the same
// Last.fm eligibility rule). Reuses the listener count the caller already
// fetched for the Plex gate when there is one, and otherwise fetches it
// tolerantly itself -- exactly the re-fetch the inline block used to do.
// Injectable throughout (scrobbleConfig/fetchImpl/logImpl) so the tests drive
// the exact orchestration with zero network; main() passes only what it
// already has. Never throws, and returns null when the whole layer is off
// (default) so both call sites are honest no-ops for existing installs.
export async function submitSegmentScrobbles({
  outgoing = null,
  incoming = null,
  listenerCount = undefined,
  scrobbleConfig = config.scrobble,
  nowMs = Date.now(),
  fetchImpl = fetch,
  logImpl = log,
} = {}) {
  if (!(scrobbleConfig?.lastfm?.enabled || scrobbleConfig?.listenbrainz?.enabled)) {
    return null;
  }
  try {
    let count = listenerCount;
    if (count === undefined) {
      try {
        count = await getListenerCount();
      } catch (err) {
        // Unknown listener count -- submitScrobbles fails closed on it.
        logImpl(`Listener count unavailable for external scrobbling: ${err.message}`);
      }
    }
    return await submitScrobbles({
      outgoing,
      outgoingStartedAt: outgoing?.playedAt ?? null,
      incoming,
      lastfm: scrobbleConfig?.lastfm,
      listenbrainz: scrobbleConfig?.listenbrainz,
      listenerCount: count,
      nowMs,
      fetchImpl,
      log: logImpl,
    });
  } catch (err) {
    // The same belt-and-braces the Plex scrobble above uses: a bug here can
    // never take out this detached process before now-playing metadata and
    // the occurrence confirmation have already been written.
    logImpl(`ERROR scrobbling external: ${err.stack || err.message}`);
    return null;
  }
}

async function main() {
  if (!filePath) {
    log('Called with no file path argument -- skipping.');
    return;
  }

  // Snapshot the outgoing track BEFORE any write in this run overwrites
  // now_playing_track.json (recordDjTalking/recordNowPlaying below) -- the
  // external-scrobble block at the bottom of main() submits it together
  // with this segment's incoming track.
  const outgoing = readOutgoingTrack();

  // Fires on every segment (jingle, speech, track, filler), not just the
  // ones handled below -- confirmOccurrenceStart itself is a no-op past the
  // currently-loaded occurrence's own first segment, see its comment in
  // scheduler/updateNowPlaying.js for why this needs to run here at all.
  confirmOccurrenceStart(filePath);

  // Reactive nudge, not a replacement for scheduler.js's own fixed-interval
  // call -- show_source (radio.liq) is loop=false, so the instant a show's
  // real audio runs out, Liquidsoap falls back to filler on its own, in real
  // time. If nothing swaps the next occurrence's playlist into
  // now_playing.m3u until scheduler.js's next nowPlayingCheckIntervalMinutes
  // tick (shipped configs run 0.1 min = 6 s), a clean back-to-back handoff (no gap in
  // station.json) still audibly plays filler-then-jingle-then-show instead
  // of cutting straight over. Calling this here means the very next segment
  // to start airing -- typically the first filler track, since fallback()
  // picks one up within a second or two of show_source emptying -- catches
  // the transition almost immediately instead of waiting out the poll. Cheap
  // and safe to call on every single segment: for any segment well before
  // the current occurrence's estimatedEndAt (the overwhelming majority),
  // updateNowPlaying() reads two small files and returns immediately.
  // Runs in its own detached process per segment (see this file's header),
  // separate from scheduler.js's daemon process -- both racing to write the
  // same state file/now_playing.m3u is safe here because the function is
  // idempotent (sameOccurrence() early-returns once either has applied the
  // switch) and a redundant duplicate write is harmless, so no cross-process
  // lock is needed for this.
  await updateNowPlaying();

  const ratingKey = lookupRatingKey(filePath);
  if (!ratingKey) {
    if (djName) {
      recordDjTalking(djName);
      log(`DJ speaking: "${djName}".`);
      // Val 35: the song that ended the instant this speech started is the
      // outgoing half of THIS transition -- submit it here, before the
      // return that used to drop it. No now-playing goes out (speech is not
      // a track), the timestamp is still the song's playedAt, and the whole
      // layer stays off by default (config.scrobble.*), so existing installs
      // are byte-identical until they opt in. Like every await in this
      // detached process, this only paces our exit -- playout moved on the
      // moment the segment started.
      await submitSegmentScrobbles({ outgoing, incoming: null });
    } else {
      log(`No known ratingKey for "${filePath}" (jingle or unannotated speech) -- skipping.`);
    }
    return;
  }

  // Show segment or filler? The currently-loaded occurrence's playlist.m3u is
  // the authoritative list of what belongs to the show that is on air -- a
  // segment with a ratingKey that is NOT in it is filler (fallback() picked
  // it up). This is what feeds the filler rotation ledger (scheduler/
  // fillerRotation.js): without it, filler.m3u regenerations kept re-picking
  // the same pool forever (audited 2026-10-24: the reported hourly song
  // repetition). Airing history for show tracks is handled below via
  // recordNowPlaying(); filler needs its own ledger because played.jsonl is
  // intentionally reserved for show plays (see generateFillerPlaylist.js).
  const state = readNowPlayingState();
  let isFiller = true;
  if (state) {
    try {
      const occPlaylistPath = path.join(
        occurrenceDir(state.weekday, state.id, state.date, state.timeKey),
        'playlist.m3u'
      );
      // Occurrence playlists can be large-ish but are read once per aired
      // segment in an already-detached per-segment process -- fine.
      const occPlaylist = fs.readFileSync(occPlaylistPath, 'utf8');
      isFiller = !occPlaylist.includes(filePath);
    } catch {
      // No readable occurrence dir (e.g. state points at a cleaned-up show):
      // treat as filler only if the track's not plausibly part of anything we
      // know -- defaulting to filler keeps the rotation ledger conservative
      // (worst case a show track also lands in the ledger and filler skips it
      // for a day; the show itself is unaffected either way).
      isFiller = true;
    }
  }
  if (isFiller) {
    recordFillerPlays([{ ratingKey }]);
  }

  // scrobbleEnabled only gates the Plex ping -- now-playing/history are
  // local-only and should stay accurate regardless of whether Plex's own
  // view-count is being kept in sync. Optional chain: auto-radio installs
  // have no plex block at all (config.linux.json), and crashing here would
  // take out now-playing metadata + occurrence confirmation for every
  // segment, not just the Plex ping.
  // Fetched once here for the Plex gate and reused verbatim by the
  // external-scrobble block below, so Icecast is not asked twice per track.
  // Stays undefined when this whole block is skipped (no Plex configured) or
  // the fetch threw -- the scrobble block re-fetches tolerantly on its own.
  let listenerCount;
  if (config.plex?.scrobbleEnabled !== false && config.plex?.baseUrl) {
    try {
      listenerCount = await getListenerCount();
      if (listenerCount > 0) {
        await scrobbleTrack(ratingKey);
        log(`Scrobbled ratingKey ${ratingKey} ("${filePath}").`);
      } else {
        log(`No active Icecast listeners -- skipping Plex scrobble for ratingKey ${ratingKey}.`);
      }
    } catch (err) {
      log(`Plex scrobble skipped for ratingKey ${ratingKey}: ${err.message}`);
    }
  }

  // Plex is optional (config.plex.baseUrl is empty on a local-library install).
 // getTrackByRatingKey() resolves through Plex's own REST API, so on such a
 // station it threw on EVERY segment ("Failed to parse URL from /library/meta"),
 // which aborted this function before recordNowPlaying() below and left
 // now_playing_track.json permanently missing: the listener page said nothing was
 // airing while filler played, and station.log filled with tens of thousands of
 // identical errors. Local tags are the source of truth here, so fall back to
 // them rather than losing the segment.
 let track = null;
 try {
 track = await getTrackByRatingKey(ratingKey);
 } catch (err) {
 if (config.plex?.baseUrl) {
 log(`Plex metadata unavailable for ratingKey ${ratingKey} (${err.message}) -- using local tags.`);
 }
 }
 if (!track) {
 const local = await readTrackMeta(filePath);
 if (local) track = { ratingKey, ...local, art: null };
 }
 recordNowPlaying(
 track ?? {
 ratingKey,
 artist: 'Unknown Artist',
 title: path.basename(filePath),
 album: null,
 art: null,
 durationMs: null,
 }
 );

  // External scrobbling -- Last.fm + ListenBrainz (broadcast/scrobble.js,
  // docs/scrobbling.md), SUB/WAVE's transition model: now-playing goes out
  // for the INCOMING track (this one), and the eligibility-gated SUBMIT for
  // the OUTGOING track (snapshotted at the top of main(), before
  // recordNowPlaying overwrote it) is stamped with the outgoing's playedAt --
  // the moment it STARTED, which is exactly Last.fm's timestamp contract, so
  // submitting at the NEXT track's start is correct, not late. Off by
  // default (config.scrobble.*, every flag false), so this call is a no-op
  // for existing installs; submitSegmentScrobbles never throws and reuses
  // the listener count the Plex gate above already fetched (refetching
  // tolerantly only when it could not), and like every await in this
  // detached process it only paces our exit.
  await submitSegmentScrobbles({
    outgoing,
    incoming: track
      ? {
          title: track.title,
          artist: track.artist,
          album: track.album ?? null,
          durationSec: Number(track.durationMs) > 0 ? track.durationMs / 1000 : null,
        }
      : null,
    listenerCount,
  });

  // External now-playing metadata (TuneIn AIR + Discord webhook) -- both are
  // config-gated no-ops by default and pushNowPlaying itself never throws
  // (every channel failure is caught inside and returned as a result object).
  // The await only paces this detached process's exit; a dead webhook can
  // never delay playout, because Liquidsoap moved on the moment the segment
  // started. TuneIn hears every aired track (filler included -- it displays
  // what is actually playing); Discord hears only curated show tracks, so
  // the community channel isn't spammed by the filler rotation itself.
  await pushNowPlaying({ track, isFiller });

  // Generic owner-configured webhooks (config.broadcast.webhooks). Separate
  // from the two fixed integrations above so their pinned call counts stay
  // untouched; like them it never throws, so a dead endpoint cannot fail
  // this scrobble process.
  await pushTrackWebhook(track, { isFiller });
}

main().catch((err) => {
  log(`ERROR scrobbling "${filePath}": ${err.stack || err.message}`);
  process.exitCode = 1;
});
