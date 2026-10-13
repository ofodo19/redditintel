import * as cheerio from "cheerio";
import axios from "axios";

// -----------------------------------------------------------------------
// Fallback for when old.reddit.com's logged-out access is blocked (which
// started happening ~July 2026 — see conversation notes). Redlib is a
// self-hostable, open-source Reddit front-end that renders plain
// server-side HTML (no JS needed to view it), so if you've deployed your
// own instance and set REDLIB_URL, this module gets tried when the
// old.reddit.com path fails.
//
// Honest caveat carried over from the research that led here: Redlib
// fetches Reddit's own .json endpoints internally, the same mechanism
// that's under pressure generally — self-hosting isn't a guaranteed fix,
// just a reasonable, low-cost thing to try. If it also fails, that
// failure gets surfaced clearly rather than silently swallowed.
//
// Selectors below are taken directly from Redlib's actual template source
// (github.com/redlib-org/redlib/templates/{search,post,comment,utils}.html)
// rather than guessed — should stay accurate unless Redlib changes its
// own markup.
// -----------------------------------------------------------------------

const REDLIB_URL = (process.env.REDLIB_URL || "").replace(/\/$/, "");
const USER_AGENT = "signal-log-personal/1.0 (contact: you@example.com)";

// Render's free tier sleeps a service after ~15 min of no traffic, and
// waking it back up can take 30-60+ seconds for something like Redlib (a
// compiled Rust binary in a Docker image — slower to cold-start than a
// typical Node app). A single ~25s timeout was giving up before a cold
// start actually finished, which is why this looked like it "only works
// right after visiting the URL manually" — that visit was the thing
// waking it up; the app's own request was timing out before that
// finished. Fixed with two stages: a quick check first (fast when already
// warm, the common case if you've set up a keep-alive ping), then one
// patient retry with a much longer timeout if that fails, to cover a cold
// start that's now actually in progress (the first request is usually
// what triggers Render to start spinning the container up at all).
const QUICK_TIMEOUT_MS = Number(process.env.REDLIB_QUICK_TIMEOUT_MS) || 10000;
const COLD_START_TIMEOUT_MS = Number(process.env.REDLIB_COLD_START_TIMEOUT_MS) || 70000;

export function redlibEnabled() {
  return Boolean(REDLIB_URL);
}

async function fetchHtml(url) {
  try {
    const res = await axios.get(url, { headers: { "User-Agent": USER_AGENT }, timeout: QUICK_TIMEOUT_MS });
    return res.data;
  } catch (err) {
    // Give it one patient retry — likely a cold start now underway.
    const res = await axios.get(url, { headers: { "User-Agent": USER_AGENT }, timeout: COLD_START_TIMEOUT_MS });
    return res.data;
  }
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
  if (!redlibEnabled()) throw new Error("REDLIB_URL is not configured");
  const base = subreddit ? `${REDLIB_URL}/r/${encodeURIComponent(subreddit)}` : REDLIB_URL;
  let url = `${base}/search?q=${encodeURIComponent(query)}&sort=${sort}&restrict_sr=${subreddit ? "on" : "off"}`;
  if (timeRange) url += `&t=${encodeURIComponent(timeRange)}`;

  const allResults = [];
  let nextUrl = url;
  let pageCount = 0;
  const MAX_PAGES = 10;

  while (nextUrl && allResults.length < limit && pageCount < MAX_PAGES) {
    const html = await fetchHtml(nextUrl);
    const $ = cheerio.load(html);
    const pageResults = parseRedlibSearchResults($, Infinity);
    if (!pageResults.length) break;
    for (const r of pageResults) allResults.push(r);

    // Redlib's own pagination uses ?after=<cursor> in the NEXT link.
    const nextHref = $("footer a[href*='after=']").first().attr("href");
    if (!nextHref) break;
    const resolvedNext = nextHref.startsWith("http") ? nextHref : `${base}/search${nextHref.startsWith("?") ? nextHref : "?" + nextHref}`;
    if (resolvedNext === nextUrl) break;
    nextUrl = resolvedNext;
    pageCount++;
  }

  // Keep permalink as a bare path (e.g. "/r/mit/comments/xxx/slug/"), not
  // prefixed with the Redlib domain — Redlib mirrors Reddit's own permalink
  // structure exactly, so this stays consistent with what old.reddit.com
  // results already look like. That matters for two things: the app's
  // "View on Reddit ↗" link should always point at real reddit.com
  // regardless of which source actually served the data, and fetchPost()'s
  // Redlib-first/old.reddit-fallback logic works uniformly on a bare path
  // either way.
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
  if (!redlibEnabled()) throw new Error("REDLIB_URL is not configured");
  const url = permalinkOrUrl.startsWith("http") && permalinkOrUrl.includes(REDLIB_URL)
    ? permalinkOrUrl
    : `${REDLIB_URL}${permalinkOrUrl.startsWith("http") ? new URL(permalinkOrUrl).pathname : permalinkOrUrl}`;

  const html = await fetchHtml(url);
  const $ = cheerio.load(html);
  const postEl = $("div.post.highlighted").first();

  const post = {
    id: postEl.attr("id"),
    title: postEl.find("h1.post_title").first().clone().children("small,a.post_flair").remove().end().text().trim(),
    author: (postEl.find("a.post_author").first().text().trim() || "").replace(/^u\//, ""),
    score: parseInt(postEl.find("div.post_score").first().text().trim(), 10) || 0,
    selftext: postEl.find("div.post_body").first().text().trim(),
    subreddit: (postEl.find("a.post_subreddit").first().text().trim() || "").replace(/^r\//, ""),
    permalink: url,
  };

  // Each top-level comment is wrapped in its own <div class="thread"> per
  // Redlib's post.html — this is the real structure, confirmed from source
  // (not guessed), replacing an earlier over-complicated attempt.
  post.comments = [];
  $("div.thread > div.comment").each((_, el) => {
    post.comments.push(parseOneRedlibComment($, $(el)));
  });

  return post;
}
