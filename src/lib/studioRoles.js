// Studio role policy -- pure logic, deliberately with NO import of config.
// That keeps it unit-testable without rewriting the live config.json and
// makes the rules readable in one place instead of scattered over 40 routes.
//
// Roles are a simple ladder: viewer reads, dj produces, owner controls the
// station. An entry with NO `role` (every config written before this module
// existed) is treated as owner -- backwards compatibility is not optional
// here: a station must never lock its owner out after an upgrade.
//
// The ladder is checked with >=, so a viewer never writes, a dj never opens
// diagnostics/MCP/voice, and an owner keeps everything exactly as before.

export const ROLE_RANK = Object.freeze({ viewer: 0, dj: 1, owner: 2 });

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Write surfaces reserved for the station owner. Everything else that is a
// write (shows, schedule, requests, on-air skip/force-next) belongs to a dj.
// Path prefixes are matched against the URL with the /studio prefix removed,
// so this same function works for the studio plugin and for the two OWNER
// poll endpoints on the listener-authenticated surface.
const OWNER_WRITE_PREFIXES = [
  '/api/mcp',
  '/api/voice',
  '/api/push',
  '/api/archives',
  '/api/diagnostics',
  '/api/personas',
  '/api/podcast',
];

export function normalizeRole(value) {
  return Object.hasOwn(ROLE_RANK, value) ? value : 'owner';
}

export function roleAtLeast(role, required) {
  const have = ROLE_RANK[normalizeRole(role)];
  const need = ROLE_RANK[normalizeRole(required)];
  return have >= need;
}

export function requiredStudioRole(method, url) {
  const path = String(url ?? '').split('?')[0].replace(/^\/studio(?=\/|$)/, '') || '/';
  if (!WRITE_METHODS.has(String(method ?? '').toUpperCase())) return 'viewer';
  return OWNER_WRITE_PREFIXES.some(
    (p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}:`)
  )
    ? 'owner'
    : 'dj';
}
