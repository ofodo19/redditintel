import { webSearch, webSearchSmart } from "./websearch.js";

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
