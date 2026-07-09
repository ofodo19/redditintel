import * as cheerio from "cheerio";
import { fetchWithRetry } from "./proxy.js";

// Craigslist publishes real RSS feeds for search results — this is a
// sanctioned, built-in feature, not HTML scraping. That's the whole reason
// this module is lower-risk than the platforms that require login.
//
// Craigslist also blocks known cloud/datacenter IPs the same way Reddit
// does (this is what caused the 403s) — routing through the same
// PROXY_API_KEY proxy as Reddit fixes both at once, if you have one configured.
//
// Common categories where research-study/survey/focus-group ads get
// posted (confirmed via published recruitment-methodology research):
//   etc  = Jobs > Et Cetera   (the single most common spot for these ads)
//   ggg  = Gigs               (also very common — paid studies, focus groups)

const MIN_GAP_MS = 1500;
let lastAt = 0;
let queue = Promise.resolve();

function throttledGet(url) {
  queue = queue.then(async () => {
    const wait = Math.max(0, lastAt + MIN_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
    return fetchWithRetry(url, { "User-Agent": "Mozilla/5.0 (signal-log-personal research tool)" });
  });
  return queue;
}

function stripHtml(str) {
  return (str || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Search one Craigslist city/category via its RSS feed.
 * city: subdomain, e.g. "newyork", "sfbay", "losangeles"
 * category: Craigslist search-path code, e.g. "etc", "ggg", "vol"
 */
async function searchOne(city, category, query, limit) {
  const url = `https://${city}.craigslist.org/search/${encodeURIComponent(category)}?query=${encodeURIComponent(query)}&format=rss`;
  const res = await throttledGet(url);
  const $ = cheerio.load(res.data, { xmlMode: true });

  const items = [];
  $("item").each((_, el) => {
    if (items.length >= limit) return;
    const $el = $(el);
    items.push({
      title: $el.find("title").first().text().trim(),
      link: $el.find("link").first().text().trim(),
      description: stripHtml($el.find("description").first().text()),
      pubDate: $el.find("pubDate").first().text().trim(),
      city,
      category,
    });
  });
  return items;
}

/**
 * cities: comma-separated list, e.g. "newyork,sfbay,losangeles"
 * categories: comma-separated list, e.g. "etc,ggg"
 */
export async function searchCraigslist(cities, categories, query, limit = 25) {
  const cityList = cities.split(",").map((c) => c.trim()).filter(Boolean);
  const categoryList = categories.split(",").map((c) => c.trim()).filter(Boolean);

  const all = [];
  for (const city of cityList) {
    for (const category of categoryList) {
      try {
        const results = await searchOne(city, category, query, limit);
        all.push(...results);
      } catch (err) {
        // One bad city/category combo (typo, city doesn't have that
        // category, etc.) shouldn't kill the whole search — skip it.
        all.push({
          title: `[Could not fetch ${city}/${category}: ${err.message}]`,
          link: "",
          description: "",
          pubDate: "",
          city,
          category,
          _error: true,
        });
      }
    }
  }
  return all.slice(0, limit * cityList.length * categoryList.length);
}
