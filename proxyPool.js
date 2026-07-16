import axios from "axios";
import fs from "fs";
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";

// -----------------------------------------------------------------------
// Raw rotating SOCKS5/HTTP proxy pool — a different mechanism from the
// ScraperAPI-style PROXY_API_KEY in proxy.js. That approach wraps each
// target URL and sends it to a scraping-API service, which fetches the
// page for you. This approach instead makes YOUR server's own outgoing
// request go through a proxy server you control/rent, using an "agent"
// that Node's HTTP client routes traffic through directly. Useful if you
// have your own SOCKS5/HTTP proxy provider (residential, rotating, etc.)
// rather than an all-in-one scraping API.
//
// Two ways to supply your proxy list:
//   PROXY_LIST_URL  — a URL your provider gives you that returns current
//                      proxies as JSON. Re-fetched automatically on the
//                      interval below, so an always-rotating provider
//                      stays current without redeploying.
//   PROXY_LIST_PATH — a local JSON file path instead. Only practical if
//                      it's committed into the repo (Render's filesystem
//                      is ephemeral and rebuilt on every deploy) — good
//                      for a static list, not a live-updating one, unless
//                      you point PROXY_LIST_URL at your provider instead.
//
// Expected JSON shape — either is fine:
//   ["socks5://user:pass@1.2.3.4:1080", "http://user:pass@5.6.7.8:8080"]
//   [{ "type": "socks5", "host": "1.2.3.4", "port": 1080, "username": "u", "password": "p" }, ...]
// If your provider's JSON looks different, adjust parseList() below to
// match their actual field names.
// -----------------------------------------------------------------------

const LIST_URL = process.env.PROXY_LIST_URL || "";
const LIST_PATH = process.env.PROXY_LIST_PATH || "";
const REFRESH_MS = Number(process.env.PROXY_LIST_REFRESH_MS) || 5 * 60 * 1000; // 5 min default

let pool = [];
let idx = 0;
let lastRefresh = 0;
let refreshing = null; // in-flight promise, avoids duplicate concurrent refreshes

function parseList(json) {
  if (!Array.isArray(json)) return [];
  return json
    .map((entry) => {
      if (typeof entry === "string") return entry;
      if (entry && entry.host && entry.port) {
        const auth = entry.username ? `${encodeURIComponent(entry.username)}:${encodeURIComponent(entry.password || "")}@` : "";
        const type = entry.type || "http";
        return `${type}://${auth}${entry.host}:${entry.port}`;
      }
      return null;
    })
    .filter(Boolean);
}

async function doRefresh() {
  try {
    let json;
    if (LIST_URL) {
      const res = await axios.get(LIST_URL, { timeout: 10000 });
      json = res.data;
    } else if (LIST_PATH) {
      json = JSON.parse(fs.readFileSync(LIST_PATH, "utf8"));
    } else {
      return;
    }
    const parsed = parseList(json);
    if (parsed.length) pool = parsed; // keep old pool if the fetch came back empty/malformed
    lastRefresh = Date.now();
  } catch (err) {
    console.error("Proxy list refresh failed:", err.message);
    // keep using whatever pool we already have rather than going empty
  }
}

async function ensureFresh() {
  if (!LIST_URL && !LIST_PATH) return;
  const stale = Date.now() - lastRefresh > REFRESH_MS;
  if (pool.length && !stale) return;
  if (!refreshing) refreshing = doRefresh().finally(() => { refreshing = null; });
  await refreshing;
}

export function poolEnabled() {
  return Boolean(LIST_URL || LIST_PATH);
}

export async function nextProxyUrl() {
  await ensureFresh();
  if (!pool.length) return null;
  const p = pool[idx % pool.length];
  idx++;
  return p;
}

export function buildAgent(proxyUrl) {
  return proxyUrl.startsWith("socks") ? new SocksProxyAgent(proxyUrl) : new HttpsProxyAgent(proxyUrl);
}

export function poolSize() {
  return pool.length;
}
