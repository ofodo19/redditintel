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

async function serperRequest(query, num, gl, tbs, sort) {
  const body = { q: query, num };
  if (gl) body.gl = gl;
  // "sbd:1" is Google's own sort-by-date modifier (same one Google's web UI
  // uses under Tools > Sort by > Recent) — appended alongside any date-range
  // tbs value, e.g. "qdr:w,sbd:1" for "past week, newest first".
  const tbsParts = [tbs, sort === "new" ? "sbd:1" : null].filter(Boolean);
  if (tbsParts.length) body.tbs = tbsParts.join(",");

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
      const detail = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
      lastErr = new Error(`Serper ${res.status}: ${detail.slice(0, 200)}`);
      if (/not allowed for free accounts/i.test(detail)) {
        // This is about the query pattern, not this key — trying other keys
        // won't help and just burns quota, so stop here rather than looping.
        break;
      }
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

async function googleRequest(query, num, gl, sort) {
  if (!GOOGLE_CSE_ID) throw new Error("Google Custom Search: GOOGLE_CSE_ID is not set");
  let lastErr;
  const totalKeys = googleRotator.all().length;
  for (let attempt = 0; attempt < totalKeys; attempt++) {
    const key = googleRotator.getNext();
    if (!key) break;
    try {
      const params = { key, cx: GOOGLE_CSE_ID, q: query, num: Math.min(num, 10) };
      if (gl) params.gl = gl;
      if (sort === "new") params.sort = "date"; // Google Custom Search's real newest-first sort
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
// Fan-out helper: multi-domain/multi-keyword searches used to be built as
// one compound query like "(site:a OR site:b)". Whatever Serper's free
// tier actually restricts (compound patterns, the site: operator itself,
// or both — the exact rule isn't documented), this sidesteps it two ways:
// each domain alternative goes through webSearch()'s own `filter` param
// (which now auto-retries without the operator if rejected — see below),
// and multiple domains/keywords are run as separate simple calls in
// parallel rather than one clever combined query.
// -----------------------------------------------------------------------
function buildVariants(base, domainAlts, keywordAlts) {
  const d = domainAlts.length ? domainAlts : [undefined];
  const k = keywordAlts.length ? keywordAlts : [""];
  const variants = [];
  function push(dv, kv) {
    variants.push({ query: [base, kv].filter(Boolean).join(" "), filter: dv });
  }
  if (d.length <= 1 && k.length <= 1) {
    push(d[0], k[0]);
  } else if (d.length > 1 && k.length <= 1) {
    d.forEach((dv) => push(dv, k[0]));
  } else if (k.length > 1 && d.length <= 1) {
    k.forEach((kv) => push(d[0], kv));
  } else {
    outer: for (const dv of d) {
      for (const kv of k) {
        push(dv, kv);
        if (variants.length >= 8) break outer; // cap total fan-out calls
      }
    }
  }
  return variants;
}

export async function webSearchSmart(base, { domainAlternatives = [], keywordAlternatives = [], num = 10, gl = "", tbs, sort } = {}) {
  const variants = buildVariants(base, domainAlternatives, keywordAlternatives);
  const perVariantNum = Math.max(3, Math.ceil(num / variants.length));

  const settled = await Promise.allSettled(
    variants.map((v) => webSearch(v.query, { filter: v.filter, num: perVariantNum, gl, tbs, sort }))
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

// Pulls every "site:domain" fragment out of a filter string so we can
// still narrow results by domain even when we can't send the operator itself.
function domainsFromFilter(filter) {
  const matches = (filter || "").match(/site:([^\s)]+)/g) || [];
  return matches.map((m) => m.replace("site:", "").toLowerCase());
}

async function runProviders(query, num, gl, tbs, sort) {
  if (serperRotator.all().length) {
    try {
      return await serperRequest(query, num, gl, tbs, sort);
    } catch (err) {
      if (!googleRotator.all().length) throw err;
      // fall through to Google below
    }
  }
  if (googleRotator.all().length) {
    return await googleRequest(query, num, gl, sort);
  }
  throw new Error(
    "No web-search provider configured. Set SERPER_API_KEY (or _1, _2, ...) " +
    "or GOOGLE_API_KEY + GOOGLE_CSE_ID as environment variables."
  );
}

// -----------------------------------------------------------------------
// Public entry point.
//   filter: a ready-to-use search-operator fragment, e.g. "site:edu" or
//           "(site:surveycircle.com OR site:callforparticipants.com)",
//           appended to the query as-is.
//   gl:     two-letter country code ("us","ca","gb","au").
//   tbs:    Google/Serper's native time filter (use timeRangeToTbs()).
//   sort:   "new" for newest-first, anything else (or omitted) for relevance.
// -----------------------------------------------------------------------
export async function webSearch(query, { filter, num = 10, gl = "", tbs, sort } = {}) {
  const fullQuery = filter ? `${query} ${filter}` : query;

  try {
    return await runProviders(fullQuery, num, gl, tbs, sort);
  } catch (err) {
    const msg = String((err && err.message) || "");
    // Some accounts reject the site: operator itself (not just compound OR
    // patterns) — "Query pattern not allowed for free accounts." When that
    // happens and we were using a filter, retry as a plain query with no
    // operator at all, then filter the results ourselves by domain.
    if (filter && /not allowed for free accounts/i.test(msg)) {
      const domains = domainsFromFilter(filter);
      const raw = await runProviders(query, num, gl, tbs, sort); // plain query, no operator
      if (!domains.length) return raw;
      const filtered = raw.filter((r) =>
        domains.some((d) => (r.link || "").toLowerCase().includes(d.replace(/^www\./, "")))
      );
      // If domain-filtering wipes out everything (organic results just
      // didn't happen to include the target site), showing the unfiltered
      // results is still more useful than showing nothing.
      return filtered.length ? filtered : raw;
    }
    throw err;
  }
}
