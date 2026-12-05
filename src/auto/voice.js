// The station's voice layer. Every `dj`/`live` segment's audio comes from
// one of five sources, chosen by config.autoRadio.voice.mode -- none of
// which is a self-hosted AI TTS model:
//
//   "clips"  -- pre-recorded clips, one file per speech slot, per persona:
//               <dataDir>/<clipsDir>/<persona>/<slot>.wav
//               (optionally numbered variants <slot>-1.wav ... chosen by the
//               same hash that picks the template variant, so text and clip
//               stay in sync). Falls back to <clipsDir>/default/ for personas
//               with no folder of their own. A missing clip SKIPS that
//               speech segment with a logged NOTE rather than failing the
//               show -- music keeps playing either way.
//   "edge"   -- Microsoft Edge neural TTS (auto/edgeTts.js): real neural
//               Slovenian voices (sl-SI-PetraNeural / sl-SI-RokNeural), no
//               API key, no local model. Unofficial service, so on any
//               failure the segment either falls back per
//               autoRadio.voice.edgeFallback (clips/sapi/espeak/none) or is
//               skipped, exactly like a missing clip.
//   "piper"  -- local Piper TTS via the piper1-gpl runtime (auto/
//               piperVoice.js, single source of truth shared with
//               pre-generate-clips.mjs and voiceStatus.js). piper-tts
//               1.8.0 on PyPI, the maintained successor of the archived
//               rhasspy/piper. Voice is either an .onnx path (old style,
//               still valid) or a piper1-gpl voice key like
//               "sl_SI-artur-medium" -- a missing key downloads ONCE from
//               HuggingFace (piper.download_voices) before synthesis;
//               no network is needed after that. Slovenian voice:
//               sl_SI-artur-medium.
//   "sapi"   -- Windows SAPI (System.Speech) speaks the rendered template
//               text. Zero downloads, zero models: the voices Windows ships
//               with. Voice name is per-persona config (e.g. "Microsoft
//               Matej"), falling back to the system default voice.
//   "espeak" -- espeak-ng (Linux/anywhere), classic formant synthesis, no
//               model. Per-persona espeak voice code (e.g. "sl", "en").
//   "none"   -- no speech audio at all; the director simply skips speech
//               segments and the station plays music (+ jingle). script.md
//               and transcripts still record the rendered lines.
//
// All provider output is normalized through ffmpeg to pcm_s16le/24kHz/mono
// -- the long-standing speech codec contract every consumer relies on -- so
// the director's plain concat-demuxer splicing of consecutive speech clips
// stays lossless.
//
// Val 28 ("samo skripte brez AI modelov"): the old Chatterbox AI TTS and the
// config.autoRadio.enabled mode switch are REMOVED -- this voice layer is
// the station's only speech synthesis path, and the autoRadio block is
// plain station configuration (voice/rubrics/music/rules), not a mode flag.
// Existing configs that still carry "enabled": false (or leftover
// lmStudio/chatterbox blocks) simply ignore them; doctor's config check
// tells the operator they're inert.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from '../config/index.js';
import { createLogger } from '../lib/logger.js';
import { applyGain } from '../lib/audio.js';
import { synthesizeWithEdge } from './edgeTts.js';
import { synthesizePiper } from './piperVoice.js';

const execFileAsync = promisify(execFile);
const log = createLogger('station');

export function voiceMode() {
  return config.autoRadio?.voice?.mode ?? 'clips';
}

// ---------------------------------------------------------------------------
// clips provider
// ---------------------------------------------------------------------------

const CLIP_EXTENSIONS = ['.wav', '.mp3', '.ogg', '.flac', '.m4a'];

function clipCandidates(dir, slot) {
  if (!fs.existsSync(dir)) return [];
  // Numbered variants first (open-1, open-2, ...), plain <slot>.<ext> last so
  // it acts as the guaranteed fallback.
  const entries = fs.readdirSync(dir).sort();
  const pattern = new RegExp(`^${slot}-(\\d+)(${CLIP_EXTENSIONS.map(escapeRe).join('|')})$`, 'i');
  const numbered = entries.filter((e) => pattern.test(e)).sort((a, b) => {
    const na = parseInt(pattern.exec(a)[1], 10);
    const nb = parseInt(pattern.exec(b)[1], 10);
    return na - nb;
  });
  const plain = entries.find((e) => new RegExp(`^${slot}(${CLIP_EXTENSIONS.map(escapeRe).join('|')})$`, 'i').test(e));
  return [...numbered, ...(plain ? [plain] : [])].map((e) => path.join(dir, e));
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Same FNV-1a as templates.js -- and, crucially, over the SAME seed string:
// scriptBuilder.js stamps the exact variant-draw seed onto each dj segment
// (persisted as `seed:` in script.md, threaded through director/index.js and
// prewarmAudio.js into synthesizeNoModelSpeech). Hashing that same string
// here means: when a persona has one numbered take per template variant,
// take index === variant index (same hash, same modulus) and the aired clip
// matches the transcript line by construction. The old form hashed
// "persona|slot|" + a director-invented seed over a DIFFERENT pool -- text
// and takes rotated independently, and the header's sync promise was false.
function hash(seed) {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Resolves the clip file for a persona+slot. Returns null when nothing
// exists (caller decides whether that's fatal -- for the director it isn't).
// `seed` is the scriptBuilder variant-draw seed (may be '' for callers
// without one -- e.g. pre-generate-clips.mjs previewing a slot; a single
// candidate file never hashes at all, so those callers are unaffected).
export function resolveClipPath(persona, slot, seed = '') {
  const clipsDirName = config.autoRadio?.voice?.clipsDir ?? 'voice-clips';
  const baseDir = path.isAbsolute(clipsDirName) ? clipsDirName : path.join(config.dataDir, clipsDirName);
  for (const dir of [path.join(baseDir, persona), path.join(baseDir, 'default')]) {
    const candidates = clipCandidates(dir, slot);
    if (candidates.length > 0) {
      // Numbered takes first, plain <slot>.<ext> last: with N numbered takes
      // recorded for an N-variant template pool, candidates.length ===
      // pool.length and hash(seed) % N picks the take that matches the
      // variant the same hash drew in templates.js's variantFrom(). The
      // plain fallback rides at the END of the pool, so a mixed
      // takes-plus-plain setup stays deterministic too (just not exactly
      // index-aligned -- plain is the catch-all by design).
      const chosen = candidates.length === 1 ? candidates[0] : candidates[hash(seed) % candidates.length];
      log(`voice/clips: ${persona}/${slot} -> ${path.basename(chosen)}`);
      return chosen;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// pregenerated provider — uses clips from data/pre-generated/
// ---------------------------------------------------------------------------

function slugify(s) {
  return String(s ?? '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

function resolvePreGeneratedClip(slot, track) {
  const preGenDir = path.join(config.dataDir, 'pre-generated');
  if (!fs.existsSync(preGenDir)) return null;

  // Track-specific slots
  if (track && (slot === 'intro' || slot === 'recap' || slot === 'quizIntro' || slot === 'quizReveal')) {
    const artistSlug = slugify(track.artist);
    const titleSlug = slugify(track.title);
    const clipSlot = slot === 'quizIntro' ? 'intro' : slot === 'quizReveal' ? 'recap' : slot;
    const fileName = `${artistSlug}_${titleSlug}_${clipSlot}.wav`;
    const filePath = path.join(preGenDir, fileName);
    if (fs.existsSync(filePath)) return filePath;
  }

  // General slots
  const generalMap = {
    open: 'general_open.wav',
    close: 'general_close.wav',
    handoff: 'general_handoff_weather.wav',
  };
  if (generalMap[slot]) {
    const filePath = path.join(preGenDir, generalMap[slot]);
    if (fs.existsSync(filePath)) return filePath;
  }

  return null;
}

// ---------------------------------------------------------------------------
// sapi + espeak providers
// ---------------------------------------------------------------------------

// piper synthesis moved to auto/piperVoice.js (P3 #15) so the on-air
// provider, pre-generate-clips.mjs and voiceStatus.js all resolve voices
// through the same code -- see that file for the piper1-gpl facts and the
// key-vs-path model semantics.

function personaVoiceSetting(persona) {
  return config.autoRadio?.voice?.personas?.[persona] ?? {};
}

async function synthesizeWithSapi(text, outPath, persona) {
  const { sapiVoice, rate } = personaVoiceSetting(persona);
  const script = [
    'Add-Type -AssemblyName System.Speech',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    ...(sapiVoice ? [`$s.SelectVoice('${String(sapiVoice).replace(/'/g, "''")}')`] : []),
    ...(rate != null ? [`$s.Rate = ${parseInt(rate, 10) || 0}`] : []),
    "$s.SetOutputToWaveFile($env:TTS_OUT_PATH)",
    '$s.Speak($env:TTS_TEXT)',
    '$s.Dispose()',
  ].join('; ');
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { env: { ...process.env, TTS_TEXT: text, TTS_OUT_PATH: outPath }, timeout: 120_000 }
  );
}

async function synthesizeWithEspeak(text, outPath, persona) {
  const { espeakVoice, wordsPerMinute } = personaVoiceSetting(persona);
  const voice = espeakVoice ?? config.autoRadio?.voice?.defaultEspeakVoice ?? 'sl';
  await execFileAsync(
    'espeak-ng',
    ['-v', voice, ...(wordsPerMinute ? ['-s', String(parseInt(wordsPerMinute, 10))] : []), '-w', outPath, text],
    { timeout: 120_000 }
  );
}

// Resolves `mode` (clips/piper/sapi/espeak) into a source file the normalizer can
// read. Shared by the top-level dispatch and edge's fallback path. `runner`
// is an optional test seam forwarded to the piper provider (injected
// execFile -- the other providers ignore it).
async function synthesizeWithProvider(mode, { text, outPath, persona, slot, seed, runner }) {
  if (mode === 'clips') {
    const sourcePath = resolveClipPath(persona, slot, seed);
    if (!sourcePath) {
      log(`voice/clips: no clip for ${persona}/${slot} (searched ${config.autoRadio?.voice?.clipsDir ?? 'voice-clips'}) -- skipping this speech segment.`);
      return { sourcePath: null, fromClips: true };
    }
    return { sourcePath, fromClips: true };
  }
  if (mode === 'sapi') {
    const sourcePath = `${outPath}.sapi-src.wav`;
    await synthesizeWithSapi(text, sourcePath, persona);
    return { sourcePath, fromClips: false };
  }
  if (mode === 'espeak') {
    const sourcePath = `${outPath}.espeak-src.wav`;
    await synthesizeWithEspeak(text, sourcePath, persona);
    return { sourcePath, fromClips: false };
  }
  if (mode === 'piper') {
    const sourcePath = `${outPath}.piper-src.wav`;
    await synthesizePiper(text, sourcePath, persona, runner ? { runner } : {});
    return { sourcePath, fromClips: false };
  }
  throw new Error(`Unknown voice provider "${mode}" (expected clips, sapi, espeak, or piper).`);
}

// ---------------------------------------------------------------------------
// unified entry -- what director/djAudio.js and prewarmAudio.js call
// ---------------------------------------------------------------------------

// Renders one speech segment to `outPath` (always a normalized wav), or
// returns false when the segment should be skipped (missing clip in clips
// mode, or mode "none"). `slot` is what clips mode keys the file by
// (open/intro/recap/quizIntro/quizReveal/handoff/close or live:<kind>);
// sapi/espeak speak `text` and only use the persona for voice selection.
export async function synthesizeNoModelSpeech({ persona, slot, text, outPath, seed = '', track = null, runner = null }) {
  // Duo shows (auto/duoProducer.js) ship finished speech clips in
  // data/pre-generated/duo_<show>_<date>/. The script carries their relative
  // path in the slot as `duo:<dir>/<file>.wav`; resolving it here means the
  // SAME bytes that were previewed are what airs -- no Edge/Piper re-synthesis
  // at direct time, no persona/voice drift, no network dependency. Works in
  // every voiceMode() (including 'none'), because the clip already exists.
  if (typeof slot === 'string' && slot.startsWith('duo:')) {
    const rel = slot.slice(4);
    const base = path.resolve(config.dataDir, 'pre-generated');
    const src = path.resolve(base, rel);
    // Contain the path: a script is on-disk user-editable content, so never
    // copy from outside the pre-generated namespace.
    if (src !== base && !src.startsWith(base + path.sep)) {
      throw new Error(`voice/duo: clip path escapes pre-generated: ${rel}`);
    }
    if (!fs.existsSync(src)) {
      throw new Error(`voice/duo: clip missing: ${src} -- regenerate the duo show clips.`);
    }
    fs.copyFileSync(src, outPath);
    return true;
  }

  const mode = voiceMode();
  if (mode === 'none') return false;

  let sourcePath = null;
  let wroteViaProvider = false;
  let fromClips = false;

  if (mode === 'clips' || mode === 'sapi' || mode === 'espeak' || mode === 'piper') {
    ({ sourcePath, fromClips } = await synthesizeWithProvider(mode, { text, outPath, persona, slot, seed, runner }));
    if (!sourcePath) return false;
    wroteViaProvider = !fromClips;
  } else if (mode === 'edge') {
    sourcePath = `${outPath}.edge-src.mp3`;
    // Transient network failure (this box's DNS/VPN blips) is the common
    // case, not a dead endpoint. The blips measured on this box last 30-60+
    // seconds; the old 3x1.5s window (~4.5s) exhausted during almost every
    // blip and dumped the segment to the robotic fallback -- the "half the
    // announcer is garbled" report. Production runs up to 12h ahead, so a
    // ~2 minute retry window is free: 7 attempts, backoff 3..30s.
    const EDGE_ATTEMPTS = 7;
    const EDGE_BACKOFF_MS = [3000, 6000, 12000, 20000, 25000, 30000];
    let edgeErr = null;
    for (let attempt = 1; attempt <= EDGE_ATTEMPTS; attempt++) {
      try {
        await synthesizeWithEdge(text, sourcePath, persona);
        wroteViaProvider = true;
        edgeErr = null;
        break;
      } catch (err) {
        edgeErr = err;
        log(`voice/edge: synthesis failed (${err.message})${attempt < EDGE_ATTEMPTS ? ` -- retry ${attempt}/${EDGE_ATTEMPTS}` : ''}`);
        fs.rmSync(sourcePath, { force: true });
        if (attempt < EDGE_ATTEMPTS) {
          // 429 = Microsoft throttles the endpoint: hammering the retries
          // just extends the penalty. Wait it out instead (production runs
          // 12h ahead -- patience is free).
          const throttled = /429|Too Many/i.test(String(err?.message ?? ''));
          await new Promise((r) => setTimeout(r, throttled ? 45000 : EDGE_BACKOFF_MS[attempt - 1]));
        }
      }
    }
    if (edgeErr) {
      const fallback = config.autoRadio?.voice?.edgeFallback ?? 'none';
      if (fallback === 'none') {
        log('voice/edge: no edgeFallback configured -- skipping this speech segment.');
        return false;
      }
      log(`voice/edge: falling back to "${fallback}" for this segment.`);
      try {
        ({ sourcePath, fromClips } = await synthesizeWithProvider(fallback, { text, outPath, persona, slot, seed, runner }));
      } catch (fbErr) {
        // The fallback itself can be unavailable (espeak-ng not installed).
        // A missing speech segment degrades the show; an aborted prewarm
        // would take the whole show's audio down with it -- log loudly, skip.
        log(`voice/edge: fallback "${fallback}" unavailable (${fbErr.message}) -- skipping this speech segment.`);
        return false;
      }
      if (!sourcePath) return false;
      wroteViaProvider = !fromClips;
      // The robotic fallback keeps the show complete, but it sounds wrong on
      // air -- record the segment so retryVoiceFallbacks() can replace it
      // with real Edge voice once the network is healthy again.
      recordVoiceFallback({ persona, slot, text, outPath, seed, track });
    }
  } else if (mode === 'pregenerated') {
    // Pre-generated clips are keyed by slot (+track for intro/recap-style
    // slots) under dataDir/pre-generated -- a resolved clip behaves exactly
    // like a clips-mode file (no gain, no provider temp to clean). A missing
    // clip skips the segment, like a missing clip in clips mode.
    sourcePath = resolvePreGeneratedClip(slot, track);
    if (!sourcePath) {
      log(`voice/pregenerated: no pre-generated clip for slot "${slot}"${track ? ` (track: ${track.artist} - ${track.title})` : ''} -- skipping this speech segment.`);
      return false;
    }
    fromClips = true;
  } else {
    throw new Error(`Unknown autoRadio.voice.mode "${mode}" (expected clips, edge, pregenerated, piper, sapi, espeak, or none).`);
  }

  try {
    // Normalize to the station's speech codec contract (pcm_s16le, 24kHz,
    // mono) so downstream concat/annotation logic is format-agnostic
    // (user-recorded clips stay untouched by the gain).
    await normalizeSegmentToOut(sourcePath, outPath, fromClips);
  } finally {
    if (wroteViaProvider) fs.rmSync(sourcePath, { force: true });
  }

  return true;
}

// ---------------------------------------------------------------------------
// deferred quality pass -- replacing robotic fallbacks with real Edge voice
// ---------------------------------------------------------------------------

// The espeak fallback keeps a show COMPLETE when Edge is unreachable, but it
// sounds robotic on air ("pol super glas, pol popaceno"). Every fallback
// segment is recorded to <dataDir>/voice-fallbacks.jsonl and
// retryVoiceFallbacks() -- a scheduler job -- re-synthesizes those segments
// with Edge whenever the network is healthy again, before the show airs.

function voiceFallbackLedgerPath() {
  return path.join(config.dataDir, 'voice-fallbacks.jsonl');
}

function recordVoiceFallback(entry) {
  try {
    fs.appendFileSync(voiceFallbackLedgerPath(), `${JSON.stringify({ ...entry, at: new Date().toISOString() })}\n`);
    log(`voice: robotic fallback recorded for deferred Edge re-render (${path.basename(voiceFallbackLedgerPath())}).`);
  } catch {
    // The ledger is a quality optimization; never let it break rendering.
  }
}

// The station's speech codec contract + djDrops gain -- shared by first
// renders and retry re-renders so a replaced segment is byte-compatible
// with its neighbors in the same show.
async function normalizeSegmentToOut(sourcePath, outPath, fromClips) {
  const tmp = `${outPath}.norm.wav`;
  await execFileAsync('ffmpeg', [
    '-y', '-i', sourcePath,
    '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le',
    tmp,
  ]);
  const gain = fromClips ? null : (config.djDrops?.gain ?? 1);
  if (gain && gain !== 1) {
    const amplified = await applyGain(fs.readFileSync(tmp), gain, config.dataDir);
    fs.writeFileSync(outPath, amplified);
    fs.rmSync(tmp, { force: true });
  } else {
    fs.renameSync(tmp, outPath);
  }
}

export async function retryVoiceFallbacks() {
  const ledger = voiceFallbackLedgerPath();
  if (!fs.existsSync(ledger)) return { pending: 0, replaced: 0 };
  const lines = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean);
  const remaining = [];
  const seen = new Set();
  let replaced = 0;
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // a torn ledger line is not worth retrying
    }
    if (!entry?.outPath || !entry?.text || seen.has(entry.outPath)) continue;
    seen.add(entry.outPath);
    // Aired or cleaned-up segments are gone: drop the entry silently.
    if (!fs.existsSync(entry.outPath)) continue;
    const tmpSrc = `${entry.outPath}.edge-retry.mp3`;
    try {
      await synthesizeWithEdge(entry.text, tmpSrc, entry.persona);
      await normalizeSegmentToOut(tmpSrc, entry.outPath, false);
      replaced += 1;
      log(`voice/retry: robotic fallback replaced with Edge voice (${entry.outPath}).`);
    } catch (err) {
      log(`voice/retry: Edge still unreachable (${err.message}) -- segment stays queued.`);
      remaining.push(line);
    } finally {
      fs.rmSync(tmpSrc, { force: true });
    }
  }
  if (remaining.length) fs.writeFileSync(ledger, `${remaining.join('\n')}\n`);
  else fs.rmSync(ledger, { force: true });
  return { pending: remaining.length, replaced };
}
