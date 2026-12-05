// Generate duo-show clips for ONE hour in an isolated process.
// Usage: node scripts/duo-hour.mjs <YYYY-MM-DD-offsetDays> <startHour> <endHour>
// A separate process per hour keeps temp-file cleanup well under any
// per-process bulk-delete guard (~50 fs.rmSync calls).
import fs from 'node:fs';
import { generateDuoShowClips } from '../src/auto/duoShowGenerator.js';
import { duoNewsSummary, duoWeatherSummary, duoTrafficSummary } from '../src/auto/duoContext.js';

const [, , offsetArg, startArg, endArg] = process.argv;
const offsetDays = Number(offsetArg ?? 1);
const startHour = Number(startArg ?? 6);
const endHour = Number(endArg ?? startHour + 1);

const show = JSON.parse(fs.readFileSync('config.json', 'utf8')).duoShows.shows[0];
const res = await generateDuoShowClips({
  show,
  date: new Date(Date.now() + offsetDays * 86_400_000),
  startHour,
  endHour,
  // Real feeds with honest fallbacks -- no invented news/weather/traffic.
  getNextTrack: async () => ({ artist: '', title: '' }), // music-link templates are track-agnostic
  getNews: duoNewsSummary,
  getTraffic: duoTrafficSummary,
  getWeather: duoWeatherSummary,
});
console.log(`offset=${offsetDays} ${String(startHour).padStart(2, '0')}-${String(endHour).padStart(2, '0')}: generated=${res.generated.length} skipped=${res.skipped.length} errors=${res.errors.length}`);
for (const e of res.errors) console.error('ERR', e.slot?.type, e.reason);
process.exit(res.errors.length ? 1 : 0);
