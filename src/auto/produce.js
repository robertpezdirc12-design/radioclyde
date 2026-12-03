// The auto producer: the no-AI counterpart of generateScript.js's
// runProducerPipeline. Same input contract ({ id, descriptionText,
// durationMinutes, date }) and same outputs (markdown script, tracks, debug
// transcript) -- only the phases differ:
//
//   A. Track selection -- auto/briefQuery.js parses the brief's
//      "## Track Selection" section deterministically, then
//      trackSelection/queue.js's buildTrackQueue() picks real tracks with
//      the auto rules layered on (artist cooldown, popularity mix, decade
//      spread) -- the exact same selection code the AI-mode station uses.
//   B. Research -- none. Facts come from the track's own library metadata
//      (album, year, genre); no Wikipedia fetch, no extraction pass.
//   C+D. Script assembly -- auto/scriptBuilder.js walks the tracklist and
//      renders every spoken line from config templates.
//   E. Review pass -- skipped by construction (templates can't drift).
//
// Written to be called from generateScript.js's mode branch, so the
// scheduler/studio/CLI paths all switch to it through one flag
// (config.autoRadio.enabled) with no other wiring.
import { config } from '../config/index.js';
import { createLogger } from '../lib/logger.js';
import { parseScript, renderScript } from '../script/format.js';
import { loadPersonas } from '../scheduler/promptsUtil.js';
import { buildTrackQueue } from '../producer/trackSelection/queue.js';
import { smartBlocksConfig, findSmartBlock, expandSmartBlock } from '../producer/smartBlocks.js';
import { parseShowBrief } from '../producer/showBrief.js';
import { recordPlayed } from '../producer/history.js';
import { produceTrackQueryDeterministic, parseBriefRubrics, bestGenreMatch } from './briefQuery.js';
import { listGenreTagsAny, listAlbumGenreTagsAny } from './librarySource.js';
import { artistCooldownFilter, popularityShare, timeBlockKey, blockGenrePreference } from './rules.js';
import { buildSegmentsAuto } from './scriptBuilder.js';
import { collectRubricData } from './feeds.js';
import { collectArtistTrivia } from './trivia.js';

const log = createLogger('station');

// Selection-miss classifier for the fallback ladder above: SELECTION_MISS-
// coded errors (webSource / briefQuery / localLibrary) plus the legacy plain
// message forms (queue.js's zero-track outcome). Everything else -- network
// failures, config errors, bugs -- is NOT a selection miss and always
// surfaces unchanged.
function isSelectionMiss(err) {
  if (err?.code === 'SELECTION_MISS') return true;
  return /Could not deterministically resolve a selection|No tracks in the local library match the query|nima skladb za ta izbor|nima izvajalca |resolved zero tracks/.test(
    String(err?.message ?? '')
  );
}

export async function runAutoProducerPipeline({ id, descriptionText, durationMinutes, date }) {
  const debug = {};

  const brief = parseShowBrief(descriptionText, {
    defaultRepeatWindowDays: config.scripts?.defaultRepeatWindowDays ?? 7,
  });
  debug.brief = { ...brief, text: undefined };
  if (!brief.primaryPersona) {
    throw Object.assign(new Error(`Show "${id}"'s brief has no "**Personas:**" line -- at least one persona is required.`), { debug });
  }
  if (!brief.trackSelectionText) {
    throw Object.assign(
      new Error(`Show "${id}"'s brief has no "## Track Selection" section -- required to resolve a real tracklist.`),
      { debug }
    );
  }

  debug.mode = 'auto';

  log(`[${id}] Phase A (auto): resolving track selection deterministically...`);
  const [genreTags, albumGenreTags] = await Promise.all([listGenreTagsAny(), listAlbumGenreTagsAny()]);
  debug.genreTags = genreTags;
  // Selection-miss tolerance: a brief whose selection cannot be parsed at all
  // used to abort the whole show here. The show still has to reach the air,
  // so the fallback ladder below picks the closest honest selection instead --
  // every degradation logged and recorded in debug.selectionFallback.
  let query = null;
  try {
    ({ query } = produceTrackQueryDeterministic({
      trackSelectionText: brief.trackSelectionText,
      genreTags,
      albumGenreTags,
      briefText: descriptionText,
    }));
  } catch (err) {
    if (!isSelectionMiss(err)) throw err;
    log(`[${id}] izbor: odsek "## Track Selection" ni dovolj določen za točen izbor -- uporabim nadomestnega.`);
  }
  debug.trackQuery = query;

  // ONE block resolution per production run, BEFORE Phase A's selection: the
  // same wall-clock truth feeds both the genre steering (preferredGenres
  // below) and, via buildSegmentsAuto's block parameter, the open/close
  // greeting variants. Resolving it once here -- not inside renderSlot (which
  // resolves nothing) and not per slot -- means track selection and speech
  // can never disagree about what time of day it is. Honest caveat carried
  // from rules.js's blockGenrePreference: this is the PRODUCTION-time block
  // (prewarm runs in the downtime window before the slot), not the airtime
  // block, which is exactly the semantics the greeting variants have always
  // documented.
  const block = timeBlockKey();
  debug.timeBlock = block;
  const preferredGenres = blockGenrePreference(block);

  const cooldown = artistCooldownFilter();
  debug.cooldownHours = cooldown.cooldownHours;
  const popularShare = popularityShare();

  // Smart Block reference (P3 #14, LibreTime model): when the brief's Track
  // Selection names a saved block, the block IS the selection -- its own
  // criteria/limit/order expand deterministically instead of the generic
  // duration-fitting queue. Deliberately NOT layered with the auto rules
  // (cooldown/popularShare/decadeSpread/preferredGenres): those rewrite a
  // themed selection to fight repetition across a whole schedule, while a
  // block is an operator-curated unit whose exact shape is the point -- same
  // reason LibreTime smart blocks don't get auto-alterations. Same eligibility
  // rules still apply underneath (recently-played, neverPlay, dedupe,
  // durations), so a block can never schedule what a show could not.
  let trackQueueResult;
  if (query?.smartBlock) {
    // NOTE: this branch's `block` (the saved smart block) deliberately
    // shadows the time-of-day `block` resolved above -- the smart-block path
    // takes none of the auto rules, so the time-of-day block is simply not
    // this branch's business. Renaming it would break test/smartBlocks.test.mjs's
    // structural pin on the expandSmartBlock call, so the shadow stays, with
    // this comment as the guardrail.
    const block = findSmartBlock(query.smartBlock);
    if (!block) {
      const available = smartBlocksConfig().map((b) => b.name).join(', ') || '(none defined)';
      throw Object.assign(
        new Error(
          `Show "${id}"'s brief references smart block "${query.smartBlock}", which is not defined in config.smartBlocks. Available: ${available}.`
        ),
        { debug }
      );
    }
    log(`[${id}] Phase A (auto): expanding smart block "${block.name}"...`);
    trackQueueResult = await expandSmartBlock(block, { repeatWindowDays: brief.repeatWindowDays });
  } else {
    // --- selection fallback ladder ---------------------------------------
    // The web catalog cannot carry named artists or release decades, and
    // some genre requests have no CC BY hits at all. A show that cannot get
    // EXACTLY its brief selection still airs -- with the closest honest
    // fallback, every rung logged. Only SELECTION_MISS errors degrade (the
    // catalog has no match for this selection); transport/programming errors
    // still surface verbatim -- content never swaps silently under a network
    // fault. The brief's exclusions and duration caps carry into every rung,
    // so a fallback can never schedule what the brief forbade.
    const carry = {};
    if (query?.excludeKeywords?.length) carry.excludeKeywords = query.excludeKeywords;
    if (query?.maxTrackDurationSeconds) carry.maxTrackDurationSeconds = query.maxTrackDurationSeconds;
    if (query?.minTrackDurationSeconds) carry.minTrackDurationSeconds = query.minTrackDurationSeconds;

    const attempts = [];
    const seen = new Set();
    const push = (q, note, repeatWindowDays = null) => {
      const key = JSON.stringify([repeatWindowDays, Object.keys(q).sort().map((k) => [k, q[k]])]);
      if (seen.has(key)) return;
      seen.add(key);
      attempts.push({ query: q, note, repeatWindowDays });
    };
    if (query) push({ ...carry, ...query }, null);
    const genreKey = query?.genre ?? bestGenreMatch(String(descriptionText ?? ''), genreTags)?.tag ?? null;
    if (genreKey) push({ ...carry, genre: genreKey }, `nadomestni žanrski izbor "${genreKey}"`);
    push({ ...carry, recentlyAdded: true }, 'nadomestni splošni izbor (ves spletni katalog)');
    // Last resort when the rotation windows have eaten the whole pool (the
    // filler shares it): take the repeat-window hit rather than air an empty
    // show. Loudly logged -- this is the one rung that can repeat a track
    // inside repeatWindowDays.
    push({ ...carry, recentlyAdded: true }, 'nadomestni izbor brez okna ponovitev (bazen izčrpan)', 0);

    let firstError = null;
    for (const attempt of attempts) {
      try {
        const result = await buildTrackQueue({
          ...attempt.query,
          targetDurationMinutes: durationMinutes,
          repeatWindowDays: attempt.repeatWindowDays ?? brief.repeatWindowDays,
          excludeArtists: cooldown.excludeArtists,
          popularShare,
          decadeSpread: config.autoRadio?.rules?.decadeSpread ?? true,
          preferredGenres,
        });
        if (result.tracks.length === 0) {
          firstError ??= Object.assign(new Error(`Track selection for "${id}" resolved zero tracks.`), { code: 'SELECTION_MISS' });
          continue;
        }
        trackQueueResult = result;
        if (attempt.note) {
          log(`[${id}] izbor skladb: ${attempt.note} -- prvotne zahteve katalog ne more upoštevati.`);
          debug.selectionFallback = attempt.note;
        }
        break;
      } catch (err) {
        if (!isSelectionMiss(err)) throw err;
        firstError ??= err;
      }
    }
    if (!trackQueueResult) throw Object.assign(firstError, { debug });
  }
  debug.trackQueueResult = {
    poolSize: trackQueueResult.poolSize,
    estimatedMusicMs: trackQueueResult.estimatedMusicMs,
    estimatedTotalMs: trackQueueResult.estimatedTotalMs,
    targetMs: trackQueueResult.targetMs,
    trackCount: trackQueueResult.tracks.length,
    cooldownExcluded: trackQueueResult.cooldownExcluded ?? 0,
    popularShare: trackQueueResult.popularShare ?? null,
    decadeSpread: trackQueueResult.decadeSpread ?? false,
    smartBlock: trackQueueResult.block?.name ?? null,
    shortfall: trackQueueResult.shortfall ?? null,
    limitNote: trackQueueResult.limitNote ?? null,
    // A4 steering outcome -- null when no preference was configured (or the
    // smart-block branch ran, which deliberately takes no auto rules), so the
    // debug transcript stays honest for AI-parity debugging: an auto run and
    // an AI run with the same inputs differ by exactly what these say.
    preferredGenres: trackQueueResult.preferredGenres ?? null,
    genrePoolMatched: trackQueueResult.genrePoolMatched ?? null,
    genreSteeringApplied: trackQueueResult.genreSteeringApplied ?? null,
    genrePoolBefore: trackQueueResult.genrePoolBefore ?? null,
    genreNeededCount: trackQueueResult.genreNeededCount ?? null,
  };
  const tracks = trackQueueResult.tracks;
  if (tracks.length === 0) {
    throw Object.assign(new Error(`Track selection for "${id}" resolved zero tracks.`), { debug });
  }
  log(
    `[${id}] Phase A done (auto): ${tracks.length} tracks, cooldown excluded ${debug.trackQueueResult.cooldownExcluded}, ` +
      `pool ${trackQueueResult.poolSize}` +
      // Only the generic queue branch reports steering fields: a smart block
      // deliberately takes none of the auto rules, so it must not log a
      // misleading "skipped (null matches)" line just because a preference
      // happens to be configured for that part of the day.
      (!query?.smartBlock && preferredGenres.length > 0
        ? debug.trackQueueResult.genreSteeringApplied
          ? `, genre steering applied ${debug.trackQueueResult.genrePoolBefore} -> ${debug.trackQueueResult.genrePoolMatched}`
          : `, genre steering skipped (${debug.trackQueueResult.genrePoolMatched} matches < ~${debug.trackQueueResult.genreNeededCount} needed)`
        : '') +
      '.'
  );

  log(`[${id}] Phase C+D (auto): rendering template segments...`);

  // Phase B' -- rubrics (ARSO weather / RTV sport / Wikidata on-this-day /
  // P4 #19 music on-this-day), requested by the brief's "Rubrikes:" line.
  // Every source nulls out on failure so the show degrades to fewer segments,
  // never to no show. "Zanimivosti" (P4 #17) is collected SEPARATELY below:
  // its artist half needs the selected tracklist (a fact about whoever is
  // about to play), while its corpus half works offline.
  const rubricNames = parseBriefRubrics(descriptionText);
  const rubricData = rubricNames.length > 0
    ? await collectRubricData({ names: rubricNames, date, seed: `${id}|${date}` })
    : { weather: null, news: null, sport: null, onThisDay: null, onThisDayMusic: null, quiz: null, poll: null, listeners: null };
  if (rubricNames.includes('trivia')) {
    rubricData.trivia = await collectArtistTrivia({ tracks, offline: rubricData.offline ?? false, seed: `${id}|${date}` });
  }
  debug.rubrics = {
    requested: rubricNames,
    resolved: {
      weather: rubricData.weather ? rubricData.weather.station : null,
      news: rubricData.news ? (rubricData.news.count ?? 'po\u0161tena vrstica') : null,
      sport: rubricData.sport ? (rubricData.sport.count ?? 'po\u0161tena vrstica') : null,
      onThisDay: rubricData.onThisDay ? (rubricData.onThisDay.events?.length ?? 'po\u0161tena vrstica') : 0,
      onThisDayMusic: rubricData.onThisDayMusic?.events.length ?? 0,
      quiz: rubricData.quiz?.questions.length ?? null,
      poll: rubricData.poll?.question ?? null,
      listeners: rubricData.listeners?.shouts.length ?? null,
      trivia: rubricData.trivia
        ? { artists: rubricData.trivia.artistFacts.length, general: rubricData.trivia.generalFacts.length }
        : null,
    },
    offline: rubricData.offline ?? false,
  };
  if (rubricNames.length > 0) {
    const trivia = debug.rubrics.resolved.trivia;
    log(`[${id}] rubrics: ${rubricNames.join(', ')} -> weather=${debug.rubrics.resolved.weather ?? 'off'}, ` +
      `news=${debug.rubrics.resolved.news ?? 'off'}, sport=${debug.rubrics.resolved.sport ?? 'off'}, obzorje=${debug.rubrics.resolved.onThisDay}, ` +
      `obzorjeGlasba=${debug.rubrics.resolved.onThisDayMusic}` +
      (trivia ? `, zanimivosti=${trivia.artists} artist + ${trivia.general} general` : '') +
      (debug.rubrics.resolved.quiz != null ? `, kviz=${debug.rubrics.resolved.quiz}` : '') +
      (debug.rubrics.resolved.poll != null ? ', anketa=aktivna' : '') +
      (debug.rubrics.resolved.listeners != null ? `, poslusalci=${debug.rubrics.resolved.listeners}` : ''));
  }

  const { segments } = buildSegmentsAuto({ tracks, brief, showId: id, date, rubricData, block });
  debug.segments = segments.length;
  log(`[${id}] Phase D done (auto): ${segments.length} segments assembled (time block: ${block ?? 'n/a'}).`);

  const knownRatingKeys = new Map(tracks.map((t) => [String(t.ratingKey), t]));
  const title = brief.title || id;
  const markdown = renderScript({ title, durationMinutes, segments });
  const validation = parseScript(markdown, {
    requiredDurationMinutes: durationMinutes,
    personas: loadPersonas(),
    knownRatingKeys,
  });
  debug.validation = validation.ok
    ? { ok: true, warnings: validation.warnings }
    : { ok: false, issues: validation.issues, warnings: validation.warnings };
  if (!validation.ok) {
    log(`[${id}] WARNING: validation issues (written anyway): ${validation.issues.join(' | ')}`);
  }
  if (validation.warnings?.length) {
    log(`[${id}] NOTE: ${validation.warnings.join(' | ')}`);
  }

  return { markdown, tracks, debug };
}

// Called by generateScript.js right after its own recordPlayed loop would
// run in AI mode -- same recording rule (only at finalization), same entry
// shape, so artist cooldown and station-wide repeat exclusion see auto-mode
// shows exactly like AI-mode ones.
export function recordAutoPlayedTracks(tracks, showId) {
  for (const track of tracks) {
    recordPlayed({ ratingKey: track.ratingKey, artist: track.artist, title: track.title, album: track.album }, showId);
  }
}
