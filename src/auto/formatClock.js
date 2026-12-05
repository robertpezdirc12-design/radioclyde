// Format Clock (Hot Clock) engine for duo-host shows.
// Builds an hour-by-hour slot plan from a show schema.
// Pure functions, no config import — testable in isolation.

/**
 * Build a single hour's slot plan (array of slots with atSec, type, role, durSec, prompt).
 * @param {number} hourOfDay - 0-23
 * @param {Object} show - duoShow schema (from config.duoShows.shows[])
 * @returns {Array<Object>} slots sorted by atSec
 */
export function buildHourClock(hourOfDay, show) {
  const { duoFormat } = show;
  const { benchmarks, banterWindows } = duoFormat;
  const slots = [];

  // Helper: add a slot
  const add = (atSec, type, role, durSec, prompt, meta = {}) => {
    slots.push({ atSec, type, role, durSec, prompt, meta, hour: hourOfDay });
  };

  // --- BENCHMARKS (fixed positions) ---

  // Top of hour (:00) — Anchor: ID + News + Music lead-in
  add(
    0,
    'id-news',
    benchmarks.topOfHour.role,
    240, // 4 min
    'topOfHour',
    { include: benchmarks.topOfHour.include }
  );

  // Music block after top-of-hour (2-3 songs ~6 min)
  add(240, 'music', 'system', 360);

  // Traffic/Weather at offset (default :08) — Co-host
  const twOffset = benchmarks.trafficWeather.offset * 60; // e.g., 8 min = 480s
  add(
    twOffset,
    'traffic',
    benchmarks.trafficWeather.role,
    90,
    'traffic'
  );
  add(
    twOffset + 90,
    'weather',
    benchmarks.trafficWeather.role,
    60,
    'weather'
  );

  // Music block (~6 min)
  add(twOffset + 150, 'music', 'system', 360);

  // Banter windows (banterWindows[0].atMinutes, e.g., :15 and :45) — Both hosts
  const banter = banterWindows[0];
  const banterDur = Math.round((banter.durationSec[0] + banter.durationSec[1]) / 2);
  const banterAts = banter.atMinutes.map(m => m * 60).filter(a => a < 3600);
  for (const at of banterAts) {
    add(at, 'banter', 'both', banterDur, banter.prompt);
  }

  // Music block after first banter (~7 min)
  add(banterAts[0] + banterDur, 'music', 'system', 420);

  // Music-link windows (banterWindows[1].atMinutes, e.g., :05 and :35) — Co-host
  const musicLink = banterWindows[1];
  if (musicLink) {
    const mlDur = Math.round((musicLink.durationSec[0] + musicLink.durationSec[1]) / 2);
    for (const m of musicLink.atMinutes) {
      const at = m * 60;
      if (at < 3600) add(at, 'music-link', 'cohost', mlDur, musicLink.prompt);
    }
  }

  // Bottom of hour (:30) — Anchor: brief news + ID
  add(
    1800,
    'id-news',
    benchmarks.bottomOfHour.role,
    150, // 2:30
    'bottomOfHour',
    { include: benchmarks.bottomOfHour.include }
  );

  // Music block (~6 min)
  add(1950, 'music', 'system', 360);

  // Traffic/Weather at :38 (30 + offset)
  const twOffset2 = 1800 + twOffset;
  add(twOffset2, 'traffic', benchmarks.trafficWeather.role, 90, 'traffic');
  add(twOffset2 + 90, 'weather', benchmarks.trafficWeather.role, 60, 'weather');

  // Music block (~6 min)
  add(twOffset2 + 150, 'music', 'system', 360);

  // Music block after last banter (~6 min)
  const lastBanterAt = banterAts[banterAts.length - 1];
  add(lastBanterAt + banterDur, 'music', 'system', 360);

  // Traffic/Weather at :50 (offset 8 before end) — Co-host + Tease from Anchor
  const twOffset3 = 3000; // :50
  add(twOffset3, 'traffic', benchmarks.trafficWeather.role, 90, 'traffic');
  add(twOffset3 + 90, 'weather', benchmarks.trafficWeather.role, 60, 'weather');
  add(
    twOffset3 + 150,
    'tease',
    benchmarks.topOfHour.role,
    30,
    'tease',
    { nextHour: (hourOfDay + 1) % 24 }
  );

  // Final music to end of hour
  add(3300, 'music', 'system', 300);

  // Sort by time and return
  return slots.sort((a, b) => a.atSec - b.atSec);
}

/**
 * Build a full day plan for a show (multiple hours).
 * @param {Object} show - duoShow schema
 * @param {number} startHour - inclusive
 * @param {number} endHour - exclusive
 * @returns {Array<Object>} all slots with absolute atSec from day start
 */
export function buildDayPlan(show, startHour = 6, endHour = 10) {
  const all = [];
  for (let h = startHour; h < endHour; h += 1) {
    const hourSlots = buildHourClock(h, show);
    const base = h * 3600;
    for (const s of hourSlots) {
      all.push({ ...s, absSec: base + s.atSec, hourLabel: `${String(h).padStart(2, '0')}:${String(Math.floor(s.atSec / 60)).padStart(2, '0')}` });
    }
  }
  return all.sort((a, b) => a.absSec - b.absSec);
}

/**
 * Generate a human-readable summary of the day plan.
 */
export function summarizeDayPlan(plan) {
  let out = '';
  let currentHour = -1;
  for (const s of plan) {
    const h = Math.floor(s.absSec / 3600);
    if (h !== currentHour) {
      currentHour = h;
      out += `\n=== ${String(h).padStart(2, '0')}:00 ===\n`;
    }
    const role = s.role === 'system' ? '🤖' : s.role === 'both' ? '👥' : s.role === 'anchor' ? '🎙️' : '🎤';
    out += `${s.hourLabel}  ${role}  ${s.type.padEnd(12)}  ${s.durSec}s  [${s.prompt}]\n`;
  }
  return out;
}