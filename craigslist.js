import { webSearch } from "./websearch.js";

// -----------------------------------------------------------------------
// Craigslist search — rebuilt as search-backed discovery (via Serper/Google),
// not a direct request to craigslist.org.
//
// Why: Craigslist blocks/silently drops connections from known cloud IPs
// (this is what caused the 403s, then the timeouts even through the proxy —
// classic sign of a firewall dropping packets rather than replying). Google
// has already indexed Craigslist's public listings, so searching
// "site:cityname.craigslist.org your query" through the same Serper/Google
// path as the Web module sidesteps Craigslist's IP blocking entirely — we
// never talk to craigslist.org's servers at all for the search step. This
// is the same technique a comparable project uses for exactly this problem.
//
// Trade-off: results come from Google's index, so very fresh (last few
// minutes) posts may not show up immediately the way a direct RSS read
// would have — Google's crawl has some lag. In exchange, this actually
// works reliably instead of timing out.
// -----------------------------------------------------------------------

export async function searchCraigslist(cities, extraKeywords, query, { gl = "", tbs, num = 25 } = {}) {
  const cityList = (cities || "").split(",").map((c) => c.trim()).filter(Boolean);
  const domainClauses = (cityList.length ? cityList : ["www"]).map((c) => `site:${c}.craigslist.org`);
  const filter = domainClauses.length > 1 ? `(${domainClauses.join(" OR ")})` : domainClauses[0];

  const extra = (extraKeywords || "").trim();
  const fullQuery = extra ? `${query} ${extra}` : query;

  const results = await webSearch(fullQuery, { filter, num, gl, tbs });
  return results.map((r) => ({
    title: r.title,
    link: r.link,
    snippet: r.snippet,
    date: r.date,
    city: cityList.join(",") || "any",
  }));
}
