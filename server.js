import express from "express";
import { fetchSubreddit, searchReddit, fetchPost } from "./scraper.js";
import { collectKeys } from "./keys.js";
// Multi-platform search (X / Twitter, Facebook, LinkedIn, Craigslist, General Web, University
// Research) — ported from the signal2 project. It's a CommonJS package (see platforms/package.json).
import platformsRouter from "./platforms/routes.js";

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
// X / Twitter, Facebook, LinkedIn, Craigslist, General Web, University Research
// -----------------------------------------------------------------------
// Behaves exactly like signal2's /api/search + /api/expand + /api/quota, but mounted here so it
// doesn't collide with the Reddit routes above (/api/search is Reddit). It sits behind the same
// API-key check as everything else.
app.use("/api/platforms", platformsRouter);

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
