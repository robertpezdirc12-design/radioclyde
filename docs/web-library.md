# Spletna knjižnica (ccMixter, samo CC BY)

Vir glasbe brez ročnega nalaganja datotek: skladbe pridejo z interneta
(ccMixter query API), vendar **šele po ročni odobritvi** stopijo v rotacijo.

## Zakaj ta oblika

- **Samo CC BY (Creative Commons Attribution).** Filter `lic=by` ccMixter
  izvršuje na strežniku (preverjeno: vsi rezultati so "Attribution",
  `lic=by-nc` zavrne z "invalid license argument"), `webLibrary.js` pa
  licenco preveri še enkrat, preden sploh zapiše datoteko na disk.
- **Ročni pregled ni birokracija.** ccMixter v svoji dokumentaciji opozarja,
  da lahko naložba vsebuje tudi tuje sampe brez dovoljenja. Zato prenos
  (ukaz `fetch`) polni samo mapo `web-inbox/`; v glasbeno knjižnico gre
  skladba šele z ukazom `approve`.
- **Polna sled licence.** Vsaka skladba hrani: naslov, izvajalca, povezavo
  do izvirne strani na ccMixter, povezavo do licence, in sestavljeno navedbo
  avtorja. Zapis je v `dataDir/web-tracks.json` (ledger) in v datoteki
  `*.credits.json` ob zvočni datoteki.

## Uporaba

```bash
# znotraj kontejnerja (ali kjerkoli je config.json):
node src/cli/webLibraryCli.js search  --tags rock --limit 10   # poglej kandidate
node src/cli/webLibraryCli.js fetch   --tags rock --limit 5    # prenesi v web-inbox
node src/cli/webLibraryCli.js list                             # sled + licence
node src/cli/webLibraryCli.js approve <id|all>                 # EDINA pot do etra
node src/cli/webLibraryCli.js reject  <id>                     # zavrni
```

Odobrena skladba se premakne v `music/web/<tag>/` (npr. `music/web/rock/`),
kjer jo obstoječa knjižnica poišče po imenu mape kot žanr "rock" -- oddaje
in filler jo izberejo brez vsake spremembe urnika, skript ali glasu.

## Samodejno polnjenje mape z odobritvami (opt-in)

V `config.json`:

```json
"webLibrary": {
  "enabled": true,
  "tags": "rock",
  "lic": "by",
  "batchSize": 5,
  "checkIntervalMinutes": 360,
  "apiBase": "https://ccmixter.org/api/query"
}
```

Scheduler job `web_inbox` **samo polni** mapo `web-inbox/`; odobritev ostane
ročna. Brez bloka (ali z `enabled: false`) se ne zgodi nič.

## Omejitve, pošteno

- Skladbe s ccMixterja nimajo letnice izdaje -- oddaje, ki filtrirajo po
  desetletju (`- decade: 1960`) ali po konkretnem izvajalcu, spletna
  knjižnica ne more zapolniti; zapolni žanrske oddaje in filler.
- Dolge skladbe (> 300 s) oddaje izločijo same (show cap), ostanejo pa
  veljavne za filler (cap 600 s). Čas trajanja je viden v `list`.
- Navedba avtorja je obvezna: `attribution` v ledgerju je točno to, kar je
  potrebno objaviti (na strani / v zgodovini predvajanja).
## Audius — drugi katalog (od 2026-12-03, vklopil upravljavec)

Za razširitev bazena skladb (27 oddaj/dan × 7 skladb presega majhen CC BY
katalog) je vklopljen tudi **Audius** prek uradnega API-ja
(`config.webLibrary.audius`: `apiBase`, `apiKey`, `token`, `limit`).

**Licenčna resnica — preberite:** skladbe na Audius NISO Creative Commons.
Naložijo jih njihovi nosilci pravic in se predvajajo pod Audius pogoji
(https://audius.co/terms). Vsaka datoteka zato dobi stransko datoteko z
zapisom „Audius (vse pravice pri ustvarjalcu)" — nikoli se ne napiše CC
zahtevka. ccMixter ostaja CC BY z vsemi zahtevanimi navedbami; mešanica obeh
je vrtoglava odločitev upravljavca, zapis pa je pri vsaki skladbi točen.

- Prenos teče samo prek API-ja z vašim žetonom (ne s spletnih strani).
- Če Audius ni dosegljiv, se oddaja napolni iz ccMixter (dnevnik to zapiše).
- `webLibraryCli.js purge <id>` skladbo odstrani in trajno blokira.
