import * as cheerio from "cheerio";
import { fetchWithRetry } from "./proxy.js";
import { redlibEnabled, searchRedlib, fetchRedlibPost } from "./redlib.js";
import { searchRedditJson, fetchRedditPostJson } from "./redditSource.js";

const BASE_URL = "https://old.reddit.com";
const USER_AGENT = "signal-log-personal/1.0 (contact: you@example.com)"; // set a real contact
const MIN_REQUEST_GAP_MS = 1500;
const CACHE_TTL_MS = 60 * 1000;

let lastRequestAt = 0;
let queue = Promise.resolve();
const cache = new Map();

function throttledGet(url) {
  queue = queue.then(async () => {
    const wait = Math.max(0, lastRequestAt + MIN_REQUEST_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
    return fetchWithRetry(url, { "User-Agent": USER_AGENT });
  });
  return queue;
}

// Reddit began requiring login for old.reddit.com's logged-out experience
// starting ~July 2026 (announced June 30, 2026, framed as an anti-scraping
// measure). When that happens, a request that used to return search/listing
// HTML instead gets redirected to a login page, or the page includes a
// login prompt instead of the expected content. Detecting this explicitly
// turns a silent "0 results" into a clear, honest error instead of looking
// like a bug in the query or parser.
function looksLikeLoginWall(html, finalUrl) {
  if (finalUrl && /\/login\b/i.test(finalUrl)) return true;
  if (!html) return false;
  return (
    /name=["']?dest["']?/i.test(html) && /login/i.test(html) && /<form[^>]*login/i.test(html)
  ) || /you must log ?in/i.test(html) || /log in to continue/i.test(html);
}

async function cachedFetch(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.html;
  const res = await throttledGet(url);
  const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || (res.request && res.request.responseURL) || null;
  if (looksLikeLoginWall(res.data, finalUrl)) {
    throw new Error(
      "Reddit is requiring login to view this page (old.reddit.com's logged-out access was restricted starting ~July 2026). " +
      "This scraper only reads logged-out public pages, so it can no longer reach this content — see the conversation notes for options."
    );
  }
  cache.set(url, { html: res.data, at: Date.now() });
  return res.data;
}

// ---------------------------------------------------------------------------
// Shared parsing helpers
// ---------------------------------------------------------------------------

/** Parses "thing"-style listing rows (subreddit hot/new/top/rising pages). */
function parseListingThings($, limit) {
  const posts = [];
  $("div.thing[data-fullname]").each((_, el) => {
    if (posts.length >= limit) return;
    const $el = $(el);
    posts.push({
      id: $el.attr("data-fullname"),
      title: $el.find("a.title").first().text().trim(),
      url: $el.attr("data-url"),
      permalink: $el.attr("data-permalink"),
      author: $el.attr("data-author"),
      score: Number($el.attr("data-score")) || 0,
      numComments: Number($el.attr("data-comments-count")) || 0,
      createdUtc: Number($el.attr("data-timestamp")) / 1000 || null,
      subreddit: $el.attr("data-subreddit"),
    });
  });
  return posts;
}

/** Parses search-results-page rows, which use a different wrapper than listings. */
function parseSearchResults($, limit) {
  const results = [];
  // Old Reddit's search page wraps each hit in .search-result-link, not .thing —
  // this was the bug causing search to always return zero results.
  $("div.search-result-link").each((_, el) => {
    if (results.length >= limit) return;
    const $el = $(el);
    const titleLink = $el.find("a.search-title").first();
    const titleHref = titleLink.attr("href") || "";
    const scoreText = $el.find(".search-score").first().text().trim(); // e.g. "42 points"
    const commentsText = $el.find(".search-comments").first().text().trim(); // e.g. "13 comments"
    const commentsHref = $el.find(".search-comments").first().attr("href") || "";

    // The title link's href is NOT reliably the comments page — for link
    // posts (anything submitting an external URL) it points to that
    // external URL instead, which is what caused clicking a result to load
    // the wrong thing (e.g. the subreddit's own front page/sidebar, if the
    // href happened to resolve there). data-permalink (when present) and
    // the "N comments" link are both reliably the actual thread URL
    // regardless of post type, so prefer those over the title's href.
    const dataPermalink = $el.attr("data-permalink");
    let permalink;
    if (dataPermalink) {
      permalink = dataPermalink;
    } else if (/\/comments\//.test(commentsHref)) {
      permalink = commentsHref;
    } else if (/\/comments\//.test(titleHref)) {
      permalink = titleHref;
    } else {
      permalink = titleHref; // last resort — may be an external link for link-posts
    }

    // Prefer a real timestamp: data-timestamp if the row happens to carry
    // one, else the <time datetime="..."> ISO string Old Reddit renders
    // next to "submitted X ago" on search result rows.
    let createdUtc = null;
    const dataTimestamp = $el.attr("data-timestamp");
    if (dataTimestamp) {
      createdUtc = Number(dataTimestamp) / 1000;
    } else {
      const iso = $el.find("time").first().attr("datetime");
      if (iso) {
        const parsed = Date.parse(iso);
        if (!isNaN(parsed)) createdUtc = parsed / 1000;
      }
    }

    results.push({
      id: $el.attr("data-fullname") || permalink,
      title: titleLink.text().trim(),
      permalink,
      isExternalLink: !/\/comments\//.test(permalink), // true = link post, no reddit thread to expand
      author: $el.attr("data-author") || $el.find(".search-author a").first().text().trim() || null,
      score: parseInt(scoreText, 10) || 0,
      numComments: parseInt(commentsText, 10) || 0,
      createdUtc,
      subreddit: $el.attr("data-subreddit") || ($el.find(".search-subreddit-link").first().text().trim() || "").replace(/^r\//, ""),
    });
  });
  return results;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function fetchSubreddit(subreddit, sort = "hot", limit = 25, timeRange = "") {
  let url = `${BASE_URL}/r/${encodeURIComponent(subreddit)}/${sort}/`;
  if (timeRange && (sort === "top" || sort === "controversial")) {
    url += `?t=${encodeURIComponent(timeRange)}`;
  }
  const html = await cachedFetch(url);
  const $ = cheerio.load(html);
  return parseListingThings($, limit);
}

async function searchOldReddit(query, { subreddit, sort = "relevance", limit = 25, timeRange = "" } = {}) {
  const base = subreddit ? `${BASE_URL}/r/${encodeURIComponent(subreddit)}` : BASE_URL;
  let url = `${base}/search/?q=${encodeURIComponent(query)}&sort=${sort}&restrict_sr=${subreddit ? "on" : "off"}`;
  if (timeRange) url += `&t=${encodeURIComponent(timeRange)}`;

  // Old Reddit's search page only returns ~25 results per page — this was
  // the cause of results seeming to cap out around ~22 regardless of the
  // requested limit. Follow the page's own "next" pagination link until we
  // have enough results or run out of pages, same as scrolling/clicking
  // "next" manually would.
  const allResults = [];
  let nextUrl = url;
  let pageCount = 0;
  const MAX_PAGES = 10; // safety cap: ~25/page × 10 = up to ~250, plenty for a 100-entry request
  let lastHtml = null;
  let lastUrl = url;

  while (nextUrl && allResults.length < limit && pageCount < MAX_PAGES) {
    const html = await cachedFetch(nextUrl);
    lastHtml = html;
    lastUrl = nextUrl;
    const $ = cheerio.load(html);
    const pageResults = parseSearchResults($, Infinity); // take everything on this page; slice to limit at the end
    if (!pageResults.length) break; // empty page — nothing more to find

    for (const r of pageResults) allResults.push(r);

    const nextHref = $(".next-button a").first().attr("href") || $("a[rel~='next']").first().attr("href");
    const resolvedNext = nextHref ? (nextHref.startsWith("http") ? nextHref : `${BASE_URL}${nextHref}`) : null;
    if (!resolvedNext || resolvedNext === nextUrl) break; // no next link, or Reddit looped back — stop
    nextUrl = resolvedNext;
    pageCount++;
  }

  const results = allResults.slice(0, limit);

  // If we came back completely empty, attach a look at what Reddit actually
  // sent — non-enumerable so it doesn't show up in normal array iteration/
  // JSON.stringify of the array itself, but the /api/search route reads it
  // explicitly to include as a `debug` field in the response.
  if (results.length === 0 && lastHtml) {
    const $ = cheerio.load(lastHtml);
    const pageTitle = $("title").first().text().trim();
    const bodyText = $("body").text().replace(/\s+/g, " ").trim();
    Object.defineProperty(results, "_debug", {
      value: {
        fetchedUrl: lastUrl,
        pageTitle,
        htmlLength: lastHtml.length,
        bodySnippet: bodyText.slice(0, 400),
        mentionsLogin: /log ?in|sign ?in/i.test(pageTitle) || /log ?in|sign ?in/i.test(bodyText.slice(0, 1000)),
      },
      enumerable: false,
    });
  }

  return results;
}

// Public entry point: tries Redlib first (if REDLIB_URL is configured) —
// old.reddit.com's logged-out access has been unreliable (returns an empty
// JS-shell page instead of throwing, which is why zero results, not just
// thrown errors, is treated as a reason to try the other source), so
// Redlib is the priority when available. old.reddit.com is the fallback,
// tried automatically if Redlib fails, returns nothing, or isn't configured.
export async function searchReddit(query, opts = {}) {
  // 1) Reddit JSON via scraping services (OAuth API as its fallback).
  let jsonErr = null;
  try {
    const r = await searchRedditJson(query, opts);
    if (r.length > 0) return r;
  } catch (err) {
    jsonErr = err;
  }

  // 2) Legacy sources, only if the above failed or found nothing: Redlib
  //    (when REDLIB_URL is set), then old.reddit.com.
  let firstResults = [];
  let firstErr = null;
  let firstSource = null;
  if (redlibEnabled()) {
    firstSource = "redlib";
    try {
      firstResults = await searchRedlib(query, opts);
    } catch (err) {
      firstErr = err;
    }
  }
  if (firstResults.length > 0) return firstResults;

  let secondResults = [];
  let secondErr = null;
  try {
    secondResults = await searchOldReddit(query, opts);
  } catch (err) {
    secondErr = err;
  }

  if (secondResults.length > 0) {
    Object.defineProperty(secondResults, "_debug", {
      value: { source: "old.reddit.com", fallbackReason: (jsonErr && jsonErr.message) || (firstErr && firstErr.message) || "no results from earlier sources" },
      enumerable: false,
    });
    return secondResults;
  }

  // Everything failed or came back empty. If the JSON source answered
  // cleanly with zero posts and nothing errored, that's a genuine "no results".
  if (!jsonErr && !firstErr && !secondErr) return secondResults;
  const reasons = [jsonErr && jsonErr.message, firstErr && `Redlib: ${firstErr.message}`, secondErr && `old.reddit.com: ${secondErr.message}`].filter(Boolean);
  throw new Error(`Reddit unavailable — ${reasons.join(" | ")}`);
}

function parseComments($, container) {
  const comments = [];
  container.children("div.comment").each((_, el) => {
    const $c = $(el);
    if ($c.hasClass("deleted")) return;
    const body = $c.find("> .entry .usertext-body .md").first().text().trim();
    const childContainer = $c.find("> .child > .sitetable").first();
    comments.push({
      id: $c.attr("data-fullname"),
      author: $c.attr("data-author"),
      score: Number($c.attr("data-score")) || 0,
      body,
      replies: childContainer.length ? parseComments($, childContainer) : [],
    });
  });
  return comments;
}

async function fetchOldRedditPost(permalinkOrUrl) {
  const url = permalinkOrUrl.startsWith("http")
    ? permalinkOrUrl.replace("https://www.reddit.com", BASE_URL).replace("https://reddit.com", BASE_URL)
    : `${BASE_URL}${permalinkOrUrl}`;
  const html = await cachedFetch(url);
  const $ = cheerio.load(html);
  const postEl = $("div.thing[data-fullname]").first();
  // IMPORTANT: scope selftext/title to postEl, not the whole page. The
  // subreddit's sidebar description lives in an element with the exact
  // same classes (.usertext-body .md) and appears earlier in the raw HTML
  // than the post itself — searching the whole page with $(...) instead of
  // postEl.find(...) was grabbing the sidebar's "Welcome to r/X..." text
  // instead of the actual post body. This was the cause of search results
  // seeming to open the subreddit instead of the real post.
  const post = {
    id: postEl.attr("data-fullname"),
    title: postEl.find("a.title").first().text().trim() || $("a.title").first().text().trim(),
    author: postEl.attr("data-author"),
    score: Number(postEl.attr("data-score")) || 0,
    selftext: postEl.find(".usertext-body .md").first().text().trim(),
    subreddit: postEl.attr("data-subreddit"),
    url: postEl.attr("data-url"),
    permalink: url,
  };
  const topLevelContainer = $(".commentarea > .sitetable").first();
  post.comments = parseComments($, topLevelContainer);
  return post;
}

// Strips any domain off a permalink, whether it's an old.reddit.com URL, a
// Redlib URL, a bare reddit.com URL, or already just a path — since Redlib
// mirrors Reddit's own permalink structure, the same path works against
// either source; only the domain differs.
function extractRedditPath(permalinkOrUrl) {
  if (!permalinkOrUrl.startsWith("http")) return permalinkOrUrl;
  try {
    const u = new URL(permalinkOrUrl);
    return u.pathname + u.search;
  } catch (e) {
    return permalinkOrUrl;
  }
}

// Public entry point: tries Redlib first (if configured), falls back to
// old.reddit.com — same priority as searchReddit above, and for the same
// reason (old.reddit.com's logged-out access has been unreliable).
export async function fetchPost(permalinkOrUrl) {
  const path = extractRedditPath(permalinkOrUrl);
  const errs = [];

  try {
    const post = await fetchRedditPostJson(path);
    if (post.title || post.comments.length) return post;
  } catch (err) {
    errs.push(err.message);
  }

  if (redlibEnabled()) {
    try {
      const post = await fetchRedlibPost(path);
      if (post.title || post.comments.length) return post;
    } catch (err) {
      errs.push(`Redlib: ${err.message}`);
    }
  }

  try {
    return await fetchOldRedditPost(path);
  } catch (err) {
    errs.push(`old.reddit.com: ${err.message}`);
    throw new Error(`Reddit unavailable — ${errs.join(" | ")}`);
  }
}
