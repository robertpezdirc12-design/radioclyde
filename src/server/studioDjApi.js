// Web DJ (Faza 3a) -- a signed-in dj sends an audio file from the browser and
// it airs at the next track boundary.
//
// Deliberately NOT a live microphone: radio.liq states "fully pre-produced
// episodes only. No live generation happens here anymore", and reversing that
// would touch the whole playout/mix chain. This route reuses the EXISTING
// request.queue source, so the only new thing is where the file comes from.
//
// Transport: the studio's CSRF guard requires application/json on writes, so
// the browser posts base64 (see lib/audioUpload.js for the validation rules).
// The route's bodyLimit is raised for this one path; every other studio write
// keeps Fastify's default ceiling.
//
// Files land in <dataDir>/dj-uploads -- never in the Plex library, so an
// upload cannot quietly become a permanent track. Anything older than
// DJ_UPLOAD_RETENTION_DAYS is pruned on the next upload (best effort).
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { createLogger } from '../lib/logger.js';
import { decodeAudioPayload, uploadFileName, cleanDisplayName, MAX_UPLOAD_BYTES } from '../lib/audioUpload.js';
import { pushRequestTrack } from '../liquidsoap/requestQueue.js';

const log = createLogger('station');
const DJ_UPLOAD_RETENTION_DAYS = 7;

// base64 is ~4/3 of the raw bytes; leave headroom for the JSON envelope.
const BODY_LIMIT = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 64 * 1024;

function pruneOldUploads(dir) {
  try {
    if (!fs.existsSync(dir)) return;
    const cutoff = Date.now() - DJ_UPLOAD_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true });
      } catch { /* a locked file is not worth failing the upload over */ }
    }
  } catch { /* best effort */ }
}

export function registerStudioDjApi(fastify) {
  fastify.post('/api/dj/upload', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const body = request.body ?? {};
    const decoded = decodeAudioPayload(body.dataBase64);
    if (!decoded.ok) return reply.code(400).send({ ok: false, error: decoded.error });

    const displayName = cleanDisplayName(body.filename) || `web-dj.${decoded.ext}`;
    const title = typeof body.title === 'string' && body.title.trim()
      ? body.title.trim().slice(0, 200)
      : displayName.replace(/\.[^.]+$/, '');
    const artist = typeof body.artist === 'string' && body.artist.trim()
      ? body.artist.trim().slice(0, 200)
      : 'Web DJ';

    const dir = config.paths.djUploadsDir;
    fs.mkdirSync(dir, { recursive: true });
    pruneOldUploads(dir);

    const fileName = uploadFileName(decoded.ext);
    const localPath = path.join(dir, fileName);
    // 'wx' -- never overwrite: the name is random, but a collision must fail
    // loudly rather than silently replace someone's upload.
    try {
      fs.writeFileSync(localPath, decoded.buffer, { flag: 'wx' });
    } catch (err) {
      return reply.code(500).send({ ok: false, error: `Datoteke ni bilo mogoče shraniti (${err.message}).` });
    }

    try {
      const pushed = await pushRequestTrack({
        localPath,
        artist,
        title,
        ratingKey: null, // not a library track: no Plex scrobble for uploads
      });
      if (!pushed.ok) {
        // Keep the disk clean on a failed push -- the dj can simply resend.
        fs.rmSync(localPath, { force: true });
        return reply.code(502).send({ ok: false, error: pushed.error });
      }
      log(`web dj: "${artist} - ${title}" (${displayName}, ${decoded.buffer.length} B) -> request #${pushed.requestId}`);
      return {
        ok: true,
        requestId: pushed.requestId,
        format: decoded.format,
        bytes: decoded.buffer.length,
        displayName,
        note: 'Zaigra na naslednji meji skladbe. Nalaganje ni del knjižnice in se ne scrobbla v Plex.',
      };
    } catch (err) {
      fs.rmSync(localPath, { force: true });
      return reply.code(502).send({
        ok: false,
        error: `Liquidsoap ni dosegljiv (${err.message}). Datoteka ni bila obdržana -- poskusi znova, ko postaja teče.`,
      });
    }
  });
}
