// The studio's own Basic Auth realm -- a second, independent hook from
// src/server/auth.js's public-site one (deliberately not shared: reusing
// config.web.listeners would let a regular stream listener log into the
// studio). Registered as a Fastify plugin scoped to the /studio prefix in
// src/server/index.js, so this is also where every other studio route
// module gets wired in.
//
// Unlike auth.js, this does NOT bypass on trustedNetworks -- studio access
// always requires the studio password, since it's a write-access control
// surface, not just stream listening. Password-only (no additional
// trusted-network requirement) is the deliberate choice for now, over what's
// currently plain HTTP -- worth revisiting once the Cloudflare Tunnel
// mentioned in auth.js's comments adds TLS.
import { config } from '../config/index.js';
import { credentialEqual } from '../lib/credentialEqual.js';
import { normalizeRole, roleAtLeast, requiredStudioRole } from '../lib/studioRoles.js';
import { registerStudioStaticRoutes } from './studioStatic.js';
import { registerStudioShowsApi } from './studioShowsApi.js';
import { registerStudioScheduleApi } from './studioScheduleApi.js';
import { registerStudioPromptsApi } from './studioPromptsApi.js';
import { registerStudioOnAirApi } from './studioOnAirApi.js';
import { registerStudioRequestsApi } from './studioRequestsApi.js';
import { registerStudioDiagnosticsApi } from './studioDiagnosticsApi.js';
import { registerStudioLibraryApi } from './studioLibraryApi.js';
import { registerStudioVoiceApi } from './studioVoiceApi.js';
import { registerStudioAnalyticsApi } from './studioAnalyticsApi.js';
import { registerStudioPodcastRoutes } from './studioPodcastApi.js';
import { registerStudioPushRoutes } from './studioPushApi.js';
import { registerStudioArchivesApi } from './studioArchivesApi.js';
import { registerStudioMcpApi } from './studioMcpApi.js';
import { registerStudioDjApi } from './studioDjApi.js';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Shared Basic-auth parsing + studio-credential check. Exported because the
// public API surface has exactly two endpoints (POST /api/polls, POST
// /api/polls/close -- see pollsApi.js) that are OWNER actions despite living
// on the listener-authenticated surface; they gate on these same studio
// credentials instead of getting their own realm. A listener credential must
// not be able to open or close a poll.
export function parseBasicAuth(header) {
  if (!header || !header.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8');
  const sepIndex = decoded.indexOf(':');
  if (sepIndex === -1) return null;
  return { username: decoded.slice(0, sepIndex), password: decoded.slice(sepIndex + 1) };
}

export function studioUserFor(username, password) {
  // credentialEqual: constant-time compare (see lib/credentialEqual.js).
  // Returning the whole user (not just a boolean) lets ONE auth lookup serve
  // both authentication and the role check in the same onRequest hook.
  return (config.studio.users ?? []).find(
    (u) => credentialEqual(u.username, username) && credentialEqual(u.password, password)
  ) ?? null;
}

export function studioCredentialsValid(username, password) {
  return studioUserFor(username, password) !== null;
}

// OWNER actions on the listener-authenticated surface (poll open/close) call
// into this, so a dj credential cannot silently acquire owner powers there.
export function studioOwnerValid(username, password) {
  const user = studioUserFor(username, password);
  return user !== null && roleAtLeast(user.role, 'owner');
}

function unauthorized(reply) {
  reply.header('WWW-Authenticate', 'Basic realm="radioclyde-studio"').code(401).send('Unauthorized');
}

function forbidden(reply, needed) {
  reply.code(403).send({
    error: `Za to dejanje je potrebna vloga ${needed}.`,
  });
}

export async function registerStudioRoutes(fastify) {
  fastify.addHook('onRequest', async (request, reply) => {
    const creds = parseBasicAuth(request.headers.authorization);
    if (!creds) return unauthorized(reply);
    const user = studioUserFor(creds.username, creds.password);
    if (!user) return unauthorized(reply);
    // One check for all 40 studio routes. Required role derives from method
    // + path; a missing role on the user means owner (legacy configs keep
    // working exactly as before).
    request.studioUser = { username: user.username, role: normalizeRole(user.role) };
    const needed = requiredStudioRole(request.method, request.url);
    if (!roleAtLeast(user.role, needed)) return forbidden(reply, needed);
  });

  // CSRF mitigation: a browser auto-replays cached Basic Auth credentials on
  // any same-origin request regardless of which page initiated it (there's
  // no session/cookie here, so no SameSite protection applies either). A
  // plain HTML form submission can't set a non-form Content-Type, and a
  // cross-origin fetch() sending JSON would need CORS headers this app never
  // sends -- so requiring (and rejecting anything but) application/json on
  // every write is a cheap, effective block on both.
  fastify.addHook('preHandler', async (request, reply) => {
    if (!WRITE_METHODS.has(request.method)) return;
    const contentType = request.headers['content-type'] || '';
    if (!contentType.startsWith('application/json')) {
      return reply.code(415).send({ error: 'Content-Type must be application/json' });
    }
  });

  // Who am I: lets the studio chrome say which role is active and hide
  // views the server would reject anyway. The server remains the authority;
  // this is only a readability cue, never a security boundary.
  fastify.get('/api/me', async (request) => ({
    username: request.studioUser?.username ?? null,
    role: request.studioUser?.role ?? 'owner',
  }));

  // Web DJ (Faza 3a): a dj uploads an audio file that airs through the
  // EXISTING request.queue source -- no radio.liq change, no live mic.
  // Required role is 'dj' (see lib/studioRoles.js): /api/dj is not on the
  // owner-only list, so a dj may use it while viewers still cannot write.
  registerStudioDjApi(fastify);

  registerStudioStaticRoutes(fastify);
  registerStudioShowsApi(fastify);
  registerStudioScheduleApi(fastify);
  registerStudioPromptsApi(fastify);
  registerStudioOnAirApi(fastify);
  registerStudioRequestsApi(fastify);
  registerStudioDiagnosticsApi(fastify);
  registerStudioLibraryApi(fastify);
  registerStudioVoiceApi(fastify);
  registerStudioAnalyticsApi(fastify);
  registerStudioPodcastRoutes(fastify);
  registerStudioPushRoutes(fastify);
  // Hourly-archive browser (GET/DELETE /studio/api/archives*): the disk
  // under <dataDir>/archive/ is the truth, the routes only read/remove
  // whole day dirs -- see studioArchivesApi.js.
  registerStudioArchivesApi(fastify);
  // Oddaljeni MCP prenos (POST /studio/api/mcp, privzeto izklopljen): edini
  // studio modul, ki je registriran PREK fastify.register namesto z golo
  // klicjo. Razlog je encapsulacija: modul znotraj svojega obsega doda LASTEN
  // nizovni parser za application/json (protocol.js mora biti edini lastnik
  // JSON-RPC semantik -- pokvarjen JSON odgovori -32700 iz jedra), gola klic
  // pa bi ta parser razlila na VSE studio rute zgoraj. fastify.register
  // zgradi svoj obseg (kopija parserjev), predpona /studio se podeduje, pot
  // znotraj modula je brez lastne predpone (lekcija 17-b) in await ni
  // potreben -- cel /studio vtičnik se že awaited v index.js.
  fastify.register(registerStudioMcpApi);
}
