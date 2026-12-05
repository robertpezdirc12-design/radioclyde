// Studio Diagnostics (issue #2 section B.6: readable logs and actionable
// errors for playback, schedule execution, stream connectivity, metadata,
// and script failures) + the Live overview data (B.1: stream/service status,
// current track, schedule block, recent errors, last successful metadata
// update). One endpoint, every number measured -- see diagnosticsUtil.js for
// the honest-failure rules.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config/index.js';
import { recentErrors } from '../lib/errorRing.js';
import { composeNowPlaying } from './nowPlaying.js';
import { getUpcomingShows } from './upcoming.js';
import {
  loadDowntime,
  loadSchedule,
  mostRecentOccurrence,
  nextOccurrences,
  weekdayKey,
} from '../scheduler/scheduleUtil.js';
import { playlistStats, tailFile, repeatOffenders, probeIcecast } from './diagnosticsUtil.js';
import { readAiredEntries } from './historyApi.js';
import { inventoryThresholds, inventoryForOccurrence } from './inventoryUtil.js';
import { deadAirSummary } from '../deadair/ledger.js';

const LOG_FILES = ['web.log', 'station.log', 'scheduler.log'];

export function registerStudioDiagnosticsApi(fastify) {
  fastify.get('/api/diagnostics', async () => {
    const mem = process.memoryUsage();

    const logs = {};
    for (const name of LOG_FILES) {
      const lines = tailFile(path.join(config.paths.logsDir, name), 40);
      if (lines.length) logs[name] = lines;
    }

    // Which schedule entry the template says is on air right now -- next to
    // what actually aired (nowPlaying), so a mismatch is visible instead of
    // hidden.
    const now = new Date();
    const templateCurrent = mostRecentOccurrence(loadSchedule(), now);

    const icecast = await probeIcecast(
      `http://${config.icecast.sourceHost}:${config.icecast.port}`
    );

    return {
      generatedAt: now.toISOString(),
      process: {
        pid: process.pid,
        nodeVersion: process.version,
        uptimeSec: Math.round(process.uptime()),
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        platform: `${os.platform()} ${os.arch()}`,
      },
      station: {
        name: config.autoRadio?.stationName ?? null,
        timezone: config.weather?.timezone ?? null,
        nowPlaying: composeNowPlaying(),
        templateCurrent: templateCurrent
          ? { id: templateCurrent.show.id, weekday: templateCurrent.weekday, startTime: templateCurrent.show.startTime }
          : null,
        downtime: loadDowntime(),
        playlists: {
          nowPlaying: playlistStats(config.paths.nowPlayingPath),
          filler: playlistStats(config.paths.fillerPath),
        },
        lastMetadataUpdate: playlistStats(config.paths.nowPlayingTrackPath).mtime,
      },
      // Duo-host shows (Val 35): what's configured and whether a clip batch
      // for today/tomorrow exists in data/pre-generated/duo_<id>_<date>/.
      duoShows: {
        enabled: Boolean(config.duoShows?.enabled),
        shows: (config.duoShows?.shows ?? []).map((s) => ({
          id: s.id,
          title: s.title,
          anchor: s.duoFormat?.anchor ?? null,
          cohost: s.duoFormat?.cohost ?? null,
          banterWindows: (s.duoFormat?.banterWindows ?? []).map((w) => ({
            atMinutes: w.atMinutes ?? [],
            prompt: w.prompt ?? null,
          })),
        })),
        manifests: (config.duoShows?.shows ?? []).flatMap((s) => {
          const base = path.join(config.dataDir, 'pre-generated');
          return [0, 1].map((offset) => {
            const d = new Date(Date.now() + offset * 86_400_000);
            const tz = config.weather?.timezone ?? 'UTC';
            const dateStr = new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(d);
            const file = path.join(base, `duo_${s.id}_${dateStr}`, `duo_${s.id}_${dateStr}.manifest.json`);
            let ok = false;
            let segments = null;
            try {
              segments = JSON.parse(fs.readFileSync(file, 'utf8')).segments?.length ?? null;
              ok = Number.isInteger(segments);
            } catch { ok = false; }
            return { showId: s.id, date: dateStr, ready: ok, segments };
          });
        }),
      },
      stream: { icecast, mount: config.icecast.mount, publicPort: config.web.port },
      scheduler: { upcoming: getUpcomingShows(5) },
      // Min-inventory readiness for the upcoming slots (P2 #7, WRIT-FM's
      // health metric): per occurrence -- script exists? parses? meets the
      // speech/track minimums? "ready" is the operator's one-glance answer
      // to "vsebina pripravljena za naslednji slot", every miss spelled out.
      inventory: {
        thresholds: inventoryThresholds(),
        upcoming: nextOccurrences(loadSchedule(), now, 5).map((occ) => ({
          id: occ.show.id,
          weekday: occ.weekday,
          date: occ.date,
          startTime: occ.show.startTime,
          ...inventoryForOccurrence({
            id: occ.show.id,
            weekday: occ.weekday,
            date: occ.date,
            durationMinutes: occ.show.durationMinutes,
          }),
        })),
      },
      repeats: {
        windowHours: config.filler?.rotationWindowHours ?? 24,
        offenders: repeatOffenders(readAiredEntries(), config.filler?.rotationWindowHours ?? 24),
      },
      // Dead-air guard report card (P2 #9): what the blank.detect observers
      // in radio.liq recorded. A closed program episode means the strip
      // guard caught silent program audio and the emergency bed covered it;
      // an air episode means even the emergency bed failed -- total dead
      // air. ongoing is what is happening RIGHT NOW (null when nothing is).
      deadAir: deadAirSummary(),
      errors: recentErrors(20),
      logs,
    };
  });
}
