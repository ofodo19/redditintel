import axios from "axios";
import * as cheerio from "cheerio";

const BASE_URL = "https://old.reddit.com";
const USER_AGENT = "signal-log-personal/1.0 (contact: you@example.com)"; // set a real contact
const MIN_REQUEST_GAP_MS = 1500;
const CACHE_TTL_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 25000;

// -----------------------------------------------------------------------
// Optional: route requests through a scraping-proxy service instead of
// hitting Reddit directly from Render's IP. Set PROXY_API_KEY as an env
// var on Render to turn this on; leave it unset to fetch directly.
//
// If your provider's free tier has its own short internal timeout (this is
// the likely cause of "timeout of 2000ms exceeded" errors), check their
// docs for a timeout/render query param and set PROXY_EXTRA_PARAMS on
// Render to whatever they call it, e.g. "timeout=15000" or "render=false".
const PROXY_API_KEY = process.env.PROXY_API_KEY;
const PROXY_BASE = process.env.PROXY_BASE || "https://api.scraperapi.com/";
const PROXY_EXTRA_PARAMS = process.env.PROXY_EXTRA_PARAMS || "";

function buildFetchUrl(targetUrl) {
  if (!PROXY_API_KEY) return targetUrl;
  let proxyUrl = `${PROXY_BASE}?api_key=${PROXY_API_KEY}&url=${encodeURIComponent(targetUrl)}`;
  if (PROXY_EXTRA_PARAMS) proxyUrl += `&${PROXY_EXTRA_PARAMS}`;
  return proxyUrl;
}

let lastRequestAt = 0;
let queue = Promise.resolve();
const cache = new Map();

async function rawGet(url) {
  const fetchUrl = buildFetchUrl(url);
  return axios.get(fetchUrl, { headers: { "User-Agent": USER_AGENT }, timeout: REQUEST_TIMEOUT_MS });
}

function throttledGet(url) {
  queue = queue.then(async () => {
    const wait = Math.max(0, lastRequestAt + MIN_REQUEST_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
    try {
      return await rawGet(url);
    } catch (err) {
      // One automatic retry — covers transient proxy-side timeouts/hiccups.
      await new Promise((r) => setTimeout(r, 1000));
      return await rawGet(url);
    }
  });
  return queue;
}

async function cachedFetch(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.html;
  const res = await throttledGet(url);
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
    const href = titleLink.attr("href") || "";
    const scoreText = $el.find(".search-score").first().text().trim(); // e.g. "42 points"
    const commentsText = $el.find(".search-comments").first().text().trim(); // e.g. "13 comments"

    results.push({
      id: $el.attr("data-fullname") || href,
      title: titleLink.text().trim(),
      permalink: href, // absolute URL — fetchPost() handles absolute URLs already
      author: $el.attr("data-author") || $el.find(".search-author a").first().text().trim() || null,
      score: parseInt(scoreText, 10) || 0,
      numComments: parseInt(commentsText, 10) || 0,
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

export async function searchReddit(query, { subreddit, sort = "relevance", limit = 25, timeRange = "" } = {}) {
  const base = subreddit ? `${BASE_URL}/r/${encodeURIComponent(subreddit)}` : BASE_URL;
  let url = `${base}/search/?q=${encodeURIComponent(query)}&sort=${sort}&restrict_sr=${subreddit ? "on" : "off"}`;
  if (timeRange) url += `&t=${encodeURIComponent(timeRange)}`;
  const html = await cachedFetch(url);
  const $ = cheerio.load(html);
  return parseSearchResults($, limit);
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

export async function fetchPost(permalinkOrUrl) {
  const url = permalinkOrUrl.startsWith("http")
    ? permalinkOrUrl.replace("https://www.reddit.com", BASE_URL).replace("https://reddit.com", BASE_URL)
    : `${BASE_URL}${permalinkOrUrl}`;
  const html = await cachedFetch(url);
  const $ = cheerio.load(html);
  const postEl = $("div.thing[data-fullname]").first();
  const post = {
    id: postEl.attr("data-fullname"),
    title: $("a.title").first().text().trim(),
    author: postEl.attr("data-author"),
    score: Number(postEl.attr("data-score")) || 0,
    selftext: $(".usertext-body .md").first().text().trim(),
    subreddit: postEl.attr("data-subreddit"),
    url: postEl.attr("data-url"),
    permalink: url,
  };
  const topLevelContainer = $(".commentarea > .sitetable").first();
  post.comments = parseComments($, topLevelContainer);
  return post;
}
