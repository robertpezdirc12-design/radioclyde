#!/usr/bin/env node
// Decides which show should be loaded into Liquidsoap's now_playing.m3u.
// Schedule startTime picks WHICH occurrence is next up, but never cuts the
// currently-loaded one off early: a show is allowed to run past its
// scheduled slot (DJ speech + track lengths make the real runtime only an
// estimate at schedule time) and finish before the next occurrence takes
// over. This is tracked via a small persisted state file (surviving a
// scheduler restart) recording which occurrence is currently loaded and its
// real, directed duration (context.json's durationSeconds, from
// director/index.js's ffprobe pass) -- not station.json's durationMinutes.
// Once that occurrence has run its course, whatever radio.liq already does
// when show_source's playlist (loop=false) empties out -- fall back to
// filler -- takes over on its own; nothing here needs to force that.
//
// Once a show's real runtime has elapsed, the NEXT occurrence to load is
// whatever comes after it in station.json's ordered lineup (scheduleUtil's
// nextOccurrence), not "whatever the wall clock says is due now"
// (mostRecentOccurrence) -- that wall-clock re-derivation is what let filler
// creep in on every clean back-to-back transition: a show's directed runtime
// only ever approximates its nominal slot, so it essentially never finishes
// exactly on the slot boundary, and re-asking "what's the latest show whose
// scheduled start has already passed" kept returning the *same* show that
// just finished until the clock caught up to the next slot's official start.
// mostRecentOccurrence is still used to (re)synchronize to wall-clock: on
// first-ever startup (no state yet) and after a long outage (state's
// estimatedEndAt is stale by more than maxCatchUpMinutes) -- otherwise a
// multi-hour scheduler outage would resume by racing sequentially through
// every show missed instead of picking up wherever real time now is.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from '../config/index.js';
import { createLogger } from '../lib/logger.js';
import * as scheduleUtil from './scheduleUtil.js';

const log = createLogger('station');

export function readNowPlayingState() {
  try {
    return JSON.parse(fs.readFileSync(config.paths.nowPlayingStatePath, 'utf8'));
  } catch {
    return null; // no prior state (first run ever, or state file missing) -- treat as nothing loaded
  }
}

// Atomic tmp-<pid>+rename: THREE processes read this state (the scheduler
// tick, every detached scrobbleTrack, the studio Force Next route) while any
// of them can be writing it -- a torn read parses as null state, which
// updateNowPlaying treats as "resynchronize to wall-clock" and rewrites
// now_playing.m3u mid-show, replaying the current show from track 1 (audible).
// The rename makes every reader see either the whole old state or the whole
// new one, never a partial file.
function writeState(state) {
  const tmp = `${config.paths.nowPlayingStatePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, config.paths.nowPlayingStatePath);
}

// now_playing.m3u is WATCHED by Liquidsoap (reload_mode="watch") -- a plain
// writeFileSync lets a reader catch the file half-written. tmp+rename makes
// the swap atomic, same discipline stationWriter.js/autocue.js already apply
// to every other watched/read-shared file (the emergency bed covers a
// mid-write tear, but never creating one is better than covering one).
function writeNowPlayingPlaylist(content) {
  const tmp = `${config.paths.nowPlayingPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, config.paths.nowPlayingPath);
}

// estimatedEndAt is set below (in updateNowPlaying) as "now, at the tick that
// decided to switch" + durationSeconds -- but Liquidsoap can't actually start
// this occurrence's audio until whatever's still playing from the PREVIOUS
// occurrence's now_playing.m3u finishes its current file (reload discards
// only the not-yet-started remainder of the old list, never interrupts a
// file mid-decode -- confirmed live 2026-07-29: an already-queued sign-off
// clip got silently dropped this way). That hand-off delay is real audio time
// this occurrence never gets credited for, so estimatedEndAt was consistently
// a bit short -- just enough to eat the final segment (almost always the
// show's own sign-off, since it's last and short) on every single
// transition. Fixed by re-anchoring estimatedEndAt to this occurrence's own
// confirmed real start (scrobbleTrack.js calling this the moment its first
// segment's on_metadata actually fires) instead of trusting the tick-time
// guess. `confirmed` gates it to fire once per occurrence -- both to skip the
// playlist.m3u read on every other segment, and so a track that happens to
// repeat later in the same show's segment list can't be mistaken for the
// first one again.
export function confirmOccurrenceStart(filePath) {
  const state = readNowPlayingState();
  if (!state || state.confirmed) return;

  const occDir = scheduleUtil.occurrenceDir(state.weekday, state.id, state.date, state.timeKey);
  let firstLine;
  try {
    firstLine = fs.readFileSync(path.join(occDir, 'playlist.m3u'), 'utf8').split('\n')[0];
  } catch {
    return; // occurrence's own playlist missing -- shouldn't happen once loaded, leave state as-is
  }
  // Playlist lines are either a bare path or annotate:key="val",...:path --
  // the path itself never contains a colon on this system, so the last colon
  // in the line is always the separator, regardless of colons inside an
  // annotate value (e.g. a title containing "Some: Thing").
  const firstRealPath = firstLine.slice(firstLine.lastIndexOf(':') + 1);
  if (firstRealPath !== filePath) return; // some other (non-first) segment of this occurrence, or filler -- nothing to correct

  // Torn/corrupt context.json must not crash this DETACHED process before it
  // gets to its ledger/now-playing work (this runs from radio.liq's
  // on_metadata hook) -- a failed re-anchor just leaves the provisional
  // estimatedEndAt in place, which the 6 s poll corrects on its next pass.
  let durationSeconds;
  try {
    ({ durationSeconds } = JSON.parse(fs.readFileSync(path.join(occDir, 'context.json'), 'utf8')));
  } catch {
    return;
  }
  if (!Number.isFinite(durationSeconds)) return;
  writeState({ ...state, estimatedEndAt: Date.now() + durationSeconds * 1000, confirmed: true });
}

function sameOccurrence(state, weekday, id, date, timeKey) {
  return !!state && state.weekday === weekday && state.id === id && state.date === date && state.timeKey === timeKey;
}

function currentShowEntry(schedule, state) {
  // Paket C1 (Val 22): resolve through the date's EFFECTIVE lineup -- on an
  // override date the loaded occurrence's identity (state.date) lives in
  // schedule.dates, not the weekday template. A weekday lookup would miss,
  // currentShow would go null, and the resync path below would swap the
  // TEMPLATE show in mid-holiday -- the single most dangerous consumer to
  // leave date-blind.
  const dayShows = scheduleUtil.effectiveDayLineup(schedule, scheduleUtil.loadDateOverrides(), state.date);
  return dayShows.find(
    (s) => s.id === state.id && scheduleUtil.timeKey(s.startTime) === state.timeKey
  );
}

function isDirected(weekday, id, date, timeKey) {
  const occDir = scheduleUtil.occurrenceDir(weekday, id, date, timeKey);
  return (
    fs.existsSync(path.join(occDir, 'playlist.m3u')) && fs.existsSync(path.join(occDir, 'context.json'))
  );
}

// Writes now_playing.m3u + now_playing_state.json for a directed occurrence.
// Returns false if it isn't directed yet (caller decides whether that's a
// silent no-op or an error). Shared by the scheduler tick and Force Next.
function loadOccurrence({ show, weekday, date, timeKey }, now) {
  const occDir = scheduleUtil.occurrenceDir(weekday, show.id, date, timeKey);
  const playlistPath = path.join(occDir, 'playlist.m3u');
  const contextPath = path.join(occDir, 'context.json');
  if (!fs.existsSync(playlistPath) || !fs.existsSync(contextPath)) return false;

  // Tolerant read, matching confirmOccurrenceStart's own: a corrupted
  // context.json used to throw out of this 6 s tick on EVERY pass (the
  // station sits on filler until someone deletes the occurrence dir by
  // hand); an unparseable context just means "not safely loadable" -- the
  // same false the missing-file check above returns.
  let durationSeconds, replayOf;
  try {
    ({ durationSeconds, replayOf } = JSON.parse(fs.readFileSync(contextPath, 'utf8')));
  } catch {
    return false;
  }
  // now_playing.m3u carries the occurrence's actual segment list directly
  // (not a pointer to the other file) -- Liquidsoap's playlist parser treats
  // every line as a media request, so nesting an m3u reference wouldn't
  // resolve. Atomic tmp+rename: Liquidsoap watches this file.
  writeNowPlayingPlaylist(fs.readFileSync(playlistPath, 'utf8'));
  writeState({
    weekday,
    id: show.id,
    date,
    timeKey,
    // Provisional -- confirmOccurrenceStart corrects this once the occurrence's
    // first segment is confirmed actually airing (see its own comment above).
    estimatedEndAt: now.getTime() + (durationSeconds ?? (show.durationMinutes ?? 60) * 60) * 1000,
    confirmed: false,
    // Paket C2 (Val 22): a materialized replay occurrence's context.json
    // carries replayOf ({ date, timeKey } of the SOURCE episode) -- passthrough
    // so the scrobble hook can stamp aired.jsonl entries with replay: true
    // without re-deriving anything. Additive: normal occurrences have no
    // replayOf and their state stays exactly the shape it always was.
    ...(replayOf ? { replayOf } : {}),
  });
  log(`Now playing: "${show.id}" (${weekday} ${timeKey}) -> ${playlistPath}`);
  return true;
}

export async function updateNowPlaying() {
  const schedule = scheduleUtil.loadSchedule();
  const now = new Date();
  const state = readNowPlayingState();

  // Currently-loaded occurrence's real (directed) runtime hasn't elapsed yet
  // -- let it keep playing even if a later occurrence's scheduled startTime
  // has already arrived.
  if (state && now.getTime() < state.estimatedEndAt) return;

  const maxCatchUpMs = (config.schedule?.maxCatchUpMinutes ?? 10) * 60 * 1000;
  const staleState = state && now.getTime() - state.estimatedEndAt > maxCatchUpMs;
  const currentShow = state && !staleState ? currentShowEntry(schedule, state) : null;

  let occurrence;
  if (currentShow) {
    const next = scheduleUtil.nextOccurrence(schedule, {
      show: currentShow,
      weekday: state.weekday,
      date: state.date,
      timeKey: state.timeKey,
    });
    if (!next) return; // nothing programmed anywhere in the lineup -- leave whatever's loaded, filler covers it
    if (next.hasGap && now.getTime() < next.nextStart) return; // a real, on-paper gap -- filler fills it until next's own scheduled start
    occurrence = next;
  } else {
    // First run ever, or the scheduler was down long enough that resuming
    // sequentially from `state` would just race through everything missed --
    // resynchronize to whatever wall-clock says is airing right now instead.
    occurrence = scheduleUtil.mostRecentOccurrence(schedule, now);
  }
  if (!occurrence) return; // nothing has started yet today (or yesterday) -- leave now_playing.m3u alone

  const { show, weekday, date, timeKey } = occurrence;
  if (sameOccurrence(state, weekday, show.id, date, timeKey)) return; // already the one loaded -- nothing to do
  loadOccurrence(occurrence, now); // false: due on, but not directed yet -- leave current show playing
}

// Studio admin's Force Next Show control. Picks the next directed occurrence
// in the lineup (skipping any that haven't been produced yet), loads it into
// now_playing.m3u, and returns the new state. Does NOT itself interrupt
// Liquidsoap -- the studio route has to skip the currently-decoding file
// after this returns, because a playlist reload only discards the not-yet-
// started remainder and would otherwise wait out the current track.
export async function forceNextOccurrence() {
  const schedule = scheduleUtil.loadSchedule();
  const now = new Date();
  const state = readNowPlayingState();
  const currentShow = state ? currentShowEntry(schedule, state) : null;

  const candidates = [];
  if (currentShow) {
    let cursor = {
      show: currentShow,
      weekday: state.weekday,
      date: state.date,
      timeKey: state.timeKey,
    };
    for (let i = 0; i < 40; i++) {
      const next = scheduleUtil.nextOccurrence(schedule, cursor);
      if (!next) break;
      candidates.push(next);
      cursor = next;
    }
  } else {
    candidates.push(...scheduleUtil.nextOccurrences(schedule, now, 40));
  }

  for (const occ of candidates) {
    if (state && sameOccurrence(state, occ.weekday, occ.show.id, occ.date, occ.timeKey)) continue;
    if (!isDirected(occ.weekday, occ.show.id, occ.date, occ.timeKey)) continue;
    if (loadOccurrence(occ, now)) return readNowPlayingState();
  }
  throw new Error(
    'No directed show is ready to switch to — the next scheduled shows have not been produced yet.'
  );
}

async function main() {
  await updateNowPlaying();
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    log(`ERROR: ${err.stack || err.message}`);
    process.exitCode = 1;
  });
}
