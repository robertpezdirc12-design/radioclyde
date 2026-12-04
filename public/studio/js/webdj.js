// Web DJ view: pick a file, send it as base64 JSON, hear it at the next
// track boundary. The browser never decides the format or the filename --
// the server reads the magic bytes and rebuilds the name (lib/audioUpload.js).
import { api } from './api.js';

const el = (id) => document.getElementById(id);

function setStatus(text, cls = '') {
  const node = el('dj-status');
  node.textContent = text;
  node.className = `view-hint ${cls}`;
}

function setBusy(busy) {
  el('dj-submit').disabled = busy;
  el('dj-progress').hidden = !busy;
  el('dj-progress').textContent = busy ? 'Prenašam in pošiljam v vrsto …' : '';
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Datoteke ni bilo mogoče prebrati.'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma === -1 ? result : result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

export function startWebDjView() {
  const submit = el('dj-submit');
  if (!submit || submit.dataset.bound === '1') return;
  submit.dataset.bound = '1';

  submit.addEventListener('click', async () => {
    const file = el('dj-file').files?.[0];
    if (!file) {
      setStatus('Najprej izberi zvočno datoteko.', 'is-error');
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      const dataBase64 = await readAsBase64(file);
      const result = await api('/api/dj/upload', {
        method: 'POST',
        body: {
          filename: file.name,
          title: el('dj-title').value,
          artist: el('dj-artist').value,
          dataBase64,
        },
      });
      setStatus(
        `V vrsti (Liquidsoap request #${result.requestId}). ${result.note ?? ''}`.trim(),
        'is-ok'
      );
      el('dj-file').value = '';
      el('dj-title').value = '';
      el('dj-artist').value = '';
    } catch (err) {
      setStatus(err.message, 'is-error');
    } finally {
      setBusy(false);
    }
  });
}
