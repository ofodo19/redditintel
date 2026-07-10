import axios from "axios";
import { collectKeys, makeRotator } from "./keys.js";

// -----------------------------------------------------------------------
// Provider 1: Serper (serper.dev) — real Google Search Results API.
// Env: SERPER_API_KEY, SERPER_API_KEY_1, SERPER_API_KEY_2, ...
// On failure, tries every remaining key before giving up — one bad/expired
// key in a family of several should never break the whole search.
// -----------------------------------------------------------------------
const serperKeys = collectKeys("SERPER_API_KEY");
const serperRotator = makeRotator(serperKeys);

async function serperRequest(query, num, gl, tbs) {
  const body = { q: query, num };
  if (gl) body.gl = gl;
  if (tbs) body.tbs = tbs;

  let lastErr;
  const totalKeys = serperRotator.all().length;
  for (let attempt = 0; attempt < totalKeys; attempt++) {
    const key = serperRotator.getNext();
    if (!key) break;
    try {
      const res = await axios.post("https://google.serper.dev/search", body, {
        headers: { "X-API-KEY": key, "Content-Type": "application/json" },
        timeout: 15000,
        validateStatus: () => true, // handle non-2xx ourselves so we can read the real error body
      });
      if (res.status >= 200 && res.status < 300) {
        const organic = res.data.organic || [];
        return organic.map((r) => ({
          title: r.title,
          link: r.link,
          snippet: r.snippet,
          date: r.date || null,
          source: "serper",
        }));
      }
      // Non-2xx: capture Serper's real error text, mark this key bad, try the next one.
      const detail = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
      lastErr = new Error(`Serper ${res.status}: ${detail.slice(0, 200)}`);
      serperRotator.markFailed(key);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Serper: no keys configured");
}

// -----------------------------------------------------------------------
// Provider 2: Google Custom Search JSON API — official Google API.
// Env: GOOGLE_API_KEY, GOOGLE_API_KEY_1, ... and GOOGLE_CSE_ID
// -----------------------------------------------------------------------
const googleKeys = collectKeys("GOOGLE_API_KEY");
const googleRotator = makeRotator(googleKeys);
const GOOGLE_CSE_ID = process.env.GOOGLE_CSE_ID;

function extractGoogleDate(item) {
  const meta = item.pagemap && item.pagemap.metatags && item.pagemap.metatags[0];
  if (meta) {
    const d = meta["article:published_time"] || meta["og:updated_time"] || meta["date"];
    if (d) return d;
  }
  const m = /^([\d]+\s+(?:hour|hours|day|days|week|weeks|month|months|year|years)\s+ago)\s*-\s*/i.exec(item.snippet || "");
  return m ? m[1] : null;
}

async function googleRequest(query, num, gl) {
  if (!GOOGLE_CSE_ID) throw new Error("Google Custom Search: GOOGLE_CSE_ID is not set");
  let lastErr;
  const totalKeys = googleRotator.all().length;
  for (let attempt = 0; attempt < totalKeys; attempt++) {
    const key = googleRotator.getNext();
    if (!key) break;
    try {
      const params = { key, cx: GOOGLE_CSE_ID, q: query, num: Math.min(num, 10) };
      if (gl) params.gl = gl;
      const res = await axios.get("https://www.googleapis.com/customsearch/v1", {
        params, timeout: 15000, validateStatus: () => true,
      });
      if (res.status >= 200 && res.status < 300) {
        const items = res.data.items || [];
        return items.map((r) => ({
          title: r.title, link: r.link, snippet: r.snippet,
          date: extractGoogleDate(r), source: "google",
        }));
      }
      const detail = res.data && res.data.error ? res.data.error.message : JSON.stringify(res.data).slice(0, 200);
      lastErr = new Error(`Google Custom Search ${res.status}: ${detail}`);
      googleRotator.markFailed(key);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Google Custom Search: no keys configured");
}

// Maps our simple time-range codes to Google/Serper's real "tbs" date filter.
export function timeRangeToTbs(t) {
  return { "": undefined, hour: "qdr:h", day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" }[t || ""];
}

// -----------------------------------------------------------------------
// Fan-out helper: Serper's free tier rejects compound query patterns like
// "(site:a OR site:b OR site:c)" with "Query pattern not allowed for free
// accounts." Rather than build one clever boolean query, this runs several
// *simple* single-site/single-keyword queries in parallel and merges the
// results — functionally similar coverage, without ever sending Serper a
// pattern its free tier blocks.
// -----------------------------------------------------------------------
function buildVariants(base, domainAlts, keywordAlts) {
  const d = domainAlts.length ? domainAlts : [""];
  const k = keywordAlts.length ? keywordAlts : [""];
  const variants = [];
  if (d.length <= 1 && k.length <= 1) {
    variants.push([base, d[0], k[0]].filter(Boolean).join(" "));
  } else if (d.length > 1 && k.length <= 1) {
    d.forEach((dv) => variants.push([base, dv, k[0]].filter(Boolean).join(" ")));
  } else if (k.length > 1 && d.length <= 1) {
    k.forEach((kv) => variants.push([base, d[0], kv].filter(Boolean).join(" ")));
  } else {
    outer: for (const dv of d) {
      for (const kv of k) {
        variants.push([base, dv, kv].filter(Boolean).join(" "));
        if (variants.length >= 8) break outer; // cap total fan-out calls
      }
    }
  }
  return variants;
}

export async function webSearchSmart(base, { domainAlternatives = [], keywordAlternatives = [], num = 10, gl = "", tbs } = {}) {
  const variants = buildVariants(base, domainAlternatives, keywordAlternatives);
  const perVariantNum = Math.max(3, Math.ceil(num / variants.length));

  const settled = await Promise.allSettled(
    variants.map((v) => webSearch(v, { num: perVariantNum, gl, tbs }))
  );

  const merged = [];
  const seen = new Set();
  for (const s of settled) {
    if (s.status !== "fulfilled") continue;
    for (const r of s.value) {
      if (seen.has(r.link)) continue;
      seen.add(r.link);
      merged.push(r);
    }
  }

  if (merged.length === 0) {
    const firstFailure = settled.find((s) => s.status === "rejected");
    if (firstFailure) throw firstFailure.reason;
  }
  return merged.slice(0, num);
}

// -----------------------------------------------------------------------
// Public entry point.
//   filter: a ready-to-use search-operator fragment, e.g. "site:edu" or
//           "(site:surveycircle.com OR site:callforparticipants.com)",
//           appended to the query as-is.
//   gl:     two-letter country code ("us","ca","gb","au").
//   tbs:    Google/Serper's native time filter (use timeRangeToTbs()).
// -----------------------------------------------------------------------
export async function webSearch(query, { filter, num = 10, gl = "", tbs } = {}) {
  const fullQuery = filter ? `${query} ${filter}` : query;

  if (serperRotator.all().length) {
    try {
      return await serperRequest(fullQuery, num, gl, tbs);
    } catch (err) {
      if (!googleRotator.all().length) throw err;
      // fall through to Google below
    }
  }

  if (googleRotator.all().length) {
    return await googleRequest(fullQuery, num, gl); // Google CSE has no native tbs equivalent
  }

  throw new Error(
    "No web-search provider configured. Set SERPER_API_KEY (or _1, _2, ...) " +
    "or GOOGLE_API_KEY + GOOGLE_CSE_ID as environment variables."
  );
}
