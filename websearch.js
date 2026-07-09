import axios from "axios";
import { collectKeys, makeRotator } from "./keys.js";

// -----------------------------------------------------------------------
// Provider 1: Serper (serper.dev) — a real-Google-results API. Supports as
// many keys as you have; they're rotated round-robin so load spreads
// across your free-tier quotas.
// Env: SERPER_API_KEY, SERPER_API_KEY_1, SERPER_API_KEY_2, ...
// -----------------------------------------------------------------------
const serperKeys = collectKeys("SERPER_API_KEY");
const nextSerperKey = makeRotator(serperKeys);

async function searchSerper(query, num, gl) {
  const key = nextSerperKey();
  const body = { q: query, num: num };
  if (gl) body.gl = gl; // country code, e.g. "us", "ca", "gb", "au"
  const res = await axios.post("https://google.serper.dev/search", body, {
    headers: { "X-API-KEY": key, "Content-Type": "application/json" },
    timeout: 15000,
  });
  const organic = res.data.organic || [];
  return organic.map((r) => ({
    title: r.title,
    link: r.link,
    snippet: r.snippet,
    date: r.date || null, // Serper often includes this directly
    source: "serper",
  }));
}

// -----------------------------------------------------------------------
// Provider 2: Google Custom Search JSON API — official Google API.
// Env: GOOGLE_API_KEY, GOOGLE_API_KEY_1, ... and GOOGLE_CSE_ID
// -----------------------------------------------------------------------
const googleKeys = collectKeys("GOOGLE_API_KEY");
const nextGoogleKey = makeRotator(googleKeys);
const GOOGLE_CSE_ID = process.env.GOOGLE_CSE_ID;

function extractGoogleDate(item) {
  var meta = item.pagemap && item.pagemap.metatags && item.pagemap.metatags[0];
  if (meta) {
    var d = meta["article:published_time"] || meta["og:updated_time"] || meta["date"];
    if (d) return d;
  }
  // Google often prefixes the snippet itself with a relative date, e.g.
  // "3 days ago - actual snippet text..." — grab that if present.
  var m = /^([\d]+\s+(?:hour|hours|day|days|week|weeks|month|months|year|years)\s+ago)\s*-\s*/i.exec(item.snippet || "");
  return m ? m[1] : null;
}

async function searchGoogle(query, num, gl) {
  const key = nextGoogleKey();
  const params = { key, cx: GOOGLE_CSE_ID, q: query, num: Math.min(num, 10) };
  if (gl) params.gl = gl;
  const res = await axios.get("https://www.googleapis.com/customsearch/v1", { params, timeout: 15000 });
  const items = res.data.items || [];
  return items.map((r) => ({
    title: r.title,
    link: r.link,
    snippet: r.snippet,
    date: extractGoogleDate(r),
    source: "google",
  }));
}

// -----------------------------------------------------------------------
// Public entry point.
//   filter: a ready-to-use search-operator fragment, e.g. "site:edu" or
//           "(site:surveycircle.com OR site:callforparticipants.com)" —
//           built by the client for whichever scope preset was chosen,
//           appended to the query as-is.
//   gl:     two-letter country code for geo-scoped results ("us","ca","gb","au").
// -----------------------------------------------------------------------
export async function webSearch(query, { filter, num = 10, gl = "" } = {}) {
  const fullQuery = filter ? `${query} ${filter}` : query;

  if (serperKeys.length) {
    try {
      return await searchSerper(fullQuery, num, gl);
    } catch (err) {
      if (!googleKeys.length) throw err;
      // fall through to Google below
    }
  }

  if (googleKeys.length && GOOGLE_CSE_ID) {
    return await searchGoogle(fullQuery, num, gl);
  }

  throw new Error(
    "No web-search provider configured. Set SERPER_API_KEY (or _1, _2, ...) " +
    "or GOOGLE_API_KEY + GOOGLE_CSE_ID as environment variables."
  );
}
