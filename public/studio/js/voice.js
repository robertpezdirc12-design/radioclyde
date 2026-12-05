// Voice & station scripts status (issue #2 B.5). Read-only -- the mode is a
// config.json decision, and the view states that instead of offering a fake
// toggle. Everything shown is a filesystem/config fact from the server.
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

function boolText(b) {
  return b ? '✓' : '—';
}

export async function loadVoice() {
  let v;
  try {
    v = await api('/api/voice');
  } catch (err) {
    // Same alert-on-error pattern as shows.js -- a failed load must not
    // leave silently stale status cards behind.
    window.alert('Napaka pri nalaganju stanja glasu: ' + err.message);
    return;
  }

  const summary = el('voice-summary');
  summary.replaceChildren(
    kv('Aktivni način', v.mode, 'accent'),
    kv('Znani načini', v.knownModes.join(', ')),
    kv('Edge — privzeti glas', v.edge?.defaultVoice ?? '—'),
    kv('Edge — rezervni glas', v.edge?.fallback ?? '—'),
    kv('espeak — privzeti glas', v.espeak?.defaultVoice ?? '—'),
    kv('Opomba', v.readonlyNote, 'muted wrap')
  );

  const piper = el('voice-piper');
  // piper1-gpl voice keys live in v.piper.dataDir and may legitimately not
  // be downloaded yet (one-time piper.download_voices fetch on first use) --
  // that is a normal state, not a broken path, so it renders neutral.
  const piperModelLabel = v.piper.isKey ? `${v.piper.defaultVoice} (ključ glasu piper1-gpl)` : v.piper.defaultVoice;
  const piperExistsValue = v.piper.modelExists ? '✓' : (v.piper.isKey ? '— (prenese se ob prvi uporabi)' : '—');
  const piperExistsCls = v.piper.modelExists ? 'ok' : (v.piper.isKey ? '' : 'bad');
  piper.replaceChildren(
    kv('Pot do Pythona', v.piper.pythonPath),
    kv('Privzeti model', piperModelLabel),
    kv('Mapa glasovnih podatkov', v.piper.dataDir ?? '—'),
    kv('Datoteka modela obstaja', piperExistsValue, piperExistsCls),
    ...Object.entries(v.piper.personas ?? {}).map(([name, p]) =>
      kv(`Oseba ${name}`, `${p.piperVoice ?? 'privzeto'} (govorec ${p.piperSpeaker ?? 'ni določen'}, datoteka ${p.modelExists === null ? 'privzeta' : boolText(p.modelExists)})`)
    )
  );

  const clips = el('voice-clips');
  const clipRows = [kv('Mapa posnetkov', v.clips.dir), kv('Mapa obstaja', boolText(v.clips.exists), v.clips.exists ? 'ok' : 'bad'), kv('Skupaj posnetkov', String(v.clips.totalClips))];
  for (const [persona, files] of Object.entries(v.clips.personas ?? {})) {
    clipRows.push(kv(`Oseba ${persona}`, `${files.length} posnetkov: ${files.slice(0, 6).join(', ')}${files.length > 6 ? ' …' : ''}`));
  }
  clips.replaceChildren(...clipRows);

  const pg = el('voice-pregen');
  pg.replaceChildren(
    kv('Mapa vnaprej ustvarjenih', v.pregenerated.dir),
    kv('Mapa obstaja', boolText(v.pregenerated.exists), v.pregenerated.exists ? 'ok' : 'bad'),
    kv('Splošni uvod', boolText(v.pregenerated.generalSlots?.['general_open.wav'])),
    kv('Splošni zaključek', boolText(v.pregenerated.generalSlots?.['general_close.wav'])),
    kv('Predaja (vreme)', boolText(v.pregenerated.generalSlots?.['general_handoff_weather.wav'])),
    kv('Posnetki za posamezne skladbe', String(v.pregenerated.trackClips ?? 0))
  );
}

export function startVoiceView() {
  loadVoice();
}
