// Web music library -- the "fill the schedule without local files" source.
//
// Pulls Creative Commons ATTRIBUTION (CC BY) tracks from the ccMixter query
// API into a review inbox (dataDir/web-inbox), and moves a track into the
// on-air library (music/web/<tag>/) only AFTER a human approves it. The
// approval gate is deliberate and legal, not bureaucratic: ccMixter warns in
// its own docs that an uploader can attach uncleared third-party samples, so
// NO download may enter rotation on the strength of the API filter alone --
// the operator reviews each track (CLI `approve`) and the ledger keeps the
// full attribution record the license requires.
//
// License discipline (task A, user decision 2026-12-03):
//   * ONLY CC BY ("Attribution") is accepted. The `lic=by` query filter is
//     enforced server-side by ccMixter (verified: all results Attribution,
//     `lic=by-nc` is rejected as "invalid license argument"), and
//     isCcByLicense() re-checks every returned entry client-side before the
//     file is ever written to disk. Belt and suspenders, on purpose.
//   * Every stored track records: title, artist, link to the original
//     upload, link to the license, and the exact attribution line to say /
//     show. A .credits.json sidecar travels with the audio file so the
//     record survives even if the file is copied elsewhere.
//
// Nothing here touches the schedule, the show scripts, or the voice layer --
// it only grows the music pool the existing queries already draw from.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { config } from '../config/index.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('station');

const DEFAULT_API_BASE = 'https://ccmixter.org/api/query';
const DEFAULT_TAGS = 'rock';
const DEFAULT_BATCH = 5;

// HTTP transport on node:http(s), not global fetch. This station's host runs
// behind a flaky VPN/DNS (the operator has hit it repeatedly): a mangled
// response occasionally trips undici's 16 KB header cap and the request dies
// as UND_ERR_HEADERS_OVERFLOW on an otherwise fine connection. node:http's
// maxHeaderSize is per-request and adjustable, redirects are followed
// explicitly, and transient network errors get two retries -- fetch gives
// none of that. Two operations need the wire here (one JSON GET + one file
// GET), so there is no dependency to justify over this.
const USER_AGENT = 'RadioMarkec-WebLibrary/1.0 (ccMixter CC BY review fetch)';

function httpGet(url, { timeoutMs = 30_000, redirectsLeft = 5, referer = 'https://ccmixter.org/', headers: extraHeaders = {} } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error(`neveljaven URL: ${url}`));
      return;
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.get(
      parsed,
      {
        // ccMixter's file host 403s direct fetches without a Referer
        // (hotlink protection -- measured 2026-12-03: referer-only is
        // enough, the User-Agent is not). Sending the ccMixter origin is
        // both sufficient and honest: that IS where the download link lives.
        headers: { 'user-agent': USER_AGENT, accept: '*/*', ...(referer ? { referer } : {}), ...extraHeaders },
        timeout: timeoutMs,
        // 1 MB of header slack costs nothing and removes the whole
        // mangled-proxy failure class described above.
        maxHeaderSize: 1024 * 1024,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error(`preveč preusmeritev za ${url}`));
            return;
          }
          // Never forward credentials cross-origin: the Audius stream
          // redirects to a PRE-SIGNED R2/S3 URL, and S3-compatible stores
          // answer "400 Only one auth mechanism allowed" to a request that
          // carries both a signature and an Authorization header.
          const next = new URL(res.headers.location, parsed);
          const nextHeaders =
            next.host === parsed.host
              ? extraHeaders
              : Object.fromEntries(Object.entries(extraHeaders).filter(([k]) => k.toLowerCase() !== 'authorization'));
          resolve(httpGet(next.toString(), { timeoutMs, redirectsLeft: redirectsLeft - 1, referer, headers: nextHeaders }));
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} za ${url}`));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error(`časovna omejitev (${timeoutMs} ms) za ${url}`)));
    req.on('error', reject);
  });
}

// Retry only the transient class (DNS/connection/timeout/5xx). A 4xx is the
// server's answer, not a hiccup -- retrying it just spams the source.
async function httpGetRetry(url, { attempts = 3, timeoutMs, ...rest } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await httpGet(url, { timeoutMs, ...rest });
    } catch (err) {
      lastErr = err;
      if (/^HTTP 4\d\d /.test(err.message)) break;
      if (i < attempts) await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
  throw lastErr;
}

export function webInboxDir() {
  return path.join(config.dataDir, 'web-inbox');
}

export function webLedgerPath() {
  return path.join(config.dataDir, 'web-tracks.json');
}

// Approved tracks land INSIDE the scanned library so every existing query
// (show selection, filler, previews) picks them up with zero code changes.
// The per-tag subfolder (music/web/rock/...) doubles as the genre tag:
// localLibrary.js reads the parent directory name as the folder genre.
export function webLibraryRoot() {
  const firstLocalDir = config.autoRadio?.music?.localDirs?.[0];
  return path.join(firstLocalDir ?? path.join(config.dataDir, 'music'), 'web');
}

// The credits sidecar for an audio file: <same name>.credits.json
export function creditsPathFor(audioPath) {
  return audioPath.replace(/\.[^./\\]+$/, '') + '.credits.json';
}

// License gate: only the plain "Attribution" deed (creativecommons.org/
// licenses/by/<version>) passes. by-nc / by-nd / by-sa URLs carry an extra
// path segment ("by-nc/3.0"), so requiring the segment right after "by/"
// excludes them; CC0/public-domain URLs don't match at all. A missing or
// unrecognized license URL is REJECTED -- silence here may never mean "ok".
export function isCcByLicense(licenseUrl) {
  return /creativecommons\.org\/licenses\/by\/\d/i.test(String(licenseUrl ?? ''));
}

export function sanitizeFilename(text, fallback = 'track') {
  const cleaned = String(text ?? '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/-+/g, '-')
    .replace(/[ .]+$/g, '')
    .trim()
    .slice(0, 100)
    .replace(/[ .]+$/g, '');
  return cleaned || fallback;
}

// ccMixter query results are almost-but-not-quite clean: the download URL
// lives under files[], the free-form tags under upload_extra.usertags, and
// the artist is user_real_name ?? user_name. Normalize once, here, so every
// consumer (CLI, scheduler tick, ledger) sees the same shape.
export function parseCandidates(payload, { queryTag = DEFAULT_TAGS } = {}) {
  if (!Array.isArray(payload)) return [];
  const out = [];
  for (const entry of payload) {
    if (!entry || typeof entry !== 'object') continue;
    const file = Array.isArray(entry.files) ? entry.files.find((f) => f && f.download_url) : null;
    if (!file) continue;
    // License first: an entry we can't prove is CC BY never becomes a
    // candidate at all.
    if (!isCcByLicense(entry.license_url)) continue;
    const title = String(entry.upload_name ?? '').trim() || 'Untitled';
    const artist = String(entry.user_real_name ?? entry.user_name ?? '').trim() || 'Unknown Artist';
    const sourceUrl = String(entry.file_page_url ?? '');
    const licenseName = String(entry.license_name ?? 'Creative Commons Attribution');
    const licenseUrl = String(entry.license_url ?? '');
    const usertags = String(entry.upload_extra?.usertags ?? '');
    out.push({
      id: String(entry.upload_id ?? `${artist}-${title}`),
      title,
      artist,
      artistUrl: entry.artist_page_url ? String(entry.artist_page_url) : null,
      sourceUrl,
      licenseName,
      licenseUrl,
      // The exact credit line to show / say when this airs (CC BY requires
      // attribution "in a reasonable manner" -- for a radio that means the
      // now-playing record + this ledger + the sidecar).
      attribution: `"${title}" -- ${artist} (ccMixter), ${sourceUrl}, ${licenseName} ${licenseUrl}`,
      queryTag: String(queryTag).toLowerCase(),
      tags: usertags.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean),
      fileName: String(file.file_name ?? 'track.mp3'),
      downloadUrl: String(file.download_url),
      bytes: Number(file.file_rawsize ?? 0) || null,
      // "ps" is ccMixter's duration string ("4:39") -- shown at review time
      // because shows cap at 300 s (config.shows.maxTrackDurationSeconds);
      // longer tracks are still fine as filler (cap 600 s).
      durationSeconds: parseDuration(file.file_format_info?.ps),
    });
  }
  return out;
}

function parseDuration(text) {
  const m = /^(\d+):(\d{1,2})$/.exec(String(text ?? '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export async function searchCcMixter({ tags = DEFAULT_TAGS, lic = 'by', limit = 20, offset = 0, apiUrl } = {}) {
  const base = apiUrl ?? config.webLibrary?.apiBase ?? DEFAULT_API_BASE;
  const params = { f: 'json', tags, lic, limit: String(limit) };
  // offset is honored by the real API (verified 2026-12-03) and is the ONLY
  // variety knob that works -- the API ignores sort=random/order=random and
  // always returns newest-first, so pagination is how the air source avoids
  // handing every show the same page.
  if (Number(offset) > 0) params.offset = String(Math.floor(Number(offset)));
  const url = `${base}?${new URLSearchParams(params)}`;
  const body = await httpGetRetry(url);
  let payload;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    // The API answers plain text on bad params (e.g. "invalid license
    // argument") -- surface it instead of a parse stack.
    throw new Error(`ccMixter API vrnil neberljiv odgovor: ${body.toString('utf8').slice(0, 120)}`);
  }
  if (!Array.isArray(payload)) {
    throw new Error(`ccMixter API vrnil nepričakovano obliko: ${body.toString('utf8').slice(0, 120)}`);
  }
  return parseCandidates(payload, { queryTag: tags.split(',')[0].trim() });
}

export function loadLedger() {
  try {
    const parsed = JSON.parse(fs.readFileSync(webLedgerPath(), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveLedger(entries) {
  fs.mkdirSync(path.dirname(webLedgerPath()), { recursive: true });
  fs.writeFileSync(webLedgerPath(), JSON.stringify(entries, null, 2));
}

export function listTracks(status) {
  const ledger = loadLedger();
  return status ? ledger.filter((e) => e.status === status) : ledger;
}

export async function downloadToFile(url, destPath, opts = {}) {
  const buf = await httpGetRetry(url, { timeoutMs: 120_000, ...opts });
  fs.writeFileSync(destPath, buf);
  return { sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
}

// Raw response body in memory -- JSON APIs (Audius) and anything else that
// is not "save this file". Same transport: redirects, retries, maxHeaderSize.
export async function httpGetBuffer(url, opts = {}) {
  return httpGetRetry(url, { timeoutMs: 30_000, ...opts });
}

// Stocks the review inbox. Never approves anything -- that is a human act
// (approveTrack). Failed downloads are left OUT of the ledger so a later
// tick retries them; already-known ids are never fetched twice.
export async function fetchIntoInbox({ tags = DEFAULT_TAGS, lic = 'by', limit = DEFAULT_BATCH, apiUrl } = {}) {
  const wanted = Math.max(1, Number(limit) || DEFAULT_BATCH);
  // Oversample: the candidate list is deduped against the ledger and gated
  // by the license check, so asking for more than we need costs one API call
  // and no bandwidth.
  const candidates = await searchCcMixter({ tags, lic, limit: wanted * 3, apiUrl });
  const ledger = loadLedger();
  const known = new Set(ledger.map((e) => e.id));
  const inbox = webInboxDir();
  fs.mkdirSync(inbox, { recursive: true });

  const added = [];
  for (const cand of candidates) {
    if (added.length >= wanted) break;
    if (known.has(cand.id)) continue;
    const ext = path.extname(cand.fileName).toLowerCase() || '.mp3';
    const entry = {
      ...cand,
      status: 'pending',
      downloadedAt: new Date().toISOString(),
      approvedAt: null,
      sha256: null,
      bytes: cand.bytes,
      inboxFile: null,
      libraryPath: null,
    };
    try {
      const destPath = path.join(inbox, `${sanitizeFilename(cand.id, 'track')}${ext}`);
      const { sha256, bytes } = await downloadToFile(cand.downloadUrl, destPath);
      entry.sha256 = sha256;
      entry.bytes = bytes;
      entry.inboxFile = destPath;
      // The credit record is written at DOWNLOAD time (not just approval),
      // so the trail exists from the very first byte we keep.
      fs.writeFileSync(creditsPathFor(destPath), JSON.stringify(entry, null, 2));
      ledger.push(entry);
      known.add(cand.id);
      added.push(entry);
      log(`webLibrary: v pregled preneseno "${cand.title}" -- ${cand.artist} (${bytes} B)`);
    } catch (err) {
      log(`webLibrary: prenos za ${cand.id} ni uspel: ${err.message}`);
    }
  }
  if (added.length > 0) saveLedger(ledger);
  return added;
}

// Human gate. Moves the inbox file into the on-air library (per-tag folder =
// the genre localLibrary.js matches on), rewrites the sidecar next to it,
// and stamps the ledger. Idempotent for already-approved ids.
export function approveTrack(id) {
  const ledger = loadLedger();
  const entry = ledger.find((e) => e.id === String(id));
  if (!entry) throw new Error(`neznana skladba ${id} (glej "list")`);
  if (entry.status === 'approved') return entry;
  if (entry.status !== 'pending') {
    throw new Error(`skladba ${id} je "${entry.status}" -- odobriš lahko samo "pending"`);
  }
  const inboxFile = entry.inboxFile ?? path.join(webInboxDir(), `${sanitizeFilename(entry.id, 'track')}${path.extname(entry.fileName) || '.mp3'}`);
  if (!fs.existsSync(inboxFile)) {
    throw new Error(`datoteke ${inboxFile} ni več v mapi z odobritvami -- ponovno zaženi "fetch"`);
  }

  const targetDir = path.join(webLibraryRoot(), entry.queryTag || 'web');
  fs.mkdirSync(targetDir, { recursive: true });
  const ext = path.extname(inboxFile).toLowerCase() || '.mp3';
  const base = sanitizeFilename(`${entry.artist} - ${entry.title}`);
  let target = path.join(targetDir, `${base}${ext}`);
  if (fs.existsSync(target)) target = path.join(targetDir, `${base} (${entry.id})${ext}`);
  try {
    fs.renameSync(inboxFile, target);
  } catch {
    // inbox and library can be different volumes in exotic setups -- copy
    // then delete is the safe fallback.
    fs.copyFileSync(inboxFile, target);
    fs.unlinkSync(inboxFile);
  }

  entry.status = 'approved';
  entry.approvedAt = new Date().toISOString();
  entry.libraryPath = target;
  fs.writeFileSync(creditsPathFor(target), JSON.stringify(entry, null, 2));
  // Drop the now-orphaned inbox sidecar (its content lives on beside the
  // audio file and in the ledger).
  try {
    fs.rmSync(creditsPathFor(inboxFile), { force: true });
  } catch {
    /* best-effort cleanup */
  }
  saveLedger(ledger);
  log(`webLibrary: odobreno "${entry.title}" -- ${entry.artist} -> ${target}`);
  return entry;
}

export function rejectTrack(id) {
  const ledger = loadLedger();
  const entry = ledger.find((e) => e.id === String(id));
  if (!entry) throw new Error(`neznana skladba ${id} (glej "list")`);
  if (entry.status !== 'pending') {
    throw new Error(`skladba ${id} je "${entry.status}" -- zavrneš lahko samo "pending"`);
  }
  const inboxFile = entry.inboxFile;
  if (inboxFile) {
    try {
      fs.rmSync(inboxFile, { force: true });
      fs.rmSync(creditsPathFor(inboxFile), { force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
  entry.status = 'rejected';
  saveLedger(ledger);
  log(`webLibrary: zavrnjeno "${entry.title}" -- ${entry.artist}`);
  return entry;
}

// Scheduler tick: stocks the review inbox only. Approval is always manual.
export async function webInboxTick() {
  const tags = config.webLibrary?.tags ?? DEFAULT_TAGS;
  const batchSize = Math.max(1, Number(config.webLibrary?.batchSize) || DEFAULT_BATCH);
  const added = await fetchIntoInbox({ tags, limit: batchSize });
  if (added.length > 0) {
    log(`webLibrary: v pregled dodano ${added.length} skladb, čaka odobritve: ${listTracks('pending').length}`);
  }
  return added;
}