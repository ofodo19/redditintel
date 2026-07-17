import axios from "axios";
import fs from "fs";
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";

// -----------------------------------------------------------------------
// Raw rotating SOCKS5/HTTP proxy pool — a different mechanism from the
// ScraperAPI-style PROXY_API_KEY in proxy.js. That approach wraps each
// target URL and sends it to a scraping-API service, which fetches the
// page for you. This approach instead makes YOUR server's own outgoing
// request go through a proxy server directly, using an "agent" that
// Node's HTTP client routes traffic through.
//
// Two ways to supply your proxy list — both accept multiple sources,
// comma-separated, merged into one pool:
//   PROXY_LIST_URL  — one or more URLs, comma-separated, each returning a
//                      current proxy list. Re-fetched automatically on the
//                      interval below.
//   PROXY_LIST_PATH — one or more local file paths instead. Only reflects
//                      what's in the repo at deploy time (Render's
//                      filesystem is rebuilt on every deploy).
//
// Accepts three formats, auto-detected per source:
//   - Plain text, one "ip:port" per line (e.g. public SOCKS5 list repos —
//     assumed to be socks5 with no auth, since that's what these look like)
//   - JSON array of ready-made proxy URL strings:
//       ["socks5://user:pass@1.2.3.4:1080", "http://user:pass@5.6.7.8:8080"]
//   - JSON array of objects:
//       [{ "type": "socks5", "host": "1.2.3.4", "port": 1080, "username": "u", "password": "p" }]
// -----------------------------------------------------------------------

const LIST_URLS = (process.env.PROXY_LIST_URL || "").split(",").map((s) => s.trim()).filter(Boolean);
const LIST_PATHS = (process.env.PROXY_LIST_PATH || "").split(",").map((s) => s.trim()).filter(Boolean);
const REFRESH_MS = Number(process.env.PROXY_LIST_REFRESH_MS) || 5 * 60 * 1000; // 5 min default
const DEFAULT_TYPE = process.env.PROXY_LIST_DEFAULT_TYPE || "socks5"; // used for bare "ip:port" lines

let pool = [];
let idx = 0;
let lastRefresh = 0;
let refreshing = null; // in-flight promise, avoids duplicate concurrent refreshes
const deadThisSession = new Set(); // proxies that failed recently — deprioritized, not deleted

function parseOne(raw) {
  const trimmed = String(raw).trim();
  if (!trimmed) return [];

  // Try JSON first (array of strings or objects).
  try {
    const json = JSON.parse(trimmed);
    if (Array.isArray(json)) {
      return json
        .map((entry) => {
          if (typeof entry === "string") return entry;
          if (entry && entry.host && entry.port) {
            const auth = entry.username ? `${encodeURIComponent(entry.username)}:${encodeURIComponent(entry.password || "")}@` : "";
            return `${entry.type || DEFAULT_TYPE}://${auth}${entry.host}:${entry.port}`;
          }
          return null;
        })
        .filter(Boolean);
    }
  } catch (e) {
    // not JSON — fall through to plain-text line parsing
  }

  // Plain text: one "ip:port" (or "scheme://ip:port") per line.
  return trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith("#")) // tolerate comment lines some lists include
    .map((line) => (line.includes("://") ? line : `${DEFAULT_TYPE}://${line}`));
}

async function doRefresh() {
  const collected = [];
  for (const url of LIST_URLS) {
    try {
      const res = await axios.get(url, { timeout: 10000, responseType: "text" });
      collected.push(...parseOne(res.data));
    } catch (err) {
      console.error(`Proxy list fetch failed (${url}):`, err.message);
    }
  }
  for (const path of LIST_PATHS) {
    try {
      collected.push(...parseOne(fs.readFileSync(path, "utf8")));
    } catch (err) {
      console.error(`Proxy list read failed (${path}):`, err.message);
    }
  }
  if (collected.length) {
    pool = [...new Set(collected)]; // dedupe across sources
    deadThisSession.clear(); // fresh list — give everything another chance
  }
  lastRefresh = Date.now();
}

async function ensureFresh() {
  if (!LIST_URLS.length && !LIST_PATHS.length) return;
  const stale = Date.now() - lastRefresh > REFRESH_MS;
  if (pool.length && !stale) return;
  if (!refreshing) refreshing = doRefresh().finally(() => { refreshing = null; });
  await refreshing;
}

export function poolEnabled() {
  return Boolean(LIST_URLS.length || LIST_PATHS.length);
}

export async function nextProxyUrl() {
  await ensureFresh();
  if (!pool.length) return null;
  const usable = pool.filter((p) => !deadThisSession.has(p));
  const list = usable.length ? usable : pool; // if everything's marked dead, give the whole pool another shot
  const p = list[idx % list.length];
  idx++;
  return p;
}

export function markProxyDead(proxyUrl) {
  deadThisSession.add(proxyUrl);
}

export function buildAgent(proxyUrl) {
  return proxyUrl.startsWith("socks") ? new SocksProxyAgent(proxyUrl) : new HttpsProxyAgent(proxyUrl);
}

export function poolSize() {
  return pool.length;
}
