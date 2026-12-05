// Honest daily context for duo-show clip generation.
//
// The station has real feeds for news (RTV Slovenija) and weather
// (Open-Meteo), but NO traffic feed. Old pre-generation used hard-coded
// placeholder lines ("Ljubljana today opens a new cycle path"), which would
// air as fabricated news. Every fallback here says plainly that data is
// unavailable -- never invents a fact.
//
// Fetch failures are swallowed by design: clip generation is a background
// job and must not abort the whole daypart because one RSS feed is down.

import { config } from '../config/index.js';
import { fetchCurrentWeather, describeWeatherCode } from '../director/weather.js';
import { slovenianWeatherDescription } from './templates.js';
import { fetchNewsHeadlines } from './feeds.js';

export const NO_NEWS = 'novic trenutno ni na voljo';
export const NO_WEATHER = 'vremenskih podatkov trenutno ni na voljo';
export const NO_TRAFFIC = 'prometnih podatkov trenutno ni na voljo';

export async function duoNewsSummary() {
  try {
    const news = await fetchNewsHeadlines({ limit: 3 });
    const text = news?.headlines?.trim();
    return text || NO_NEWS;
  } catch {
    return NO_NEWS;
  }
}

export async function duoWeatherSummary() {
  try {
    const current = await fetchCurrentWeather();
    if (current?.temperature_2m == null) return NO_WEATHER;
    const code = current.weather_code;
    // templates.js owns the Slovenian WMO code names (weatherNow rubric
    // uses the same function, so the duo show cannot drift from it).
    const cond = slovenianWeatherDescription(code) || describeWeatherCode(code);
    return `${cond}, ${Math.round(current.temperature_2m)} stopinj`;
  } catch {
    return NO_WEATHER;
  }
}

// There is no traffic API wired into this station. Traffic lines are still
// scheduled (the format clock expects the benchmark), but they must be
// honest: no invented delays, roads or junctions.
export async function duoTrafficSummary() {
  return NO_TRAFFIC;
}
