#!/usr/bin/env node
// Web library CLI -- the human review gate for task A (ccMixter CC BY).
//
//   node src/cli/webLibraryCli.js search  [--tags rock] [--limit 10]
//   node src/cli/webLibraryCli.js fetch   [--tags rock] [--limit 5]
//   node src/cli/webLibraryCli.js list    [pending|approved|rejected]
//   node src/cli/webLibraryCli.js approve <id ...|all>
//   node src/cli/webLibraryCli.js reject  <id ...>
//
// Deliberate split: `fetch` only stocks the review inbox (web-inbox/),
// `approve` is the single act that moves a track into the on-air library.
// ccMixter warns that uploaders can attach uncleared samples, so nothing
// airs on the strength of the API filter alone -- a person looks at each
// track (here: title, artist, source link, license) and approves it.
import {
  searchCcMixter,
  fetchIntoInbox,
  listTracks,
  approveTrack,
  rejectTrack,
  webInboxDir,
  webLedgerPath,
} from '../auto/webLibrary.js';
import { scanCache, purgeCachedTrack, addToBlocklist } from '../auto/webSource.js';

function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : fallback;
}

function positional() {
  // Everything after the command word, minus --flags and their values.
  return process.argv.slice(3).filter((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--'));
}

function printEntry(e) {
  console.log(`  [${e.status.padEnd(8)}] ${e.id}  ${e.title} -- ${e.artist}`);
  console.log(`             izvirnik: ${e.sourceUrl}`);
  console.log(`             licenca:  ${e.licenseName} ${e.licenseUrl}`);
  console.log(`             navedba:  ${e.attribution}`);
}

const cmd = process.argv[2] ?? 'help';
const tags = flag('tags', 'rock');
const limit = Number(flag('limit', cmd === 'fetch' ? '5' : '10'));

try {
  if (cmd === 'search') {
    const found = await searchCcMixter({ tags, limit });
    console.log(`ccMixter CC BY iskanje (tags=${tags}, limit=${limit}) -- ${found.length} zadetkov:\n`);
    for (const e of found) printEntry({ ...e, status: 'kandidat' });
  } else if (cmd === 'fetch') {
    const added = await fetchIntoInbox({ tags, limit });
    console.log(`V mapo z odobritvami preneseno ${added.length} skladb (meja: ${limit}):\n`);
    for (const e of added) printEntry(e);
    console.log(`\nMapa z odobritvami: ${webInboxDir()}`);
    console.log('Skladbe SE NE predvajajo, dokler jih ne odobris:  node src/cli/webLibraryCli.js approve <id|all>');
  } else if (cmd === 'list') {
    const status = positional()[0];
    const rows = listTracks(status);
    console.log(`Sled knjižnice (${webLedgerPath()}) -- ${rows.length} vnosov${status ? ` s statusom ${status}` : ''}:\n`);
    for (const e of rows) printEntry(e);
  } else if (cmd === 'approve') {
    const args = positional();
    if (args.length === 0) throw new Error('uporaba: approve <id ...|all>');
    const ids = args[0] === 'all' ? listTracks('pending').map((e) => e.id) : args;
    if (ids.length === 0) {
      console.log('Ni čakajočih skladb za odobritev.');
    }
    for (const id of ids) {
      const e = approveTrack(id);
      console.log(`ODOBRENO: "${e.title}" -- ${e.artist}  ->  ${e.libraryPath}`);
    }
    console.log(`\nOdobreno ${ids.length} skladb. Tekoči proces knjižnice jih vidi do 5 minut (TTL cache) ali takoj po:\n  docker compose -f deploy/windows/compose.yml restart app`);
  } else if (cmd === 'reject') {
    const args = positional();
    if (args.length === 0) throw new Error('uporaba: reject <id ...>');
    for (const id of args) {
      const e = rejectTrack(id);
      // Blocked as well: an auto-sourced station re-queries the catalog, and
      // a track the operator rejected must never arrive through the other
      // (automatic) path.
      addToBlocklist(e.id, { title: e.title, artist: e.artist, via: 'reject' });
      console.log(`ZAVRNJENO in blokirano: "${e.title}" -- ${e.artist}`);
    }
  } else if (cmd === 'cache') {
    const rows = scanCache();
    console.log(`Medpomnilnik spletne knjižnice -- ${rows.length} skladb (ratingKey za purge):\n`);
    for (const e of rows) {
      console.log(`  ${e.ratingKey}  ${e.artist} - ${e.title}  (${Math.round(e.durationMs / 1000)} s)`);
      if (e.web?.sourceUrl) console.log(`             izvirnik: ${e.web.sourceUrl} | licenca: ${e.web.licenseUrl}`);
    }
  } else if (cmd === 'purge') {
    const args = positional();
    if (args.length === 0) throw new Error('uporaba: purge <ratingKey ...>  (ratingKey-je pokaže ukaz cache)');
    for (const id of args) {
      const e = purgeCachedTrack(id);
      console.log(`ODSTRANJENO in blokirano: "${e.title}" -- ${e.artist}`);
    }
  } else {
    console.log(`Web library CLI (ccMixter, samo CC BY -- ročni pregled pred rotacijo)

  search  [--tags rock] [--limit 10]   pokaži kandidate (nič se ne prenese)
  fetch   [--tags rock] [--limit 5]    prenesi v mapo z odobritvami (web-inbox)
  list    [pending|approved|rejected]  pokaži sled z licencami in navedbami
  approve <id ...|all>                 odobri -> skladba gre v glasbeno knjižnico
  reject  <id ...>                     zavrni -> odstrani + blokiraj za vselej
  cache                                pokaži, kaj je v spletnem medpomnilniku
  purge   <ratingKey ...>              odstrani iz medpomnilnika + blokiraj

Edina pot do etra je ukaz approve. Vse skladbe so CC BY (navedba avtorja
obvezna); sled z izvirnikom in licenco je v ${webLedgerPath()}.`);
  }
} catch (err) {
  console.error(`NAPAKA: ${err.message}`);
  process.exitCode = 1;
}