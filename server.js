import express from "express";
import { fetchSubreddit, searchReddit, fetchPost } from "./scraper.js";

const app = express();
const PORT = process.env.PORT || 3000;

// -----------------------------------------------------------------------
// Privacy / access control
// -----------------------------------------------------------------------
// Set this before starting the server:
//   API_KEY=some-long-random-string node server.js
// The app (webapp/index.html) sends this back as an `x-api-key` header.
// This is NOT encryption — it just means anyone who stumbles onto this
// server's address without the key gets rejected. Real privacy comes from
// where you run this (see server/README.md): keep it off the public
// internet entirely (Termux on your own phone, or a home server reachable
// only over Tailscale/your LAN).
const API_KEY = process.env.API_KEY;

app.use((req, res, next) => {
  // CORS: required so the WebView app (loaded from a file:// or app://
  // origin) is allowed to call this server at all. This does not gate
  // *who* can call the API — the API key below does that.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use((req, res, next) => {
  if (!API_KEY) return next(); // no key configured = open (fine only on a fully private LAN/loopback)
  if (req.headers["x-api-key"] !== API_KEY) {
    return res.status(401).json({ error: "missing or invalid API key" });
  }
  next();
});

// -----------------------------------------------------------------------
// Routes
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
    res.json({ query: q, subreddit: subreddit || null, count: results.length, results });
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

app.get("/api/health", (req, res) => res.json({ ok: true }));

// Bind to all interfaces so it's reachable on your LAN/Tailscale — but see
// server/README.md before doing this on anything other than a trusted
// private network.
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Signal Log server running on port ${PORT}`);
  console.log(API_KEY ? "API key required." : "WARNING: no API_KEY set — anyone reaching this address can use it.");
});
