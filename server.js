import express from "express";
import { fetchSubreddit, searchReddit, fetchPost } from "./scraper.js";
import { searchCraigslist, fetchCraigslistPost } from "./craigslist.js";
import { webSearch, webSearchSmart, timeRangeToTbs } from "./websearch.js";
import { collectKeys } from "./keys.js";
import { fetchWebPageContent } from "./webpage.js";

const app = express();
const PORT = process.env.PORT || 3000;

// -----------------------------------------------------------------------
// Privacy / access control
// -----------------------------------------------------------------------
// Set one or more before starting the server:
//   API_KEY=some-long-random-string node server.js
// or several, e.g. on Render's Environment tab:
//   API_KEY_1=key-for-my-phone
//   API_KEY_2=key-for-backup-device
// Any of them will be accepted — useful if you want a separate key per
// device without having to update every device when you rotate one.
// The app (webapp/index.html) sends whichever one you configure it with
// back as an `x-api-key` header.
const validApiKeys = collectKeys("API_KEY");

app.use((req, res, next) => {
  // CORS: required so the WebView app (loaded from a file:// or app://
  // origin) is allowed to call this server at all. This does not gate
  // *who* can call the API — the API key check below does that.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Search results should never be cached/revalidated (304) by the browser —
// every fetch should be a real, fresh round trip. Express sets an ETag by
// default, which was causing the browser to silently reuse old responses
// instead of showing what the server actually returns right now.
app.set("etag", false);
app.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Unauthenticated on purpose — this is what an external ping/uptime
// service hits every few minutes to stop Render's free tier from sleeping
// this service. No API key needed, no sensitive data returned.
app.get("/api/health", (req, res) => res.json({ ok: true }));

app.use((req, res, next) => {
  if (!validApiKeys.length) return next(); // no key configured = open (fine only on pure loopback)
  if (!validApiKeys.includes(req.headers["x-api-key"])) {
    return res.status(401).json({ error: "missing or invalid API key" });
  }
  next();
});

// -----------------------------------------------------------------------
// Reddit routes
// -----------------------------------------------------------------------
app.get("/api/subreddit/:name", async (req, res) => {
  try {
    const { name } = req.params;
    const { sort = "hot", limit = 25, t = "" } = req.query;
    const posts = await fetchSubreddit(name, sort, Number(limit), t);
    res.json({ subreddit: name, sort, count: posts.length, posts });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get("/api/search", async (req, res) => {
  try {
    const { q, subreddit, sort = "relevance", limit = 25, t = "" } = req.query;
    if (!q) return res.status(400).json({ error: "missing q param" });
    const results = await searchReddit(q, { subreddit, sort, limit: Number(limit), timeRange: t });
    const payload = { query: q, subreddit: subreddit || null, count: results.length, results };
    if (results._debug) payload.debug = results._debug;
    res.json(payload);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get("/api/post", async (req, res) => {
  try {
    const { url } = req.query;
    if (!url) return res.status(400).json({ error: "missing url param" });
    const post = await fetchPost(url);
    res.json(post);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// -----------------------------------------------------------------------
// Craigslist route — search-backed via Serper/Google (see craigslist.js
// for why: direct requests to craigslist.org from Render were
// timing out/403-ing, same IP-blocking issue Reddit had).
// -----------------------------------------------------------------------
app.get("/api/craigslist", async (req, res) => {
  try {
    const { city, category = "", q, limit = 25, t = "", gl = "", orTerms = "", sort = "" } = req.query;
    if (!q) return res.status(400).json({ error: "missing q param" });
    const keywordAlternatives = orTerms ? orTerms.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const results = await searchCraigslist(city, category, q, {
      gl, tbs: timeRangeToTbs(t), num: Number(limit), keywordAlternatives, sort,
    });
    res.json({ city: city || "any", category, query: q, count: results.length, results });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Expands one specific Craigslist listing's full body text — a single
// request for a post someone actually clicked, not bulk scraping, so it's
// worth trying even though bulk listing search had to move to Serper/Google.
app.get("/api/craigslist/post", async (req, res) => {
  try {
    const { url } = req.query;
    if (!url) return res.status(400).json({ error: "missing url param" });
    const post = await fetchCraigslistPost(url);
    res.json(post);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// -----------------------------------------------------------------------
// General web search (Serper and/or Google Custom Search — see websearch.js)
// -----------------------------------------------------------------------
// The "deep research" scope used to be one compound query like
// "(site:a OR site:b OR ...)" — Serper's free tier rejects that pattern.
// Client now sends filter=__broad__ as a sentinel, and this fans it out
// into separate simple per-site queries instead.
const BROAD_DOMAINS = [
  "surveycircle.com", "callforparticipants.com", "findparticipants.com",
  "prolific.co", "respondent.io", "edu", "reddit.com/r/SampleSize",
];

app.get("/api/websearch", async (req, res) => {
  try {
    const { q, filter = "", num = 10, gl = "", t = "", orTerms = "", sort = "" } = req.query;
    if (!q) return res.status(400).json({ error: "missing q param" });
    const keywordAlternatives = orTerms ? orTerms.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const domainAlternatives = filter === "__broad__" ? BROAD_DOMAINS.map((d) => `site:${d}`) : [];
    const simpleFilter = filter === "__broad__" ? "" : filter;

    let results;
    if (domainAlternatives.length > 1 || keywordAlternatives.length > 1) {
      results = await webSearchSmart(q, {
        domainAlternatives: domainAlternatives.length ? domainAlternatives : [simpleFilter].filter(Boolean),
        keywordAlternatives, num: Number(num), gl, tbs: timeRangeToTbs(t), sort,
      });
    } else {
      results = await webSearch(q, { filter: simpleFilter, num: Number(num), gl, tbs: timeRangeToTbs(t), sort });
    }
    res.json({ query: q, filter: filter || null, gl: gl || null, count: results.length, results });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Expands a general Web/university search result's actual page content.
// Genuinely public pages, no login wall — same category as Reddit/Craigslist,
// not used for X/LinkedIn/Facebook discovery results (see webpage.js).
app.get("/api/webpage", async (req, res) => {
  try {
    const { url } = req.query;
    if (!url) return res.status(400).json({ error: "missing url param" });
    const page = await fetchWebPageContent(url);
    res.json(page);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// -----------------------------------------------------------------------
// Discovery search for X / LinkedIn / Facebook — stays entirely on
// Google/Serper's side of the fence (same mechanism as Web/Craigslist
// above: a "site:x.com your query" search). This never logs into or
// directly requests those platforms, so it doesn't carry the ToS/login-wall
// risk a direct scrape would — it's the same as a person Googling
// "site:x.com keyword" themselves. Only shows whatever's publicly indexed;
// pair with the launcher buttons in the app for live, logged-in browsing.
// -----------------------------------------------------------------------
const DISCOVERY_DOMAINS = { x: "x.com", linkedin: "linkedin.com", facebook: "facebook.com" };

app.get("/api/discover", async (req, res) => {
  try {
    const { platform, q, num = 10, gl = "", t = "", orTerms = "", sort = "" } = req.query;
    const domain = DISCOVERY_DOMAINS[platform];
    if (!domain) return res.status(400).json({ error: "platform must be one of: x, linkedin, facebook" });
    if (!q) return res.status(400).json({ error: "missing q param" });
    const keywordAlternatives = orTerms ? orTerms.split(",").map((s) => s.trim()).filter(Boolean) : [];

    let results;
    if (keywordAlternatives.length > 1) {
      results = await webSearchSmart(q, {
        domainAlternatives: [`site:${domain}`], keywordAlternatives,
        num: Number(num), gl, tbs: timeRangeToTbs(t), sort,
      });
    } else {
      results = await webSearch(q, { filter: `site:${domain}`, num: Number(num), gl, tbs: timeRangeToTbs(t), sort });
    }
    res.json({ platform, query: q, count: results.length, results });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Bind to all interfaces so it's reachable on your LAN/Tailscale — but see
// server/README.md before doing this on anything other than a trusted
// private network.
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Signal Log server running on port ${PORT}`);
  console.log(
    validApiKeys.length
      ? `${validApiKeys.length} API key(s) accepted.`
      : "WARNING: no API_KEY set — anyone reaching this address can use it."
  );
});
