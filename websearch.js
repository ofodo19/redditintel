import axios from "axios";
import { collectKeys, makeRotator } from "./keys.js";

// -----------------------------------------------------------------------
// Provider 1: Serper (serper.dev) — a Google-results API. Supports as many
// keys as you have; they're rotated round-robin so load spreads across
// your free-tier quotas.
// Env: SERPER_API_KEY, SERPER_API_KEY_1, SERPER_API_KEY_2, ...
// -----------------------------------------------------------------------
const serperKeys = collectKeys("SERPER_API_KEY");
const nextSerperKey = makeRotator(serperKeys);

async function searchSerper(query, num) {
  const key = nextSerperKey();
  const res = await axios.post(
    "https://google.serper.dev/search",
    { q: query, num },
    { headers: { "X-API-KEY": key, "Content-Type": "application/json" }, timeout: 15000 }
  );
  const organic = res.data.organic || [];
  return organic.map((r) => ({
    title: r.title,
    link: r.link,
    snippet: r.snippet,
    source: "serper",
  }));
}

// -----------------------------------------------------------------------
// Provider 2: Google Custom Search JSON API — official Google API.
// Env: GOOGLE_API_KEY, GOOGLE_API_KEY_1, ... and GOOGLE_CSE_ID
// (the CSE ID is one Search Engine config, shared across whichever key
// you rotate to — that's how Google's setup works, only the API key
// needs rotating for quota purposes).
// -----------------------------------------------------------------------
const googleKeys = collectKeys("GOOGLE_API_KEY");
const nextGoogleKey = makeRotator(googleKeys);
const GOOGLE_CSE_ID = process.env.GOOGLE_CSE_ID;

async function searchGoogle(query, num) {
  const key = nextGoogleKey();
  const res = await axios.get("https://www.googleapis.com/customsearch/v1", {
    params: { key, cx: GOOGLE_CSE_ID, q: query, num: Math.min(num, 10) },
    timeout: 15000,
  });
  const items = res.data.items || [];
  return items.map((r) => ({
    title: r.title,
    link: r.link,
    snippet: r.snippet,
    source: "google",
  }));
}

// -----------------------------------------------------------------------
// Public entry point: tries Serper first (if configured), falls back to
// Google Custom Search (if configured), tells you clearly if neither is set up.
// `site` lets you scope the search, e.g. "edu" for university pages, or a
// specific domain like "surveycircle.com".
// -----------------------------------------------------------------------
export async function webSearch(query, { site, num = 10 } = {}) {
  const fullQuery = site ? `${query} site:${site}` : query;

  if (serperKeys.length) {
    try {
      return await searchSerper(fullQuery, num);
    } catch (err) {
      if (!googleKeys.length) throw err; // no fallback available
      // fall through to Google below
    }
  }

  if (googleKeys.length && GOOGLE_CSE_ID) {
    return await searchGoogle(fullQuery, num);
  }

  throw new Error(
    "No web-search provider configured. Set SERPER_API_KEY (or _1, _2, ...) " +
    "or GOOGLE_API_KEY + GOOGLE_CSE_ID as environment variables."
  );
}
