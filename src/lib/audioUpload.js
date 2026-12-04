// Upload validation for the Web DJ surface -- pure functions, no config, no
// filesystem, so the rules are unit-testable and the route stays thin.
//
// Why this exists at all: the studio's CSRF contract requires
// application/json on every write (see studioAuth.js), so a classic
// multipart upload is not an option without weakening that guard. The browser
// therefore sends base64 JSON; this module decides whether the bytes are a
// real audio file, enforces the size ceiling and produces a safe filename.
//
// Trust nothing from the client: the filename is rebuilt from a fixed
// timestamp + random suffix, and the extension comes from the MAGIC BYTES,
// not from what the browser claimed.
import crypto from 'node:crypto';

// 25 MB of audio is ~17 minutes at 192 kbps -- generous for a DJ drop, small
// enough that a base64 JSON body stays well under the route's bodyLimit.
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

// Liquidsoap decodes all of these. The list is deliberately short: no video
// containers, no arbitrary binaries renamed to .mp3.
const SIGNATURES = [
  { format: 'mp3', ext: 'mp3', test: (b) => b.subarray(0, 3).toString('latin1') === 'ID3' },
  { format: 'mp3', ext: 'mp3', test: (b) => b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 },
  { format: 'flac', ext: 'flac', test: (b) => b.subarray(0, 4).toString('latin1') === 'fLaC' },
  { format: 'ogg', ext: 'ogg', test: (b) => b.subarray(0, 4).toString('latin1') === 'OggS' },
  { format: 'm4a', ext: 'm4a', test: (b) => b.length > 12 && b.subarray(4, 8).toString('latin1') === 'ftyp' },
  {
    format: 'wav',
    ext: 'wav',
    test: (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WAVE',
  },
];

export function detectAudioFormat(buffer) {
  if (!buffer || buffer.length < 12) return null;
  return SIGNATURES.find((s) => s.test(buffer)) ?? null;
}

// Returns { ok:true, buffer } or { ok:false, error } -- never throws on
// client input, so the route can always answer with a readable reason.
export function decodeAudioPayload(base64) {
  if (typeof base64 !== 'string' || !base64.trim()) {
    return { ok: false, error: 'Manjka vsebina datoteke.' };
  }
  let buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    return { ok: false, error: 'Vsebine ni mogoče prebrati (neveljavna base64).' };
  }
  if (buffer.length === 0) return { ok: false, error: 'Datoteka je prazna.' };
  if (buffer.length > MAX_UPLOAD_BYTES) {
    return { ok: false, error: `Datoteka je prevelika (največ ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB).` };
  }
  const signature = detectAudioFormat(buffer);
  if (!signature) {
    return { ok: false, error: 'To ni podprta zvočna datoteka (MP3, FLAC, OGG, M4A ali WAV).' };
  }
  return { ok: true, buffer, format: signature.format, ext: signature.ext };
}

// Fixed shape, no client-controlled characters: <timestamp>-<random>.<ext>.
// The original name is only echoed back for display, never used on disk.
export function uploadFileName(ext, now = new Date(), random = crypto.randomBytes(4).toString('hex')) {
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `${stamp}-${random}.${ext}`;
}

// Strips anything path-like or control-ish from a display name. Kept short
// because it is only a label in the UI and the logs.
export function cleanDisplayName(name) {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  return base.replace(/[\u0000-\u001f<>"]/g, '').trim().slice(0, 120);
}
