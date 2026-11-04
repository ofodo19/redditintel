import * as cheerio from "cheerio";
import axios from "axios";

// -----------------------------------------------------------------------
// Redlib source for Reddit search + thread expand.
//
// Configuration (all optional except REDLIB_URL or REDLIB_URLS):
//   REDLIB_URL   your own instance (primary; gets the patient cold-start retry)
//   REDLIB_URLS  comma-separated extra instances tried in order after the
//                primary, e.g. "https://redlib.example.org,https://other.example"
//                These get one quick attempt each (no cold-start retry).
//   REDLIB_QUICK_TIMEOUT_MS       default 10000
//   REDLIB_COLD_START_TIMEOUT_MS  default 70000
//   REDLIB_COOLDOWN_MS            default 120000 — how long an instance that
//                                 just failed is skipped, so a blocked
//                                 instance doesn't slow every request.
//
// Failure handling:
//   * Redlib's own error page (e.g. "Failed to parse page JSON data" when
//     Reddit answers it with 403) is detected and fails FAST — no 70s retry,
//     because waiting won't fix a blocked IP.
//   * Only timeouts / 502-504 / connection resets are treated as a cold
//     start and get the long retry (primary instance only).
//   * A page that is neither results nor a recognisable error (unexpected
//     markup) throws, instead of looking like "0 results".
//   * If every instance fails, one error lists why each one failed.
// -----------------------------------------------------------------------

const USER_AGENT = "signal-log-personal/1.0 (contact: you@example.com)";

const QUICK_TIMEOUT_MS = Number(process.env.REDLIB_QUICK_TIMEOUT_MS) || 10000;
const COLD_START_TIMEOUT_MS = Number(process.env.REDLIB_COLD_START_TIMEOUT_MS) || 70000;
const COOLDOWN_MS = Number(process.env.REDLIB_COOLDOWN_MS) || 120000;

function cleanUrl(u) {
  return String(u || "").trim().replace(/\/+$/, "");
}

// Primary first, then extras; de-duplicated.
const INSTANCES = (() => {
  const primary = cleanUrl(process.env.REDLIB_URL);
  const extras = (process.env.REDLIB_URLS || "").split(",").map(cleanUrl).filter(Boolean);
  const out = [];
  for (const u of [primary, ...extras]) if (u && !out.includes(u)) out.push(u);
  return out.map((url, i) => ({ url, primary: i === 0 && url === primary }));
})();

// url -> timestamp until which the instance is skipped
const cooldownUntil = new Map();

export function redlibEnabled() {
  return INSTANCES.length > 0;
}

// Thrown for "the instance answered, but it can't serve us" (blocked by
// Reddit, error page, unexpected markup). Never retried.
class RedlibInstanceError extends Error {
  constructor(message, { retryable = false } = {}) {
    super(message);
    this.retryable = retryable;
  }
}

// Recognises Redlib's own error page. Its title is the error message itself
// (e.g. "Failed to parse page JSON data: expected value at line 1 column 1 |
// /r/popular/new.json"), and it's served instead of any posts.
function detectRedlibError(html, $) {
  if (!html) return "empty response";
  const text = $("body").text();
  const m =
    text.match(/Failed to parse page JSON data[^\n|]*/i) ||
    text.match(/Too many requests[^\n]*/i) ||
    text.match(/Reddit (?:API )?(?:returned|error)[^\n]*/i) ||
    text.match(/Rate limit[^\n]*/i);
  if (m) return m[0].trim().slice(0, 160);
  if ($("#error, .error").length && !$("div.post").length) {
    return $("#error h1, .error h1, h1").first().text().trim().slice(0, 160) || "Redlib error page";
  }
  return null;
}

async function request(url, timeoutMs) {
  let res;
  try {
    res = await axios.get(url, {
      headers: { "User-Agent": USER_AGENT },
      timeout: timeoutMs,
      validateStatus: () => true, // inspect status ourselves
      responseType: "text",
      transformResponse: (d) => d,
    });
  } catch (err) {
    const code = err.code || "";
    const timedOut = code === "ECONNABORTED" || code === "ETIMEDOUT" || /timeout/i.test(err.message || "");
    const reset = code === "ECONNRESET" || code === "EPIPE";
    throw new RedlibInstanceError(timedOut ? `timed out after ${timeoutMs}ms` : `network error ${code || err.message}`, {
      retryable: timedOut || reset, // ENOTFOUND / ECONNREFUSED won't fix themselves
    });
  }
  // Render's proxy answers 502/503/504 while a sleeping service wakes up.
  if ([502, 503, 504].includes(res.status)) {
    throw new RedlibInstanceError(`HTTP ${res.status} (instance waking up or down)`, { retryable: true });
  }
  return res;
}

// Fetch a page from one instance. Cold-start retry only when allowed.
async function fetchHtml(instance, path) {
  const url = `${instance.url}${path}`;
  let res;
  try {
    res = await request(url, QUICK_TIMEOUT_MS);
  } catch (err) {
    if (!(err instanceof RedlibInstanceError) || !err.retryable || !instance.primary) throw err;
    res = await request(url, COLD_START_TIMEOUT_MS); // likely a cold start now underway
  }
  const html = typeof res.data === "string" ? res.data : String(res.data ?? "");
  return { html, status: res.status };
}

// Run `op(instance)` against each instance until one succeeds.
async function withInstances(opName, op) {
  if (!redlibEnabled()) throw new Error("REDLIB_URL is not configured");
  const now = Date.now();
  const failures = [];
  let tried = 0;

  for (const inst of INSTANCES) {
    const until = cooldownUntil.get(inst.url) || 0;
    if (until > now) {
      failures.push(`${inst.url}: skipped (cooling down, ${Math.round((until - now) / 1000)}s left)`);
      continue;
    }
    tried++;
    try {
      const result = await op(inst);
      cooldownUntil.delete(inst.url);
      return result;
    } catch (err) {
      cooldownUntil.set(inst.url, Date.now() + COOLDOWN_MS);
      failures.push(`${inst.url}: ${err.message}`);
    }
  }

  // Everything was in cooldown: give the primary one fresh chance rather than
  // locking the app out for the whole cooldown window.
  if (tried === 0) {
    failures.length = 0;
    const inst = INSTANCES[0];
    try {
      const result = await op(inst);
      cooldownUntil.delete(inst.url);
      return result;
    } catch (err) {
      cooldownUntil.set(inst.url, Date.now() + COOLDOWN_MS);
      failures.push(`${inst.url}: ${err.message}`);
    }
  }

  throw new Error(`Redlib ${opName} unavailable — ${failures.join("; ")}`);
}

// "Oct 13 2026, 07:12:55 UTC" -> unix seconds (null if the title isn't a parseable date)
function redlibCreatedUtc(title) {
  if (!title) return null;
  const ms = Date.parse(/utc|gmt|z$/i.test(title) ? title : title + " UTC");
  return isNaN(ms) ? null : Math.floor(ms / 1000);
}

// Mirrors parseSearchResults()'s output shape in scraper.js, so callers
// (searchReddit's fallback) don't need to care which source produced it.
function parseRedlibSearchResults($, limit) {
  const results = [];
  $("div.post").each((_, el) => {
    if (results.length >= limit) return;
    const $el = $(el);
    const titleLink = $el.find("h2.post_title a, h1.post_title a").first();
    const permalink = titleLink.attr("href") || "";
    const communityLink = $el.find("a.post_subreddit").first();
    const authorLink = $el.find("a.post_author").first();
    const createdSpan = $el.find("span.created").first();
    const scoreEl = $el.find("div.post_score").first();
    const commentsLink = $el.find("a.post_comments").first();

    results.push({
      id: $el.attr("id") || permalink,
      title: titleLink.text().trim(),
      permalink,
      isExternalLink: false, // Redlib's post_title link is always the actual thread, unlike old.reddit's title-href quirk
      author: (authorLink.text().trim() || "").replace(/^u\//, "") || null,
      score: parseInt((scoreEl.text() || "0").trim(), 10) || 0,
      numComments: parseInt((commentsLink.text() || "0").trim(), 10) || 0,
      createdUtc: redlibCreatedUtc(createdSpan.attr("title")), // Redlib puts the absolute time in the span's title, e.g. "Oct 13 2026, 07:12:55 UTC"
      relTime: createdSpan.text().trim() || null, // e.g. "3 hours ago" — already exactly the format the app displays
      subreddit: (communityLink.text().trim() || "").replace(/^r\//, ""),
    });
  });
  return results;
}


export async function searchRedlib(query, { subreddit, sort = "relevance", limit = 25, timeRange = "" } = {}) {
  return withInstances("search", (inst) => searchOneInstance(inst, query, { subreddit, sort, limit, timeRange }));
}

async function searchOneInstance(inst, query, { subreddit, sort, limit, timeRange }) {
  const basePath = subreddit ? `/r/${encodeURIComponent(subreddit)}` : "";
  let path = `${basePath}/search?q=${encodeURIComponent(query)}&sort=${sort}&restrict_sr=${subreddit ? "on" : "off"}`;
  if (timeRange) path += `&t=${encodeURIComponent(timeRange)}`;

  const allResults = [];
  let nextPath = path;
  let pageCount = 0;
  const MAX_PAGES = 10;

  while (nextPath && allResults.length < limit && pageCount < MAX_PAGES) {
    const { html, status } = await fetchHtml(inst, nextPath);
    const $ = cheerio.load(html);
    const pageResults = parseRedlibSearchResults($, Infinity);

    if (!pageResults.length) {
      // On the first page, "no posts" is only believable if Redlib says so
      // cleanly. An error page / non-200 / unknown markup must fail loudly
      // so the next instance (or old.reddit.com) gets a turn.
      if (pageCount === 0) {
        const redlibErr = detectRedlibError(html, $);
        if (redlibErr) throw new RedlibInstanceError(`Redlib error page: ${redlibErr}`);
        if (status >= 400) throw new RedlibInstanceError(`HTTP ${status}`);
        const looksLikeRedlib = $("nav#logo, #search, footer, .post, #posts").length > 0 || /redlib/i.test(html);
        if (!looksLikeRedlib) throw new RedlibInstanceError("unrecognised page (not Redlib markup)");
      }
      break;
    }
    for (const r of pageResults) allResults.push(r);

    // Redlib's own pagination uses ?after=<cursor> in the NEXT link.
    const nextHref = $("footer a[href*='after=']").first().attr("href");
    if (!nextHref) break;
    let candidate;
    if (nextHref.startsWith("http")) {
      try { const u = new URL(nextHref); candidate = u.pathname + u.search; } catch { break; }
    } else {
      candidate = `${basePath}/search${nextHref.startsWith("?") ? nextHref : "?" + nextHref}`;
    }
    if (candidate === nextPath) break;
    nextPath = candidate;
    pageCount++;
  }

  // Keep permalink as a bare path (e.g. "/r/mit/comments/xxx/slug/"), not
  // prefixed with any Redlib domain — Redlib mirrors Reddit's permalink
  // structure, so "View on Reddit ↗" always points at real reddit.com no
  // matter which instance (or old.reddit.com) served the data.
  return allResults.slice(0, limit).map((r) => ({
    ...r,
    permalink: r.permalink.startsWith("http") ? new URL(r.permalink).pathname : r.permalink,
  }));
}

function parseOneRedlibComment($, $c) {
  const author = ($c.find("> details > summary a.comment_author, > details > summary span.comment_author").first().text().trim() || "").replace(/^u\//, "");
  const scoreText = $c.find("> div.comment_left p.comment_score").first().text().trim();
  const body = $c.find("> details div.comment_body").first().text().trim();
  const replyContainer = $c.find("> details > blockquote.replies").first();
  return {
    id: $c.attr("id"),
    author: author || null,
    score: parseInt(scoreText, 10) || 0,
    body,
    replies: replyContainer.length ? parseRedlibComments($, replyContainer) : [],
  };
}

function parseRedlibComments($, container) {
  const comments = [];
  container.children("div.comment").each((_, el) => {
    comments.push(parseOneRedlibComment($, $(el)));
  });
  return comments;
}


export async function fetchRedlibPost(permalinkOrUrl) {
  // Always reduce to a bare path so the same input works on any instance.
  let path = permalinkOrUrl;
  if (permalinkOrUrl.startsWith("http")) {
    try { const u = new URL(permalinkOrUrl); path = u.pathname + u.search; } catch { /* keep as is */ }
  }
  if (!path.startsWith("/")) path = "/" + path;
  return withInstances("post fetch", (inst) => fetchPostOneInstance(inst, path));
}

async function fetchPostOneInstance(inst, path) {
  const { html, status } = await fetchHtml(inst, path);
  const $ = cheerio.load(html);
  const postEl = $("div.post.highlighted").first();

  if (!postEl.length) {
    const redlibErr = detectRedlibError(html, $);
    if (redlibErr) throw new RedlibInstanceError(`Redlib error page: ${redlibErr}`);
    if (status >= 400) throw new RedlibInstanceError(`HTTP ${status}`);
    throw new RedlibInstanceError("post not found in page (unexpected markup)");
  }

  const post = {
    id: postEl.attr("id"),
    title: postEl.find("h1.post_title").first().clone().children("small,a.post_flair").remove().end().text().trim(),
    author: (postEl.find("a.post_author").first().text().trim() || "").replace(/^u\//, ""),
    score: parseInt(postEl.find("div.post_score").first().text().trim(), 10) || 0,
    selftext: postEl.find("div.post_body").first().text().trim(),
    subreddit: (postEl.find("a.post_subreddit").first().text().trim() || "").replace(/^r\//, ""),
    permalink: `${inst.url}${path}`,
  };

  // Each top-level comment is wrapped in its own <div class="thread"> per
  // Redlib's post.html.
  post.comments = [];
  $("div.thread > div.comment").each((_, el) => {
    post.comments.push(parseOneRedlibComment($, $(el)));
  });

  return post;
}
