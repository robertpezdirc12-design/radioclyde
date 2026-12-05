// Duo Show Generator -- template-based (Val 28 contract: samo skripte brez AI
// modelov). Walks the duo format clock (auto/formatClock.js) and renders every
// spoken line from literal Slovenian template pools (duoPrompts.json, deep-
// overridable via config.duoShows.templates). Banter/feature variants carry
// TURN LISTS ({ turns: [{ p: 'anchor', t: '...' }, { p: 'cohost', t: '...' }] })
// so two distinct personas actually alternate on air -- the "dva voditelja,
// ki se hecata" effect -- instead of one voice reading a monologue.
// TTS goes through the SHARED no-model voice layer (auto/voice.js
// synthesizeNoModelSpeech): edge/piper/espeak per voiceMode(), per-persona
// voice from config.autoRadio.voice.personas (marko -> Rok, anja -> Petra).
// Deterministic like the rest of the station: FNV-1a seeds over
// [showId, date, hour, slotType, turnIndex] pick the same variant and the
// same take every time the plan is rebuilt for a day.
// Output: <outputDir>/duo_<showId>_<date>/<NNN>_<type>_<persona>.wav
//         + duo_<showId>_<date>.manifest.json (segment list for the
//         director/liquidsoap to schedule against the format clock).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config/index.js';
import { buildDayPlan } from './formatClock.js';
import { synthesizeNoModelSpeech } from './voice.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TEMPLATES_PATH = path.join(__dirname, '..', '..', 'duoPrompts.json');

// Same FNV-1a as auto/templates.js and auto/voice.js -- one hash, one
// deterministic station.
function hash(seed) {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Template pools load order: config.duoShows.templates (inline override)
// REPLACES the slot it names; slots it leaves untouched fall through to the
// shipped duoPrompts.json defaults -- the same author contract as
// autoRadio.templates over auto/templates.js DEFAULT_TEMPLATES.
let defaultDuoTemplates = null;
function loadDuoTemplates() {
  const defaults = readDefaultTemplates();
  const inline = config.duoShows?.templates;
  if (!inline || typeof inline !== 'object') return defaults;
  // Only NON-EMPTY pools replace a slot -- config.example.json ships empty
  // arrays as "keep the duoPrompts.json default" placeholders.
  const merged = { ...defaults };
  for (const [k, v] of Object.entries(inline)) {
    if (Array.isArray(v) && v.length > 0) merged[k] = v;
  }
  return merged;
}

function readDefaultTemplates() {
  if (defaultDuoTemplates) return defaultDuoTemplates;
  try {
    defaultDuoTemplates = JSON.parse(fs.readFileSync(DEFAULT_TEMPLATES_PATH, 'utf8'));
  } catch (err) {
    defaultDuoTemplates = {};
  }
  return defaultDuoTemplates;
}

// {key} placeholder substitution -- blanks keep the sentence shape honest
// (the same substitute() rule as auto/templates.js: an empty value must not
// leave a dangling "iz albuma ." hole).
function substitute(template, values) {
  return template.replace(/\{(\w+)\}/g, (whole, key) => {
    const v = values[key];
    return v == null || v === '' ? '' : String(v);
  });
}

// Values a slot's templates can reference. Station/time/date mirror
// auto/templates.js currentValues(); per-slot extras come from the injectable
// context getters (getNews/getTraffic/getWeather/getNextTrack).
function valuesFor(slot, ctx) {
  const base = {
    station: ctx.station,
    time: ctx.time,
    date: ctx.dateStr,
    anchor: capName(ctx.anchorName),
    cohost: capName(ctx.cohostName),
  };
  switch (slot.type) {
    case 'id-news':
      return { ...base, news: ctx.newsSummary ?? '', nextHour: String((slot.hour + 1) % 24), nextShow: ctx.nextShow ?? '' };
    case 'traffic':
      return { ...base, traffic: ctx.trafficSummary ?? '' };
    case 'weather':
      return { ...base, weather: ctx.weatherSummary ?? '' };
    case 'music-link':
      return { ...base, artist: ctx.artist ?? '', title: ctx.title ?? '' };
    case 'banter':
    case 'feature':
      return { ...base, topic: ctx.topicOfDay ?? '', artist: ctx.artist ?? '', title: ctx.title ?? '' };
    case 'tease':
      return { ...base, nextHour: String(slot.meta?.nextHour ?? ''), nextShow: ctx.nextShow ?? '' };
    default:
      return base;
  }
}

// Resolve a turn's persona name. 'anchor'/'cohost' map through the show's
// duoFormat; anything else is treated as a literal persona key in
// config.autoRadio.voice.personas.
function personaFor(turnP, show) {
  if (turnP === 'anchor') return show.duoFormat.anchor;
  if (turnP === 'cohost') return show.duoFormat.cohost;
  return turnP;
}

// Persona keys in config are lowercase slugs ('marko', 'anja') -- spoken text
// wants names, so capitalize the first letter ("anja trdi" -> "Anja trdi").
function capName(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function safeFilePart(s) {
  return String(s).replace(/[^\w.-]+/g, '_');
}

/**
 * Generate all speech clips for a duo show on a given date.
 * Pure-ish: side effects (context fetch, TTS, file writes) are injectable.
 * @param {Object} opts
 *   - show: duoShow schema (config.duoShows.shows[])
 *   - date: Date (default: tomorrow)
 *   - startHour, endHour: daypart range (default 6..10)
 *   - getNextTrack: async (hour, index) => { artist, title }
 *   - getNews / getTraffic / getWeather: async (hour) => summary string
 *   - nextShow: string title of the show following this daypart
 *   - synthesize: async ({ persona, slot, text, outPath, seed }) => truthy
 *     (default: shared synthesizeNoModelSpeech -- same voice pipeline the
 *     rest of the station uses, so edge/piper/espeak/clips all work and
 *     per-persona voices come from config.autoRadio.voice.personas)
 *   - templates: inline template pools override (tests / one-off runs);
 *     default resolves via config.duoShows.templates -> duoPrompts.json
 *   - outputDir: base output directory (default: config.dataDir/pre-generated)
 * @returns {Object} { showId, dateStr, generated: [], skipped: [], errors: [], manifestPath }
 */
export async function generateDuoShowClips({
  show,
  date = new Date(Date.now() + 86_400_000), // tomorrow by default
  startHour = 6,
  endHour = 10,
  getNextTrack = async () => ({ artist: '', title: '' }),
  getNews = async () => '',
  getTraffic = async () => '',
  getWeather = async () => '',
  nextShow = '',
  synthesize = ({ persona, slot, text, outPath, seed }) =>
    synthesizeNoModelSpeech({ persona, slot, text, outPath, seed }),
  templates = null,
  outputDir = path.join(config.dataDir, 'pre-generated'),
} = {}) {
  const results = {
    showId: show.id,
    dateStr: '',
    generated: [],
    skipped: [],
    errors: [],
    manifestPath: null,
  };
  const templatesPools = templates ?? loadDuoTemplates();
  const tz = config.weather?.timezone ?? 'UTC';
  // Local-date string in the station's timezone (not UTCISOString, which is
  // off by hours for SI evenings).
  const dateStr = new Intl.DateTimeFormat('sv-SE', { timeZone: tz })
    .format(date);
  results.dateStr = dateStr;
  const anchorName = show.duoFormat.anchor;
  const cohostName = show.duoFormat.cohost;
  const station = config.autoRadio?.stationName ?? 'Radio Markec';

  const showDir = path.join(outputDir, `duo_${safeFilePart(show.id)}_${dateStr}`);
  fs.mkdirSync(showDir, { recursive: true });

  const plan = buildDayPlan(show, startHour, endHour);

  // Pre-fetch per-hour context once (each getter may hit a slow API).
  const hourContext = {};
  for (let h = startHour; h < endHour; h += 1) {
    hourContext[h] = {
      newsSummary: await getNews(h),
      trafficSummary: await getTraffic(h),
      weatherSummary: await getWeather(h),
    };
  }

  let musicIndex = 0;
  // Per-hour sequence counter: filenames encode the HOUR (h06_000_...), so
  // per-hour generation runs (scripts/duo-hour.mjs) are idempotent and can
  // never overwrite another hour's clips (a global seq would restart at 000
  // in every process and collide).
  const hourSeq = {};

  for (const slot of plan) {
    // Music slots carry no speech -- the playout layer fills them with tracks.
    if (!slot.prompt || slot.role === 'system') continue;

    const pool = templatesPools[slot.prompt];
    if (!Array.isArray(pool) || pool.length === 0) {
      results.errors.push({ slot, reason: `no template pool for "${slot.prompt}"` });
      continue;
    }

    // Music-link needs a track up front (it names {artist}/{title}).
    const ctx = {
      station,
      time: slot.hourLabel,
      dateStr,
      anchorName,
      cohostName,
      nextShow,
      ...hourContext[slot.hour],
    };
    if (slot.type === 'music-link' || slot.type === 'banter') {
      if (slot.type === 'music-link' || JSON.stringify(pool).includes('{artist}')) {
        const track = await getNextTrack(slot.hour, musicIndex);
        ctx.artist = track.artist;
        ctx.title = track.title;
        if (slot.type === 'music-link') musicIndex += 1;
      }
    }

    const values = valuesFor(slot, ctx);
    const variant = pool[hash(`${show.id}|${dateStr}|${slot.hour}|${slot.type}`) % pool.length];
    const turns = Array.isArray(variant?.turns) ? variant.turns : [variant];

    for (let t = 0; t < turns.length; t += 1) {
      const turn = turns[t];
      if (!turn?.t) {
        results.errors.push({ slot, reason: `turn ${t} has no text` });
        continue;
      }
      const persona = personaFor(turn.p, show);
      const text = substitute(turn.t, values);
      if (!text.trim()) {
        results.skipped.push({ slot, turn: t, reason: 'rendered text empty (missing values)' });
        continue;
      }
      const seqN = (hourSeq[slot.hour] ??= -1) + 1;
      hourSeq[slot.hour] = seqN;
      const file = `h${String(slot.hour).padStart(2, '0')}_${String(seqN).padStart(3, '0')}_${safeFilePart(slot.type)}_${safeFilePart(persona)}.wav`;
      const outPath = path.join(showDir, file);
      const seed = `${show.id}|${dateStr}|${slot.hour}|${slot.type}|${t}`;
      try {
        // NOTE: 'duo-gen:' is deliberately NOT 'duo:'. voice.js resolves
        // 'duo:<path>' to an already-prepared clip at DIRECT time; using
        // that prefix during generation would try to copy a clip that does
        // not exist yet (the generator is the one producing it).
        const ok = await synthesize({ persona, slot: `duo-gen:${slot.type}`, text, outPath, seed });
        if (!ok) {
          results.skipped.push({ slot, turn: t, file, reason: 'voice layer produced no audio (mode/fallback)' });
          continue;
        }
        results.generated.push({
          file,
          path: outPath,
          persona,
          type: slot.type,
          prompt: slot.prompt,
          role: slot.role,
          hour: slot.hour,
          atSec: slot.absSec,
          durSec: slot.durSec,
          text,
          seed,
        });
      } catch (err) {
        results.errors.push({ slot, turn: t, reason: err.message });
      }
    }
  }

  // Manifest for the director/liquidsoap: the full daypart schedule with the
  // exact clip file, persona and absolute start second per segment.
  const manifest = {
    showId: show.id,
    title: show.title,
    date: dateStr,
    startHour,
    endHour,
    anchor: anchorName,
    cohost: cohostName,
    generatedAt: new Date().toISOString(),
    segments: results.generated.map((g) => ({
      file: g.file,
      persona: g.persona,
      type: g.type,
      atSec: g.atSec,
      durSec: g.durSec,
      text: g.text,
    })),
  };
  results.manifestPath = path.join(showDir, `duo_${safeFilePart(show.id)}_${dateStr}.manifest.json`);
  fs.writeFileSync(results.manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  return results;
}

/**
 * CLI entry: node --input-type=module -e "import {main} from './src/auto/duoShowGenerator.js'; main()"
 * (pre-generate-clips.mjs is the normal driver -- this main() is for ad-hoc runs.)
 */
export async function main() {
  const show = config.duoShows?.shows?.[0];
  if (!show) {
    console.error('No duo show configured (config.duoShows.shows[0])');
    process.exit(1);
  }
  const res = await generateDuoShowClips({ show });
  console.log(`Generated: ${res.generated.length}, skipped: ${res.skipped.length}, errors: ${res.errors.length}`);
  console.log(`Manifest: ${res.manifestPath}`);
  for (const g of res.generated) console.log('  ✓', g.file, `-> ${g.persona}`);
  for (const s of res.skipped) console.warn('  -', s.reason);
  for (const e of res.errors) console.error('  ✗', e.slot?.type, e.reason);
  process.exit(res.errors.length ? 1 : 0);
}
