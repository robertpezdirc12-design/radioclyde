// Diagnostics (issue #2 B.1 + B.6): process/stream truth, playlist + metadata
// freshness, the process error ring, real log tails, and the repeat check.
// Everything here is measured server-side; failures render as failures.
import { api } from './api.js';

const el = (id) => document.getElementById(id);

function kv(label, value, cls = '') {
  const row = document.createElement('div');
  row.className = 'kv-row';
  const k = document.createElement('span');
  k.className = 'kv-key';
  k.textContent = label;
  const v = document.createElement('span');
  v.className = `kv-value ${cls}`;
  v.textContent = value;
  row.append(k, v);
  return row;
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${v.toFixed(1)} ${units[u]}`;
}

function fmtWhen(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('sl-SI');
}

// API vrača dan tedna kot angleški ključ ('monday'), ker je to pogodba
// razporeda. Vmesnik ga prevaja tukaj -- enako kot schedule.js -- da v
// slovenskem studiu ne ostane "monday 10:00".
const DAY_LABELS = { monday: 'pon', tuesday: 'tor', wednesday: 'sre', thursday: 'čet', friday: 'pet', saturday: 'sob', sunday: 'ned' };
function dayLabel(weekday) {
  return DAY_LABELS[weekday] ?? weekday ?? '';
}

function playlistKv(container, name, stats) {
  container.append(
    kv(
      name,
      stats.exists ? `${stats.entries} vnosov · posodobljeno ${fmtWhen(stats.mtime)} · ${fmtBytes(stats.sizeBytes)}` : 'manjka',
      stats.exists ? '' : 'bad'
    )
  );
}

export async function loadDiagnostics() {
  let d;
  try {
    d = await api('/api/diagnostics');
  } catch (err) {
    // The 15 s interval below keeps calling this loader for the tab's
    // lifetime, so a blocking alert() would freeze the page on every tick
    // (schedule.js's toast comment documents the alert-freezes-the-tab
    // behavior). The failure instead renders as one honest bad row in the
    // first card; the other cards keep their last-known values, which the
    // row flags as stale. Self-heals on the next successful tick -- and no
    // more unhandled rejection per tick either.
    el('diag-process').replaceChildren(kv('Nalaganje', `napaka pri nalaganju diagnostike: ${err.message}`, 'bad'));
    return;
  }

  el('diag-process').replaceChildren(
    kv('PID', String(d.process.pid)),
    kv('Node', d.process.nodeVersion),
    kv('Čas delovanja', `${Math.floor(d.process.uptimeSec / 3600)}h ${Math.floor((d.process.uptimeSec % 3600) / 60)}m`),
    kv('Pomnilnik RSS', fmtBytes(d.process.rssBytes)),
    kv('Zasedeni heap', fmtBytes(d.process.heapUsedBytes)),
    kv('Platforma', d.process.platform)
  );

  const ice = d.stream.icecast;
  const streamBlock = el('diag-stream');
  streamBlock.replaceChildren(
    kv('Icecast dosegljiv', ice.reachable ? 'da' : 'NE', ice.reachable ? 'ok' : 'bad'),
    kv('Icecast zdrav', ice.reachable && ice.healthy ? 'da' : 'ne / neznano'),
    kv('Poslušalci', ice.listeners === null || ice.listeners === undefined ? 'neznano (ni odgovora s statistiko)' : String(ice.listeners)),
    kv('Mount', d.stream.mount),
    kv('Javna vrata', String(d.stream.publicPort)),
    ...(ice.error ? [kv('Napaka pri preverjanju', ice.error, 'bad')] : [])
  );

  const pl = el('diag-playlists');
  pl.replaceChildren();
  playlistKv(pl, 'now_playing.m3u', d.station.playlists.nowPlaying);
  playlistKv(pl, 'filler.m3u', d.station.playlists.filler);
  pl.append(
    kv('Zadnja posodobitev metapodatkov (now_playing_track.json)', fmtWhen(d.station.lastMetadataUpdate)),
    kv('Predloga pravi, da je na etru', d.station.templateCurrent ? `${d.station.templateCurrent.id} (${dayLabel(d.station.templateCurrent.weekday)} ${d.station.templateCurrent.startTime})` : '—'),
    kv('Okno izpada', d.station.downtime ? `${d.station.downtime.start} – ${d.station.downtime.end}` : 'brez'),
    kv('Časovni pas', d.station.timezone ?? '—')
  );
  if (d.station.nowPlaying?.track?.title) {
    pl.append(kv('Na etru (resnično)', `${d.station.nowPlaying.track.artist} — ${d.station.nowPlaying.track.title}`, 'accent'));
  } else if (d.station.nowPlaying?.dj) {
    pl.append(kv('Na etru (resnično)', `${d.station.nowPlaying.dj} (govorni segment)`, 'accent'));
  } else {
    pl.append(kv('Na etru (resnično)', 'še ni bilo predvajano', 'warn'));
  }

  const rep = el('diag-repeats');
  rep.replaceChildren(
    kv('Okno rotacije', `${d.repeats.windowHours} h`),
    kv('Skladbe, predvajane 2+ krat', String(d.repeats.offenders.length), d.repeats.offenders.length ? 'bad' : 'ok')
  );
  for (const o of d.repeats.offenders.slice(0, 8)) {
    rep.append(kv(`${o.artist} — ${o.title}`, `${o.count}×, nazadnje ${fmtWhen(o.lastPlayedAt)}`, 'bad'));
  }

  // Duo oddaje: konfiguracija + pripravljenost govornih klipov za danes/jutri.
  const duo = d.duoShows ?? { enabled: false, shows: [], manifests: [] };
  const duoEl = el('diag-duo');
  const duoEmpty = el('diag-duo-empty');
  if (!duo.shows?.length) {
    duoEl.replaceChildren();
    duoEmpty.hidden = false;
  } else {
    duoEmpty.hidden = true;
    duoEl.replaceChildren(kv('Omogočeno', duo.enabled ? 'da' : 'ne', duo.enabled ? 'ok' : 'warn'));
    for (const s of duo.shows) {
      duoEl.append(
        kv(s.title || s.id, `${s.anchor} + ${s.cohost}`),
        kv('Banter okna', s.banterWindows?.length
          ? s.banterWindows.map((w) => `${w.atMinutes.map((m) => `:${String(m).padStart(2, '0')}`).join(' in ')} (${w.prompt})`).join(' · ')
          : 'brez')
      );
    }
    for (const m of duo.manifests ?? []) {
      duoEl.append(
        kv(`${m.showId} · ${m.date}`, m.ready ? `pripravljeno — ${m.segments} segmentov` : 'ni še generirano', m.ready ? 'ok' : 'warn')
      );
    }
  }

  const errors = d.errors ?? [];
  el('diag-errors').replaceChildren(
    ...errors.map((e) => {
      const li = document.createElement('li');
      li.textContent = `${fmtWhen(e.at)} [${e.source}] ${e.message}`;
      li.title = e.stack ?? '';
      return li;
    })
  );
  el('diag-errors-empty').hidden = errors.length > 0;

  const logs = el('diag-logs');
  logs.replaceChildren();
  for (const [name, lines] of Object.entries(d.logs ?? {})) {
    const h = document.createElement('h3');
    h.textContent = `${name} (zadnjih ${lines.length} vrstic)`;
    const pre = document.createElement('pre');
    pre.className = 'log-tail';
    pre.textContent = lines.join('\n');
    logs.append(h, pre);
  }
  if (!Object.keys(d.logs ?? {}).length) {
    const p = document.createElement('p');
    p.className = 'empty-note';
    p.textContent = 'Še ni vrstic dnevnika (sveža namestitev ali prazni dnevniki).';
    logs.appendChild(p);
  }
}

export function startDiagnosticsView() {
  loadDiagnostics();
  // The 15 s refresh runs for the rest of the tab's lifetime once the
  // diagnostics view has been opened -- acceptable for an admin tab; clearing
  // it on hashchange-away would churn (app.js re-runs each view's starter on
  // every visit, so the timer would be torn down and re-armed constantly).
  if (!startDiagnosticsView._t) startDiagnosticsView._t = setInterval(loadDiagnostics, 15000);
}
