import axios from "axios";
import * as cheerio from "cheerio";

const BASE_URL = "https://old.reddit.com";
const USER_AGENT = "signal-log-personal/1.0 (contact: you@example.com)"; // set a real contact
const MIN_REQUEST_GAP_MS = 1500;
const CACHE_TTL_MS = 60 * 1000;

// -----------------------------------------------------------------------
// Optional: route requests through a scraping-proxy service instead of
// hitting Reddit directly from Render's IP. Set PROXY_API_KEY as an env
// var on Render to turn this on; leave it unset to fetch directly (which
// is what was 403-ing before).
//
// This example uses ScraperAPI's URL pattern (api key + target url as
// query params) since it's one of the most common shapes for these
// services: https://api.scraperapi.com/?api_key=KEY&url=TARGET
// If your provider works differently (e.g. an Authorization header
// instead of a query param, or a different base URL), swap the URL-
// building line below to match their docs — everything else stays the same.
const PROXY_API_KEY = process.env.PROXY_API_KEY;
const PROXY_BASE = process.env.PROXY_BASE || "https://api.scraperapi.com/";

function buildFetchUrl(targetUrl) {
  if (!PROXY_API_KEY) return targetUrl; // no proxy configured — fetch directly
  return `${PROXY_BASE}?api_key=${PROXY_API_KEY}&url=${encodeURIComponent(targetUrl)}`;
}

let lastRequestAt = 0;
let queue = Promise.resolve();
const cache = new Map();

function throttledGet(url) {
  queue = queue.then(async () => {
    const wait = Math.max(0, lastRequestAt + MIN_REQUEST_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
    const fetchUrl = buildFetchUrl(url);
    return axios.get(fetchUrl, { headers: { "User-Agent": USER_AGENT }, timeout: 20000 });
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

export async function fetchSubreddit(subreddit, sort = "hot", limit = 25) {
  const url = `${BASE_URL}/r/${encodeURIComponent(subreddit)}/${sort}/`;
  const html = await cachedFetch(url);
  const $ = cheerio.load(html);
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

export async function searchReddit(query, { subreddit, sort = "relevance", limit = 25 } = {}) {
  const base = subreddit ? `${BASE_URL}/r/${encodeURIComponent(subreddit)}` : BASE_URL;
  const url = `${base}/search/?q=${encodeURIComponent(query)}&sort=${sort}&restrict_sr=${subreddit ? "on" : "off"}`;
  const html = await cachedFetch(url);
  const $ = cheerio.load(html);
  const results = [];
  $("div.thing[data-fullname]").each((_, el) => {
    if (results.length >= limit) return;
    const $el = $(el);
    results.push({
      id: $el.attr("data-fullname"),
      title: $el.find("a.title").first().text().trim(),
      permalink: $el.attr("data-permalink"),
      author: $el.attr("data-author"),
      score: Number($el.attr("data-score")) || 0,
      numComments: Number($el.attr("data-comments-count")) || 0,
      subreddit: $el.attr("data-subreddit"),
    });
  });
  return results;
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
  };
  const topLevelContainer = $(".commentarea > .sitetable").first();
  post.comments = parseComments($, topLevelContainer);
  return post;
}
