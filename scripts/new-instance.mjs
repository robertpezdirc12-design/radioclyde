#!/usr/bin/env node
// Creates a second, fully isolated station instance from this checkout.
//
// WHY A COPY AND NOT JUST A CONFIG: radio.liq pulls its generated extras in
// with a STATIC `%include "streams.liq"`, resolved next to the script. Two
// processes sharing one liquidsoap/ directory would overwrite each other's
// Opus/FLAC/archive mounts. A copy per instance is the honest fix; this
// script makes that copy reproducible instead of a manual checklist.
//
// What it does, in order:
//   1. validates the target directory (must be absent or empty)
//   2. picks free ports (web / icecast / telnet) -- or verifies the ones given
//   3. copies the checkout (skipping .git, runtime data, backups)
//   4. writes an instance config derived from the current config.json
//   5. creates the instance dataDir
//   6. prints the exact start commands and a systemd unit skeleton
//
// It never touches the source checkout and never overwrites an existing
// instance.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['.git', 'data', 'sample-data', 'backups', 'node_modules/.cache']);

export function slugify(name) {
  const slug = String(name ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || 'instance';
}

export function portFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

export async function findFreePort(start, used = new Set()) {
  for (let port = start; port < start + 200; port += 1) {
    if (used.has(port)) continue;
    if (await portFree(port)) return port;
  }
  throw new Error(`Ni proste pristanišča v obsegu ${start}–${start + 199}.`);
}

// Pure: derives the instance config from the current one. Everything that
// identifies the station is replaced; everything that describes shared
// content (Plex, music library, weather) is inherited on purpose.
export function buildInstanceConfig(base, { dataDir, webPort, icecastPort, telnetPort, mount, name }) {
  const next = JSON.parse(JSON.stringify(base));
  next.dataDir = dataDir;
  next.web = { ...next.web, port: webPort };
  next.icecast = { ...next.icecast, port: icecastPort, mount };
  // Public URL must be recomputed: keeping the source station's would
  // advertise the wrong stream to TuneIn/Discord/webhooks.
  delete next.icecast.publicStreamUrl;
  next.liquidsoap = { ...next.liquidsoap, telnetPort };
  next.broadcast = { ...next.broadcast, publicStreamUrl: null };
  if (next.backup) next.backup = { ...next.backup, dir: path.join(dataDir, 'backups') };
  if (name) next.autoRadio = { ...next.autoRadio, stationName: name };
  return next;
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else fs.copyFileSync(from, to);
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    out[key] = value;
  }
  return out;
}

function systemdUnit({ dir, name, configPath }) {
  const slug = slugify(name);
  return `[Unit]
Description=Radioclyde instance: ${name}
After=network.target

[Service]
Type=simple
WorkingDirectory=${dir}
Environment=RADIOCLYDE_HOME=${dir}
Environment=RADIOCLYDE_CONFIG=${configPath}
ExecStart=/usr/bin/env node ${path.join(dir, 'src/server/index.js')}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const name = typeof args.name === 'string' ? args.name : 'Radio B';
  const dir = path.resolve(typeof args.dir === 'string' ? args.dir : path.join(REPO, '..', `${path.basename(REPO)}-b`));

  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
    console.error(`Ciljna mapa ni prazna: ${dir}`);
    console.error('Izberi drugo pot ali jo najprej odstrani. Obstajajoče instance ne prepisujem.');
    process.exitCode = 1;
    return;
  }

  const basePath = fs.existsSync(path.join(REPO, 'config.json'))
    ? path.join(REPO, 'config.json')
    : path.join(REPO, 'config.example.json');
  const base = JSON.parse(fs.readFileSync(basePath, 'utf8'));
  const slug = slugify(name);
  const dataDir = path.join(dir, 'data');

  const webPort = Number(args['web-port']) || (await findFreePort((base.web?.port ?? 8000) + 1));
  const icecastPort = Number(args['icecast-port']) || (await findFreePort((base.icecast?.port ?? 8001) + 1, new Set([webPort])));
  const telnetPort = Number(args['telnet-port']) || (await findFreePort((base.liquidsoap?.telnetPort ?? 1234) + 1, new Set([webPort, icecastPort])));

  for (const [label, port] of [['web', webPort], ['icecast', icecastPort], ['telnet', telnetPort]]) {
    if (!(await portFree(port))) {
      console.error(`Pristanišče ${port} (${label}) je že zasedeno. Izberi drugo z --${label}-port.`);
      process.exitCode = 1;
      return;
    }
  }

  const dryRun = args['dry-run'] === true;
  if (dryRun) {
    console.log('--dry-run: nič ne kopiram in ne pišem.');
    console.log(`  cilj:    ${dir}`);
    console.log(`  config:  ${path.join(dir, 'config.json')}`);
    console.log(`  podatki: ${dataDir}`);
    console.log(`  web:     ${webPort}`);
    console.log(`  icecast: ${icecastPort}, mount /stream-${slug}`);
    console.log(`  telnet:  ${telnetPort}`);
    return;
  }

  console.log(`Kopiram kodo v ${dir} …`);
  copyTree(REPO, dir);

  const config = buildInstanceConfig(base, {
    dataDir,
    webPort,
    icecastPort,
    telnetPort,
    mount: `/stream-${slug}`,
    name,
  });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  fs.mkdirSync(path.join(dataDir, 'dj-uploads'), { recursive: true });

  const unit = systemdUnit({ dir, name, configPath });
  const unitPath = path.join(dir, `${slug}.service`);
  fs.writeFileSync(unitPath, unit, 'utf8');

  console.log('');
  console.log('Instanca je pripravljena.');
  console.log(`  mapa:        ${dir}`);
  console.log(`  config:      ${configPath}`);
  console.log(`  podatki:     ${dataDir}`);
  console.log(`  web:         http://localhost:${webPort}`);
  console.log(`  icecast:     ${icecastPort}, mount ${config.icecast.mount}`);
  console.log(`  telnet:      ${telnetPort}`);
  console.log('');
  console.log('Zaženi ročno:');
  console.log(`  RADIOCLYDE_CONFIG=${configPath} RADIOCLYDE_HOME=${dir} node ${path.join(dir, 'src/server/index.js')}`);
  console.log('');
  console.log('Ali kot storitev:');
  console.log(`  sudo cp ${unitPath} /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now ${slug}`);
  console.log('');
  console.log('OPOZORILO: nova instanca je dobila KOPIJO uporabniških imen in gesel.');
  console.log('Zamenjaj jih v config.json (web.listeners, studio.users), preden jo izpostaviš.');
  console.log('Vsaka instanca potrebuje tudi svoj Icecast (isti icecast.xml ne more streči dveh mountov z istim virom).');
}

// pathToFileURL, not string concatenation: on Windows argv[1] is
// C:\...\new-instance.mjs while import.meta.url is file:///C:/..., so the
// naive comparison silently never runs main().
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`NAPAKA: ${err.message}`);
    process.exitCode = 1;
  });
}
