// Web-first music source: the station draws its music FROM THE WEB at
// production time (task goal 2026-12-03: "internetni radio, ki glasbo prejema
// iz spletnih virov, ne lokalni glasbeni strežnik").
//
// How it works:
//   * Every track query (show selection, filler, smart blocks) is answered
//     from the ccMixter CC BY catalog -- same license discipline as
//     webLibrary.js (server-side lic=by filter + client-side re-check).
//   * Local disk is only a ROLLING CACHE (music/web/<tag>/), never a
//     library the operator has to feed. It exists because this station's
//     host sits behind a flaky VPN/DNS (measured repeatedly): playing
//     straight HTTP during an outage would put silence on air. The cache
//     makes a network dropout inaudible.
//   * Cached files keep their .credits.json provenance (artist, source URL,
//     license URL, attribution line) and land under the scanned library, so
//     the existing playlist/history/scrobble machinery consumes them
//     unchanged.
//   * Variety: the API always answers newest-first and ignores random sorts
//     (verified), so each resolution pages with a random offset and prefers
//     ids not yet cached -- shows don't all get the same page.
//
// Honest filter semantics (a web catalog has only tags, not full metadata):
//   * HARD:  genre -> ccMixter tags, excludeKeywords, min/max duration.
//   * HARD-FAIL: an explicit artist/artistList the catalog cannot carry --
//     airing someone else under a named artist's banner would be a lie.
//   * SOFT-DROPPED with a log line: decade / folder / album filters (no
//     such metadata in the source). The show still fills, from its genre.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config/index.js';
import { createLogger } from '../lib/logger.js';
import {
  searchCcMixter,
  downloadToFile,
  httpGetBuffer,
  sanitizeFilename,
  creditsPathFor,
  webLibraryRoot,
} from './webLibrary.js';

const log = createLogger('station');

const DEFAULT_TAGS = 'rock';
const DEFAULT_CANDIDATE_LIMIT = 24;
const DEFAULT_MIN_CACHE_TRACKS = 40;
const DEFAULT_CACHE_MAX_TRACKS = 200;
// Generic fallback duration when a cached file's sidecar lost the API's
// duration (3:30 -- the same "files lie, assume radio length" constant
// localLibrary.js uses).
const FALLBACK_DURATION_MS = 210000;

// The vocabulary briefQuery.js's deterministic genre matcher sees in web
// mode. ccMixter tags are free-form lowercase; these are the ones with real
// catalog depth. A brief's prose ("80s rock") matches against this list, so
// the show resolves to a tag the source can actually fill.
export const WEB_GENRE_TAGS = [
  'rock', 'pop', 'jazz', 'electronic', 'folk', 'hip-hop', 'blues',
  'country', 'classical', 'ambient', 'funk', 'soul', 'metal', 'punk',
  'reggae', 'latin', 'world', 'experimental', 'soundtrack', 'vocal',
];

// "Pop/Rock" / "Hip-Hop/Rap" -> ccMixter tags. Split on style separators;
// each style becomes one lowercase hyphenated tag.
export function genreToTags(genre) {
  if (!genre) return [];
  return [
    ...new Set(
      String(genre)
        .toLowerCase()
        .split(/[\/,&+]+/)
        .map((s) => s.trim().replace(/\s+/g, '-'))
        .filter(Boolean)
    ),
  ];
}

// ---- blocklist (the audit handle for an auto-sourced station) -------------

export function blocklistPath() {
  return path.join(config.dataDir, 'web-blocklist.json');
}

export function loadBlocklist() {
  try {
    const parsed = JSON.parse(fs.readFileSync(blocklistPath(), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function isBlocked(id) {
  const wanted = String(id);
  return loadBlocklist().some((e) => e.id === wanted);
}

// `purge`/`reject` call this: the id is removed from the cache AND never
// re-cached, so a track the operator pulled from air cannot come back.
export function addToBlocklist(id, note = {}) {
  const list = loadBlocklist();
  const wanted = String(id);
  if (!list.some((e) => e.id === wanted)) {
    list.push({ id: wanted, rejectedAt: new Date().toISOString(), ...note });
    fs.mkdirSync(path.dirname(blocklistPath()), { recursive: true });
    fs.writeFileSync(blocklistPath(), JSON.stringify(list, null, 2));
  }
  return list;
}

// ---- query -> source filters ----------------------------------------------

function fold(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function passesBriefFilters(cand, query = {}) {
  const haystack = fold([cand.title, cand.artist, (cand.tags ?? []).join(' ')].join(' '));
  for (const kw of query.excludeKeywords ?? []) {
    if (kw && haystack.includes(fold(kw))) return false;
  }
  if (query.maxTrackDurationSeconds && cand.durationSeconds && cand.durationSeconds > query.maxTrackDurationSeconds) {
    return false;
  }
  if (query.minTrackDurationSeconds && cand.durationSeconds && cand.durationSeconds < query.minTrackDurationSeconds) {
    return false;
  }
  return true;
}

// Constraints the catalog cannot honestly carry. Named artists fail HARD
// (airing X under Y's banner is a lie); metadata-less filters drop softly so
// the show still fills from its genre. Both failures carry the SELECTION_MISS
// code so produce.js's fallback ladder can tell "the catalog cannot serve
// this selection" (degrade and still air) apart from a network/transport
// failure (surface it -- never silently swap content under an outage).
function selectionMiss(message, reason) {
  const err = new Error(message);
  err.code = 'SELECTION_MISS';
  err.reason = reason;
  return err;
}

function checkHardConstraints(query = {}) {
  if (query.artist || query.artistList?.length) {
    const who = query.artist ?? query.artistList.join(', ');
    throw selectionMiss(
      `Spletni vir (ccMixter CC BY) nima izvajalca "${who}" -- ta oddaja potrebuje lokalno/Plex glasbo ali spremenjen opis oddaje.`,
      'artist-unsupported'
    );
  }
  const dropped = [];
  if (query.decade) dropped.push(`decade=${query.decade}`);
  if (query.folder) dropped.push(`folder=${query.folder}`);
  if (query.albumKeyword) dropped.push(`albumKeyword=${query.albumKeyword}`);
  if (query.albumGenre) dropped.push(`albumGenre=${query.albumGenre}`);
  if (query.recentlyAdded) dropped.push('recentlyAdded');
  if (dropped.length > 0) {
    log(`webSource: filter brez metapodatkov v spletnem viru se ne upošteva (${dropped.join(', ')}) -- igra žanr.`);
  }
}

// ---- cache ----------------------------------------------------------------

function cacheDirs() {
  try {
    return fs
      .readdirSync(webLibraryRoot(), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(webLibraryRoot(), d.name));
  } catch {
    return [];
  }
}

// Every cached audio file becomes a track object shaped exactly like
// localLibrary.js's, so queue.js / generateFillerPlaylist.js / director /
// scrobbleTrack.js consume it unchanged. Metadata comes from the sidecar
// written at cache time (the attribution record IS the metadata source).
function trackFromCacheFile(audioPath, sidecar) {
  const genre = [sidecar.queryTag, path.basename(path.dirname(audioPath))].filter(Boolean);
  return {
    ratingKey: crypto.createHash('sha1').update(audioPath).digest('hex').slice(0, 12),
    artist: sidecar.artist ?? 'Unknown Artist',
    title: sidecar.title ?? path.basename(audioPath, path.extname(audioPath)),
    album: null,
    year: null,
    genre: [...new Set(genre.map((g) => String(g).toLowerCase()))],
    durationMs: (sidecar.durationSeconds ? sidecar.durationSeconds * 1000 : null) ?? FALLBACK_DURATION_MS,
    plexPath: audioPath,
    localPath: audioPath,
    ratingCount: null,
    art: null,
    addedAtMs: Date.parse(sidecar.downloadedAt ?? sidecar.approvedAt ?? '') || fs.statSync(audioPath).mtimeMs,
    web: {
      id: sidecar.id ?? null,
      sourceUrl: sidecar.sourceUrl ?? null,
      licenseName: sidecar.licenseName ?? null,
      licenseUrl: sidecar.licenseUrl ?? null,
      attribution: sidecar.attribution ?? null,
      // Tag the file lives under (music/web/<queryTag>/) -- cachedCandidates
      // rebuilds its lookup dir from this, and without it every cached track
      // would be looked for under music/web/web/ and re-downloaded.
      queryTag: sidecar.queryTag ?? path.basename(path.dirname(audioPath)),
    },
  };
}

export function scanCache() {
  const tracks = [];
  for (const dir of cacheDirs()) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const audioPath = path.join(dir, entry.name);
      const ext = path.extname(entry.name).toLowerCase();
      if (!['.mp3', '.flac', '.m4a', '.ogg', '.opus', '.wav'].includes(ext)) continue;
      let sidecar = {};
      try {
        sidecar = JSON.parse(fs.readFileSync(creditsPathFor(audioPath), 'utf8'));
      } catch {
        sidecar = {};
      }
      // Strict: no provenance sidecar -> not a track. A cache entry without
      // its complete attribution record must never reach air. The LICENSE
      // itself is carried truthfully in the sidecar and enforced where it
      // belongs: ccMixter searches ask the API for lic=by and the inbox gate
      // re-checks before a human approves. The cache admits what the operator
      // enabled at the PROVIDER level -- Audius content (not CC; the artist's
      // own rights under https://audius.co/terms) is in the rotation only
      // because config.webLibrary.audius turns that catalog on, and every
      // Audius sidecar says exactly that instead of a CC claim.
      if (!sidecar.id || !sidecar.sourceUrl || !sidecar.licenseUrl || !sidecar.attribution) continue;
      try {
        tracks.push(trackFromCacheFile(audioPath, sidecar));
      } catch {
        /* raced away mid-read -- skip like localLibrary does */
      }
    }
  }
  return tracks;
}

// Rolling cache: only AUTO-cached files are pruned (oldest first); curated
// files (approved through webLibraryCli) carry status "approved" and stay.
function pruneCache() {
  const max = Number(config.webLibrary?.cacheMaxTracks) || DEFAULT_CACHE_MAX_TRACKS;
  const prunable = [];
  for (const dir of cacheDirs()) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.mp3') continue;
      const audioPath = path.join(dir, entry.name);
      let sidecar = {};
      try {
        sidecar = JSON.parse(fs.readFileSync(creditsPathFor(audioPath), 'utf8'));
      } catch {
        /* treat as auto-cached */
      }
      if (sidecar.status === 'approved') continue;
      prunable.push({ audioPath, at: sidecar.downloadedAt ?? '' });
    }
  }
  if (prunable.length <= max) return 0;
  prunable.sort((a, b) => a.at.localeCompare(b.at));
  let removed = 0;
  for (const { audioPath } of prunable.slice(0, prunable.length - max)) {
    try {
      fs.rmSync(audioPath, { force: true });
      fs.rmSync(creditsPathFor(audioPath), { force: true });
      removed++;
    } catch {
      /* best-effort */
    }
  }
  if (removed > 0) log(`webSource: medpomnilnik skrčen za ${removed} skladb (meja ${max}).`);
  return removed;
}

// ---- resolution -----------------------------------------------------------

function pickUncachedFirst(candidates, cachedNames) {
  return [...candidates].sort((a, b) => {
    const aCached = cachedNames.has(`${a.artist} - ${a.title}`) ? 1 : 0;
    const bCached = cachedNames.has(`${b.artist} - ${b.title}`) ? 1 : 0;
    return aCached - bCached;
  });
}

// The candidate window for a tag: ALL pages 0..2 merged. The API is
// newest-first and ignores random sorts (verified), so depth -- not order --
// is where a growing catalog shows up; callers prefer not-yet-cached entries
// and the rotation rules on top provide the day-to-day variety. A page past
// the catalog's end is simply empty.
async function gatherCandidates(tag, budget, apiUrl) {
  const merged = [];
  const seen = new Set();
  for (const k of [0, 1, 2]) {
    const found = await searchCcMixter({ tags: tag, limit: budget, offset: k * budget, apiUrl });
    for (const c of found) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      merged.push(c);
    }
  }
  merged.push(...(await searchAudius(tag, { limit: budget })));
  return merged;
}

// ---------------------------------------------------------------------------
// Audius provider -- the second catalog behind the same cache/ledger/
// sidecar machinery. Unlike ccMixter, Audius tracks are NOT Creative
// Commons: they are uploaded by their rights holders and served under
// Audius's own terms (https://audius.co/terms). Every cached file therefore
// carries a sidecar that says exactly that -- no CC claim is ever fabricated
// -- and audio is fetched through the official API with the operator's key
// (config.webLibrary.audius). Disabled whenever no apiBase is configured, so
// a config without the block behaves byte-identically to before.
function audiusConfig() {
  const a = config.webLibrary?.audius ?? {};
  return {
    enabled: a.enabled !== false && !!a.apiBase,
    apiBase: String(a.apiBase ?? '').replace(/\/+$/, ''),
    token: a.token ?? null,
    limit: Math.max(1, Number(a.limit) || 12),
  };
}

async function searchAudius(tag, { limit } = {}) {
  const cfg = audiusConfig();
  if (!cfg.enabled) return [];
  const headers = cfg.token ? { authorization: `Bearer ${cfg.token}` } : {};
  let body;
  try {
    const raw = await httpGetBuffer(
      `${cfg.apiBase}/v1/tracks/search?query=${encodeURIComponent(tag)}&limit=${limit ?? cfg.limit}`,
      { headers, referer: null }
    );
    body = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    // The show must still fill from ccMixter when Audius is unreachable.
    log(`webSource: iskanje po Audius ni uspelo (${err.message}) -- nadaljujem brez njega.`);
    return [];
  }
  const out = [];
  for (const t of body?.data ?? []) {
    if (!t?.id || !t?.title) continue;
    const artist = t.user?.name || t.user?.handle || 'neznani izvajalec';
    out.push({
      id: `audius:${t.id}`,
      artist,
      title: t.title,
      tags: [tag],
      durationSeconds: Number(t.duration) || undefined,
      fileName: `audius-${t.id}.mp3`,
      queryTag: tag,
      sourceUrl: `https://audius.co${t.permalink ?? ''}`,
      downloadUrl: `${cfg.apiBase}/v1/tracks/${t.id}/stream`,
      downloadOpts: { headers, referer: null },
      licenseName: 'Audius (vse pravice pri ustvarjalcu; uporaba prek Audius API pogojev)',
      licenseUrl: 'https://audius.co/terms',
      attribution: `"${t.title}" -- ${artist} @ Audius (https://audius.co${t.permalink ?? ''})`,
    });
  }
  return out;
}

// Cached, attributed tracks are free to return and they ARE the rotation
// pool that has to outlast a broadcast day of shows + filler. A genre query
// sees only its tags; the neutral fallback rung sees the whole cache.
function cachedCandidates(wantedTags, restrictToTags) {
  const out = [];
  for (const t of scanCache()) {
    const tag = String(t.web?.queryTag ?? path.basename(path.dirname(t.localPath))).toLowerCase();
    if (restrictToTags && !wantedTags.includes(tag)) continue;
    out.push({
      id: t.web?.id ?? `cache:${t.ratingKey}`,
      artist: t.artist,
      title: t.title,
      tags: [tag].filter(Boolean),
      durationSeconds: t.durationMs ? Math.round(t.durationMs / 1000) : undefined,
      fileName: path.basename(t.localPath),
      queryTag: tag || 'web',
      sourceUrl: t.web?.sourceUrl,
      licenseName: t.web?.licenseName,
      licenseUrl: t.web?.licenseUrl,
      attribution: t.web?.attribution,
    });
  }
  return out;
}

// Answer one track query from the web. Returns track objects for the
// materialized (cached) candidates -- every returned track has a localPath
// that exists by the time the answer is returned, because playlists are
// written from these paths immediately after selection.
export async function fetchWebCandidateTracks(query = {}, { limit, apiUrl, topUp = false } = {}) {
  checkHardConstraints(query);
  const tags = genreToTags(query.genre);
  const wantedTags = tags.length ? tags : [String(config.webLibrary?.tags ?? DEFAULT_TAGS).toLowerCase()];
  const budget = Math.max(1, Number(limit) || Number(config.webLibrary?.candidateLimit) || DEFAULT_CANDIDATE_LIMIT);

  // The candidate pool = every eligible CACHED track first (free, instant,
  // and the rotation's real substance), topped up from the catalogs
  // (ccMixter + Audius) when the pool is thin or a genre wants fresh material.
  // The union is per tag: the ccMixter API's multi-tag query is an AND, which
  // would empty "pop,rock".
  const candidates = [];
  const seen = new Set();
  const pushAll = (list) => {
    for (const cand of list) {
      if (seen.has(cand.id)) continue;
      seen.add(cand.id);
      candidates.push(cand);
    }
  };
  pushAll(cachedCandidates(wantedTags, tags.length > 0));

  // topUp (the cache floor's refill) always consults the catalogs -- its
  // whole point is NEW material; otherwise the catalogs are only needed when
  // the cached pool is too thin to answer.
  if (topUp || candidates.length < budget) {
    for (const tag of wantedTags) {
      pushAll(await gatherCandidates(tag, budget, apiUrl));
    }
  }

  const usable = candidates.filter((c) => !isBlocked(c.id) && passesBriefFilters(c, query));
  if (usable.length === 0) {
    throw selectionMiss(
      `Spletni vir (ccMixter CC BY) nima skladb za ta izbor (tags=${wantedTags.join(', ')}) -- poskusi drug žanr ali dodaj skladbe.`,
      'no-catalog-hits'
    );
  }

  const cached = scanCache();
  const cachedNames = new Set(cached.map((t) => `${t.artist} - ${t.title}`));
  const ordered = pickUncachedFirst(usable, cachedNames);

  const tracks = [];
  let downloads = 0;
  // Per-provider share: without it a long ccMixter page fills the download
  // budget before a single Audius track is reached, and the second catalog
  // would never actually contribute to the rotation.
  const byProvider = new Map();
  const perProviderCap = Math.max(2, Math.ceil(budget / 2));
  for (const cand of ordered) {
    const isCached = cachedNames.has(`${cand.artist} - ${cand.title}`);
    // Cached entries cost nothing and are the pool's substance; fresh
    // downloads stay budget-bounded so one query cannot fill the disk.
    if (!isCached) {
      const provider = String(cand.id).startsWith('audius:') ? 'audius' : 'ccmixter';
      const used = byProvider.get(provider) ?? 0;
      if (downloads >= budget || used >= perProviderCap) continue;
      byProvider.set(provider, used + 1);
    }
    const localPath = await cacheCandidate(cand);
    if (!localPath) continue;
    if (!isCached) downloads++;
    tracks.push(
      trackFromCacheFile(localPath, {
        id: cand.id,
        artist: cand.artist,
        title: cand.title,
        queryTag: cand.queryTag,
        durationSeconds: cand.durationSeconds,
        sourceUrl: cand.sourceUrl,
        licenseName: cand.licenseName,
        licenseUrl: cand.licenseUrl,
        attribution: cand.attribution,
        downloadedAt: new Date().toISOString(),
        status: 'cached',
      })
    );
    cachedNames.add(`${cand.artist} - ${cand.title}`);
  }
  pruneCache();
  return tracks;
}

async function cacheCandidate(cand) {
  const tag = cand.queryTag || 'web';
  const dir = path.join(webLibraryRoot(), tag);
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(cand.fileName).toLowerCase() || '.mp3';
  const base = sanitizeFilename(`${cand.artist} - ${cand.title}`);
  let target = path.join(dir, `${base}${ext}`);
  if (fs.existsSync(target)) {
    // Same name already cached: reuse it if it IS this upload; otherwise
    // the name belongs to a different one and this upload gets an id suffix.
    let existing = {};
    try {
      existing = JSON.parse(fs.readFileSync(creditsPathFor(target), 'utf8'));
    } catch {
      existing = {};
    }
    if (!existing.id || String(existing.id) === String(cand.id)) return target;
    target = path.join(dir, `${base} (${cand.id})${ext}`);
    if (fs.existsSync(target)) return target;
  }
  try {
    await downloadToFile(cand.downloadUrl, target, cand.downloadOpts ?? {});
    fs.writeFileSync(
      creditsPathFor(target),
      JSON.stringify(
        {
          id: cand.id,
          artist: cand.artist,
          title: cand.title,
          sourceUrl: cand.sourceUrl,
          licenseName: cand.licenseName,
          licenseUrl: cand.licenseUrl,
          attribution: cand.attribution,
          queryTag: tag,
          durationSeconds: cand.durationSeconds,
          downloadedAt: new Date().toISOString(),
          status: 'cached',
        },
        null,
        2
      )
    );
    log(`webSource: v medpomnilnik "${cand.title}" -- ${cand.artist} [${tag}]`);
    return target;
  } catch (err) {
    log(`webSource: prenos za ${cand.id} ni uspel: ${err.message}`);
    return null;
  }
}

// Answer "all tracks" (filler, autocue, request queue). Returns everything
// cached and tops the cache up to the configured floor so a fresh station
// has material on the first run.
export async function fetchAllWebTracks({ apiUrl } = {}) {
  let tracks = scanCache();
  const min = Number(config.webLibrary?.minCacheTracks) || DEFAULT_MIN_CACHE_TRACKS;
  if (tracks.length < min) {
    log(`webSource: medpomnilnik ima ${tracks.length} skladb -- polnim do ${min}...`);
    // Rotate through ALL web tags, not just the configured default: the floor
    // is a rotation-SIZE floor, and a pool of one genre is not a pool. A tag
    // with no CC BY/audius hits just moves on to the next one.
    let guard = 0;
    while (tracks.length < min && guard < WEB_GENRE_TAGS.length * 2) {
      const tag = WEB_GENRE_TAGS[guard % WEB_GENRE_TAGS.length];
      guard++;
      try {
        await fetchWebCandidateTracks(
          { genre: tag },
          { limit: Math.min(32, min - tracks.length), apiUrl, topUp: true }
        );
      } catch (err) {
        if (err?.code !== 'SELECTION_MISS') throw err;
      }
      tracks = scanCache();
    }
  }
  return tracks;
}

// Purge handle for the CLI audit: remove from cache + never re-cache.
// The BLOCKLIST entry is keyed by the source upload id (web.id) -- the same
// key fetchWebCandidateTracks checks -- so the track cannot come back through
// the automatic path either.
export function purgeCachedTrack(id) {
  const wanted = String(id);
  const entry = scanCache().find((t) => t.ratingKey === wanted);
  if (!entry) throw new Error(`v medpomnilniku ni skladbe z id ${wanted} (glej "cache")`);
  try {
    fs.rmSync(entry.localPath, { force: true });
    fs.rmSync(creditsPathFor(entry.localPath), { force: true });
  } catch {
    /* best-effort */
  }
  addToBlocklist(entry.web?.id ?? wanted, { title: entry.title, artist: entry.artist, ratingKey: wanted, via: 'purge' });
  log(`webSource: odstranjeno iz medpomnilnika in blokirano "${entry.title}" -- ${entry.artist}`);
  return entry;
}