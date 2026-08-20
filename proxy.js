import axios from "axios";
import { collectKeys, makeRotator } from "./keys.js";
import { poolEnabled, nextProxyUrl, markProxyDead, buildAgent } from "./proxyPool.js";

// Shared by scraper.js (Reddit) and craigslist.js — both were hitting
// Render's IP directly, which is why Craigslist started 403-ing the same
// way Reddit did. This module supports two different ways to route
// around that, tried in this order:
//
// 1. Raw rotating SOCKS5/HTTP proxy pool (proxyPool.js) — if you've set
//    PROXY_LIST_URL or PROXY_LIST_PATH, this takes priority. Your
//    server's own request goes out through one of your proxies directly.
//    Free public proxy lists especially have a high dead/slow rate, so
//    this tries several before giving up rather than just one retry.
//
// 2. ScraperAPI-style URL-wrapping (this file) — if PROXY_API_KEY (or
//    PROXY_API_KEY_1, _2, ... up to however many you set) is configured.
//    Every key you add is accepted; they're rotated round-robin, and one
//    bad/exhausted key doesn't take down the rest. Your request is sent
//    to the scraping-API service, which fetches the target page for you.
//
// If neither is configured, requests go out directly with no proxy at all.

const proxyApiKeys = collectKeys("PROXY_API_KEY");
const proxyKeyRotator = makeRotator(proxyApiKeys);
const PROXY_BASE = process.env.PROXY_BASE || "https://api.scraperapi.com/";
const PROXY_EXTRA_PARAMS = process.env.PROXY_EXTRA_PARAMS || "";
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 25000;

// Free/public proxies are frequently dead or very slow — a short per-attempt
// timeout means we move on to the next one quickly instead of waiting the
// full request timeout on each dud. Adjust via env if your list is higher-quality.
const POOL_ATTEMPT_TIMEOUT_MS = Number(process.env.PROXY_POOL_ATTEMPT_TIMEOUT_MS) || 8000;
const POOL_MAX_ATTEMPTS = Number(process.env.PROXY_POOL_MAX_ATTEMPTS) || 5;

function buildScraperApiUrl(targetUrl, key) {
  let proxyUrl = `${PROXY_BASE}?api_key=${key}&url=${encodeURIComponent(targetUrl)}`;
  if (PROXY_EXTRA_PARAMS) proxyUrl += `&${PROXY_EXTRA_PARAMS}`;
  return proxyUrl;
}

async function fetchViaScraperApi(targetUrl, headers) {
  const totalKeys = proxyKeyRotator.all().length;
  if (!totalKeys) {
    // No key configured at all — fetch directly, no proxy.
    return axios.get(targetUrl, { headers, timeout: REQUEST_TIMEOUT_MS });
  }
  let lastErr;
  for (let attempt = 0; attempt < totalKeys; attempt++) {
    const key = proxyKeyRotator.getNext();
    if (!key) break;
    try {
      return await axios.get(buildScraperApiUrl(targetUrl, key), { headers, timeout: REQUEST_TIMEOUT_MS });
    } catch (err) {
      lastErr = err;
      proxyKeyRotator.markFailed(key);
    }
  }
  throw lastErr;
}

async function fetchViaProxyPool(targetUrl, headers) {
  let lastErr;
  for (let attempt = 0; attempt < POOL_MAX_ATTEMPTS; attempt++) {
    const proxyUrl = await nextProxyUrl();
    if (!proxyUrl) break; // pool empty
    const agent = buildAgent(proxyUrl);
    try {
      return await axios.get(targetUrl, {
        headers, timeout: POOL_ATTEMPT_TIMEOUT_MS, httpAgent: agent, httpsAgent: agent,
      });
    } catch (err) {
      lastErr = err;
      markProxyDead(proxyUrl);
    }
  }
  // Whole pool attempt failed (or was empty) — fall back to ScraperAPI keys
  // if configured, otherwise surface the last pool error.
  if (proxyKeyRotator.all().length) return fetchViaScraperApi(targetUrl, headers);
  throw lastErr || new Error("Proxy pool is empty — check PROXY_LIST_URL/PROXY_LIST_PATH");
}

export async function fetchWithRetry(targetUrl, headers = {}) {
  const fetchOnce = () => (poolEnabled() ? fetchViaProxyPool(targetUrl, headers) : fetchViaScraperApi(targetUrl, headers));
  try {
    return await fetchOnce();
  } catch (err) {
    await new Promise((r) => setTimeout(r, 1000));
    return await fetchOnce();
  }
}
