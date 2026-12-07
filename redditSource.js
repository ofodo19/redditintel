import scrapedo from "./platforms/providers/scrapedo-multi.js";
import scraperapi from "./platforms/providers/scraperapi-multi.js";
import hasdata from "./platforms/providers/hasdata-multi.js";
import scrapecreators from "./platforms/providers/scrapecreators-multi.js";

// -----------------------------------------------------------------------
// Reddit source that does NOT depend on Redlib.
//
//   1. PRIMARY  — Reddit's public JSON (search.json / <thread>.json) fetched
//                 through your Scrape.do and ScraperAPI keys (their IPs are
//                 not blocked the way Render's datacenter IP is).
//                 Cheap "standard" tier first, then the "premium /
//                 residential" tier only if standard gets blocked.
//   2. FALLBACK — Reddit's official OAuth API (oauth.reddit.com), used only
//                 if step 1 fails entirely. Needs REDDIT_CLIENT_ID and
//                 REDDIT_CLIENT_SECRET (optional; skipped when unset).
//
// Env (all optional):
//   REDDIT_PRIMARY        auto (default) | json | off
//                         auto = ScrapeCreators first when SCRAPECREATORS_API_KEY is set, then the
//                                proxy-JSON route below, then OAuth.
//                         json = proxy-JSON route first, ScrapeCreators only if that fails.
//                         off  = never use ScrapeCreators.
//   REDDIT_SC_COMMENT_PAGES  ScrapeCreators comment pages per thread (default 1, ~1 credit each)
//   REDDIT_PROXY_TIER     auto (default) | standard | premium
//   REDDIT_MAX_PAGES      default 5 (100 posts per page)
//   REDDIT_CACHE_TTL_MS   default 60000 — identical requests reuse the
//                         previous answer so they don't burn credits
//   REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET / REDDIT_USERNAME / REDDIT_USER_AGENT
// -----------------------------------------------------------------------

const TIER = (process.env.REDDIT_PROXY_TIER || "auto").toLowerCase();
const MAX_PAGES = Number(process.env.REDDIT_MAX_PAGES) || 5;
const CACHE_TTL_MS = Number(process.env.REDDIT_CACHE_TTL_MS) || 60000;
const WWW = "https://www.reddit.com";

const cache = new Map(); // key -> { at, value }
function cacheGet(k) {
  const h = cache.get(k);
  return h && Date.now() - h.at < CACHE_TTL_MS ? h.value : null;
}
function cacheSet(k, value) {
  cache.set(k, { at: Date.now(), value });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
}

// ---- step 1: scraping-service attempts ---------------------------------

function buildAttempts() {
  const tiers = TIER === "standard" ? ["standard"] : TIER === "premium" ? ["premium"] : ["standard", "premium"];
  const providers = [
    { name: "scrape.do", mod: scrapedo, premium: { super: "true" } },
    { name: "scraperapi", mod: scraperapi, premium: { premium: "true" } },
    { name: "hasdata", mod: hasdata, premium: { proxyType: "residential" } },
  ];
  const out = [];
  for (const tier of tiers) {
    for (const p of providers) {
      out.push({ label: `${p.name}/${tier}`, run: (url) => p.mod.fetchRaw(url, { render: false, extraParams: tier === "premium" ? p.premium : undefined }) });
    }
  }
  return out;
}
const ATTEMPTS = buildAttempts();
let lastGoodLabel = null; // start with whatever worked last time

function parseRedditJson(text) {
  let j;
  try { j = JSON.parse(text); } catch { throw new Error("not JSON (blocked page?)"); }
  if (j && j.error && !j.data) throw new Error(`Reddit error ${j.error}${j.message ? ": " + j.message : ""}`);
  return j;
}

async function viaScrapers(url) {
  const order = ATTEMPTS.slice().sort((a, b) => (b.label === lastGoodLabel) - (a.label === lastGoodLabel));
  const failures = [];
  for (const a of order) {
    try {
      const { html } = await a.run(url);
      const json = parseRedditJson(html);
      lastGoodLabel = a.label;
      return { json, source: a.label };
    } catch (err) {
      failures.push(`${a.label}: ${err.message}`);
    }
  }
  throw new Error(failures.length ? failures.join("; ") : "no scraping providers configured");
}

// ---- step 2: official OAuth API ----------------------------------------

let token = null; // { value, exp }
function oauthConfigured() {
  return Boolean(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET);
}
function userAgent() {
  return process.env.REDDIT_USER_AGENT || `web:signal-log:1.0 (by /u/${process.env.REDDIT_USERNAME || "unknown"})`;
}
async function getToken() {
  if (token && token.exp > Date.now() + 30000) return token.value;
  const basic = Buffer.from(`${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`).toString("base64");
  const res = await fetch(`${WWW}/api/v1/access_token`, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "User-Agent": userAgent(), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) throw new Error(`token request failed (${res.status})`);
  const j = await res.json();
  if (!j.access_token) throw new Error(`token request failed (${j.error || "no token"})`);
  token = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return token.value;
}
async function viaOauth(pathWithQuery) {
  const t = await getToken();
  const res = await fetch(`https://oauth.reddit.com${pathWithQuery}`, { headers: { Authorization: `Bearer ${t}`, "User-Agent": userAgent() } });
  if (res.status === 401) token = null;
  if (!res.ok) throw new Error(`oauth request failed (${res.status})`);
  return { json: await res.json(), source: "reddit-oauth" };
}

// ---- combined fetch: scrapers first, OAuth as fallback -----------------
// `path` has no ".json"; it's added for the scraper route only.
async function fetchJson(path, query) {
  const qs = new URLSearchParams({ raw_json: "1", ...query }).toString();
  const key = `${path}?${qs}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  const errors = [];
  try {
    const r = await viaScrapers(`${WWW}${path.replace(/\/+$/, "")}.json?${qs}`);
    cacheSet(key, r);
    return r;
  } catch (err) {
    errors.push(`scrapers (${err.message})`);
  }
  if (oauthConfigured()) {
    try {
      const r = await viaOauth(`${path}?${qs}`);
      cacheSet(key, r);
      return r;
    } catch (err) {
      errors.push(`oauth (${err.message})`);
    }
  } else {
    errors.push("oauth (not configured)");
  }
  throw new Error(`Reddit JSON unavailable — ${errors.join("; ")}`);
}

// ---- mapping to the shapes the app already uses ------------------------

function mapPost(d) {
  return {
    id: d.name || d.id,
    title: d.title || "",
    permalink: d.permalink || "",
    isExternalLink: false, // permalink is always the Reddit thread
    author: d.author && d.author !== "[deleted]" ? d.author : null,
    score: Number(d.score) || 0,
    numComments: Number(d.num_comments) || 0,
    createdUtc: Number(d.created_utc) || null,
    subreddit: d.subreddit || "",
  };
}

async function searchViaJson(query, { subreddit, sort = "relevance", limit = 25, timeRange = "" } = {}) {
  const path = subreddit ? `/r/${encodeURIComponent(subreddit)}/search` : "/search";
  const base = { q: query, sort, restrict_sr: subreddit ? "on" : "off", type: "link" };
  if (timeRange) base.t = timeRange;

  const results = [];
  const seen = new Set();
  let after = null;
  let source = null;
  for (let page = 0; page < MAX_PAGES && results.length < limit; page++) {
    const q = { ...base, limit: String(Math.min(100, Math.max(limit - results.length, 25))) };
    if (after) q.after = after;
    const r = await fetchJson(path, q);
    source = r.source;
    const children = r.json?.data?.children;
    if (!Array.isArray(children)) throw new Error("unexpected Reddit response shape");
    for (const c of children) {
      if (c.kind !== "t3") continue;
      const p = mapPost(c.data);
      if (!seen.has(p.id)) { seen.add(p.id); results.push(p); }
    }
    after = r.json.data.after;
    if (!after || !children.length) break;
  }
  const out = results.slice(0, limit);
  Object.defineProperty(out, "_debug", { value: { source }, enumerable: false });
  return out;
}

function mapComments(listing) {
  const out = [];
  for (const c of listing?.data?.children || []) {
    if (c.kind !== "t1") continue; // skip "load more" stubs
    const d = c.data;
    if (d.body === "[deleted]" && d.author === "[deleted]") continue;
    out.push({
      id: d.name,
      author: d.author,
      score: Number(d.score) || 0,
      body: (d.body || "").trim(),
      replies: d.replies && typeof d.replies === "object" ? mapComments(d.replies) : [],
    });
  }
  return out;
}

async function threadViaJson(pathOrUrl) {
  let path = pathOrUrl;
  if (/^https?:/i.test(path)) { try { path = new URL(path).pathname; } catch { /* keep */ } }
  path = "/" + path.replace(/^\/+/, "").split("?")[0];
  const r = await fetchJson(path, { limit: "500" });
  if (!Array.isArray(r.json) || r.json.length < 1) throw new Error("unexpected Reddit thread response");
  const d = r.json[0]?.data?.children?.[0]?.data;
  if (!d) throw new Error("post not found in Reddit response");
  return {
    id: d.name,
    title: d.title || "",
    author: d.author,
    score: Number(d.score) || 0,
    selftext: (d.selftext || "").trim(),
    subreddit: d.subreddit,
    url: d.url,
    permalink: `${WWW}${d.permalink || path}`,
    comments: mapComments(r.json[1]),
  };
}


// ---- ScrapeCreators route + public entry points --------------------------

function scMode() {
  const m = (process.env.REDDIT_PRIMARY || "auto").toLowerCase();
  if (m === "off" || !scrapecreators.isConfigured()) return "off";
  return m === "json" ? "json" : "auto";
}

async function searchViaScrapeCreators(query, { subreddit, sort = "relevance", limit = 25, timeRange = "" } = {}) {
  const results = [];
  const seen = new Set();
  let after = null;
  for (let page = 0; page < MAX_PAGES && results.length < limit; page++) {
    const key = `sc:${subreddit || ""}|${query}|${sort}|${timeRange}|${after || ""}`;
    let r = cacheGet(key);
    if (!r) {
      r = await scrapecreators.redditSearch(query, { subreddit, sort, timeRange, after });
      cacheSet(key, r);
    }
    for (const p of r.posts) if (!seen.has(p.id)) { seen.add(p.id); results.push(p); }
    after = r.after;
    if (!after || !r.posts.length) break;
  }
  const out = results.slice(0, limit);
  Object.defineProperty(out, "_debug", { value: { source: "scrapecreators" }, enumerable: false });
  return out;
}

export async function searchRedditJson(query, opts = {}) {
  const mode = scMode();
  const errors = [];
  if (mode === "auto") {
    try { return await searchViaScrapeCreators(query, opts); } catch (err) { errors.push(`scrapecreators (${err.message})`); }
  }
  try {
    const out = await searchViaJson(query, opts);
    if (!errors.length) return out;
    // _debug on the original array is read-only, so hand back a copy that carries the fallback reason
    const copy = out.slice();
    Object.defineProperty(copy, "_debug", { value: { ...(out._debug || {}), fallbackReason: errors.join("; ") }, enumerable: false });
    return copy;
  } catch (err) {
    errors.push(err.message);
  }
  if (mode === "json") {
    try { return await searchViaScrapeCreators(query, opts); } catch (err) { errors.push(`scrapecreators (${err.message})`); }
  }
  throw new Error(errors.join("; "));
}

export async function fetchRedditPostJson(pathOrUrl) {
  const mode = scMode();
  const errors = [];
  const scrapeCreators = async () => {
    let path = pathOrUrl;
    if (/^https?:/i.test(path)) { try { path = new URL(path).pathname; } catch { /* keep */ } }
    path = "/" + String(path).replace(/^\/+/, "").split("?")[0];
    const key = `sc-thread:${path}`;
    let r = cacheGet(key);
    if (!r) { r = await scrapecreators.redditThread(`${WWW}${path}`); cacheSet(key, r); }
    return r;
  };
  if (mode === "auto") {
    try { return await scrapeCreators(); } catch (err) { errors.push(`scrapecreators (${err.message})`); }
  }
  try {
    return await threadViaJson(pathOrUrl);
  } catch (err) {
    errors.push(err.message);
  }
  if (mode === "json") {
    try { return await scrapeCreators(); } catch (err) { errors.push(`scrapecreators (${err.message})`); }
  }
  throw new Error(errors.join("; "));
}
