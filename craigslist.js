import { webSearch, webSearchSmart } from "./websearch.js";
import * as cheerio from "cheerio";
import { fetchWithRetry } from "./proxy.js";

// -----------------------------------------------------------------------
// Craigslist search — search-backed discovery (via Serper/Google), not a
// direct request to craigslist.org (which blocks/drops cloud-server
// connections, same as it did with Reddit).
//
// Multi-city searches used to be built as one compound query like
// "(site:newyork.craigslist.org OR site:sfbay.craigslist.org)" — Serper's
// free tier rejects that pattern ("Query pattern not allowed for free
// accounts"). Now each city is a separate simple query, run in parallel
// and merged — same coverage, no compound query ever sent.
// -----------------------------------------------------------------------

export async function searchCraigslist(cities, extraKeywords, query, { gl = "", tbs, num = 25, keywordAlternatives = [] } = {}) {
  const cityList = (cities || "").split(",").map((c) => c.trim()).filter(Boolean);
  const domainAlternatives = (cityList.length ? cityList : ["www"]).map((c) => `site:${c}.craigslist.org`);

  const extra = (extraKeywords || "").trim();
  const base = extra ? `${query} ${extra}` : query;

  let results;
  if (domainAlternatives.length > 1 || keywordAlternatives.length > 1) {
    results = await webSearchSmart(base, { domainAlternatives, keywordAlternatives, num, gl, tbs });
  } else {
    results = await webSearch(base, { filter: domainAlternatives[0], num, gl, tbs });
  }

  return results.map((r) => ({
    title: r.title,
    link: r.link,
    snippet: r.snippet,
    date: r.date,
    city: cityList.join(",") || "any",
  }));
}

// -----------------------------------------------------------------------
// Expand one individual listing's full body text. Unlike bulk search (which
// Craigslist blocks from cloud IPs, hence the search-backed approach above),
// a single request for one specific post a person actually clicked on is a
// much lighter footprint — same category as Reddit's fetchPost(), and
// routed through the same PROXY_API_KEY proxy for the same reason.
// This can still fail even with a proxy configured — Craigslist's blocking
// isn't perfectly predictable — so callers should show a clear error rather
// than assume it always works.
// -----------------------------------------------------------------------
export async function fetchCraigslistPost(url) {
  const res = await fetchWithRetry(url, { "User-Agent": "Mozilla/5.0 (signal-log-personal research tool)" });
  const $ = cheerio.load(res.data);
  const body = $("#postingbody").first().text().trim().replace(/^QR Code Link to This Post\s*/i, "");
  const title = $("span.postingtitletext #titletextonly").first().text().trim() || $("title").first().text().trim();
  const price = $("span.price").first().text().trim() || null;
  const location = $("small").first().text().trim().replace(/[()]/g, "") || null;
  const images = [];
  $("#thumbs a.thumb img, .gallery img").each((_, el) => {
    const src = $(el).attr("src");
    if (src) images.push(src.replace("50x50c", "600x450"));
  });
  return { title, body, price, location, images, url };
}
