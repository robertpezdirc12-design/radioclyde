// Ozek zaslon + slovenščina v studiu.
//
// Dve stvari, ki sta se v praksi pokazali kot težavi:
//  1. Pod 720 px se je stranska vrstica zložila v stolpec in zavzela celoten
//     prvi zaslon (11 povezav + 3 skupine + gumb nazaj), zato je bilo do
//     vsebine vedno treba scrollati.
//  2. V pogledu Glas so ostali angleški nizi ("Known modes", "Note").
//
// Testi so statični (beremo datoteke) -- ne poganjajo brskalnika, zato ne
// potrebujejo strežnika, hkrati pa preprečijo, da bi se oba popravka tiho
// razveljavila ob kasnejšem urejanju CSS-a ali prevodov.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');

const css = read('public/studio/style.css');
const appJs = read('public/studio/js/app.js');
const voiceJs = read('public/studio/js/voice.js');
const studioHtml = read('public/studio/index.html');

// Izreži natanko blok @media (max-width: 720px) { ... }, da trditve ne
// ujamejo pravil iz drugih delov datoteke.
function mediaBlock(source, query) {
  const start = source.indexOf(query);
  assert.notEqual(start, -1, `media query not found: ${query}`);
  let i = source.indexOf('{', start);
  let depth = 0;
  for (let j = i; j < source.length; j += 1) {
    if (source[j] === '{') depth += 1;
    else if (source[j] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(i + 1, j);
    }
  }
  throw new Error(`unbalanced braces after ${query}`);
}

const narrow = mediaBlock(css, '@media (max-width: 720px)');

test('ozek zaslon: stranska vrstica je lepljiv trak, ne polni zaslon', () => {
  assert.match(narrow, /\.sidebar\s*\{[^}]*position:\s*sticky/, 'sidebar must stick instead of pushing content down');
  assert.match(narrow, /\.sidebar\s*\{[^}]*top:\s*0/, 'sticky needs top: 0');
  // Vodoravna navigacija: ena vrstica z drsenjem, ne stolpec vseh povezav.
  assert.match(narrow, /\.nav-list\s*\{[^}]*flex-direction:\s*row/);
  assert.match(narrow, /\.nav-list\s*\{[^}]*overflow-x:\s*auto/);
  // Skupine so v vodoravnem traku samo šum.
  assert.match(narrow, /\.nav-group\s*\{\s*display:\s*none/);
});

test('ozek zaslon: vsebina se začne takoj pod glavo', () => {
  // Skupna višina glave (blagovna znamka + ena vrstica povezav) mora ostati
  // majhna; 87 px je izmerjena vrednost v brskalniku pri 360-720 px.
  assert.match(narrow, /\.content\s*\{[^}]*padding:\s*1\.25rem 1rem 3rem/);
  assert.match(narrow, /\.brand br\s*\{\s*display:\s*none/, 'brand must fold onto one line');
  assert.match(narrow, /h1\s*\{[^}]*font-size:\s*1\.2rem/);
});

test('ozek zaslon: široke tabele drsijo znotraj kartice, ne prelijejo strani', () => {
  assert.match(narrow, /\.card:has\(> \.data-table\)\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(narrow, /\.data-table th\s*\{\s*white-space:\s*nowrap/);
});

test('ozek zaslon: par oznaka/vrednost se zloži, da ni 220 px praznine', () => {
  assert.match(narrow, /\.kv-row\s*\{\s*flex-direction:\s*column/);
  assert.match(narrow, /\.kv-key\s*\{\s*width:\s*auto/);
});

test('aktivna povezava se v vodoravnem traku samodejno pripelje v vidno polje', () => {
  assert.match(appJs, /scrollIntoView\(\{\s*block:\s*'nearest',\s*inline:\s*'center'\s*\}\)/);
  // Zamah roba se mora računati iz dejanskega scrollLeft, ne biti vedno vklopljen.
  assert.match(appJs, /classList\.toggle\('can-left'/);
  assert.match(appJs, /classList\.toggle\('can-right'/);
  assert.match(css, /\.nav-list\.can-right\s*\{/);
});

test('pogled Glas je v celoti v slovenščini', () => {
  for (const english of ['Known modes', 'Edge default voice', 'Edge fallback',
    'espeak default voice', "'Note'", 'Python path', 'Default model',
    'Voice data dir', 'Model file exists', 'Clips dir', 'Dir exists',
    'Total clips', 'Pregenerated dir', 'General open', 'General close',
    'General handoff', 'Track-specific clips', 'Persona ']) {
    assert.ok(!voiceJs.includes(english), `voice.js still contains English label: ${english}`);
  }
  for (const slovenian of ['Znani načini', 'Opomba', 'Pot do Pythona', 'Privzeti model',
    'Mapa posnetkov', 'Skupaj posnetkov', 'Mapa vnaprej ustvarjenih']) {
    assert.ok(voiceJs.includes(slovenian), `voice.js is missing Slovenian label: ${slovenian}`);
  }
});

test('studio chrome nima več angleških ostankov', () => {
  for (const english of ['Search shows...', 'No requests yet.', 'Search artist / title / album...',
    'No process-level errors recorded.', '>Library<']) {
    assert.ok(!studioHtml.includes(english), `index.html still contains: ${english}`);
  }
  // Gumb "Poslušalec" mora imeti ovito oznako, da se na 360 px skrajša v puščico.
  assert.match(studioHtml, /<span class="back-label">Poslušalec<\/span>/);
});