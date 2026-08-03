import * as cheerio from "cheerio";
import { fetchWithRetry } from "./proxy.js";

// -----------------------------------------------------------------------
// Generic "expand this result" fetcher for Web/university/general search
// results — genuinely public pages, no login wall, so a direct fetch (same
// pattern as Reddit/Craigslist, through the same proxy) is fine here.
//
// This deliberately does NOT get used for X/LinkedIn/Facebook discovery
// results — those stay external-link-only. There's no more content to
// surface there without a logged-in session, which is the same line drawn
// everywhere else in this project.
// -----------------------------------------------------------------------
export async function fetchWebPageContent(url) {
  const res = await fetchWithRetry(url, { "User-Agent": "Mozilla/5.0 (signal-log-personal research tool)" });
  const $ = cheerio.load(res.data);
  $("script, style, noscript, nav, footer, header, iframe").remove();

  // Try common "main content" containers first, since raw <body> text
  // usually drags in menus/boilerplate; fall back to body if none look
  // substantial enough to be the real content.
  let text = "";
  for (const sel of ["article", "main", "#content", ".content", "#main", "body"]) {
    const candidate = $(sel).first().text().replace(/\s+/g, " ").trim();
    if (candidate.length > 200) { text = candidate; break; }
  }
  if (!text) text = $("body").text().replace(/\s+/g, " ").trim();

  return {
    title: $("title").first().text().trim(),
    body: text.slice(0, 8000), // capped so one page can't balloon the response
    url,
  };
}
