import axios from "axios";
import { collectKeys, makeRotator } from "./keys.js";

// Shared by scraper.js (Reddit) and craigslist.js (for expanding a single
// listing). Routes fetches through a ScraperAPI-style "wrap the URL"
// scraping service, since Render's own IP can get blocked by Reddit/
// Craigslist the same way it did before.
//
// (Note: the OTHER proxy mechanism this project tried — a raw rotating
// SOCKS5/HTTP proxy pool fetched from a JSON/text list — was removed; it
// added complexity without being reliably helpful. This ScraperAPI-style
// approach is the one that's still active.)
//
// Supports any number of keys — PROXY_API_KEY, PROXY_API_KEY_1, _2, ... —
// rotated round-robin with automatic failover, so one bad/exhausted key
// doesn't take down the rest. Works with ScraperAPI, scrape.do, or any
// similar "wrap a URL" service — see README for how to point PROXY_BASE
// and PROXY_KEY_PARAM at a different provider.

const proxyApiKeys = collectKeys("PROXY_API_KEY");
const proxyKeyRotator = makeRotator(proxyApiKeys);
const PROXY_BASE = process.env.PROXY_BASE || "https://api.scraperapi.com/";
const PROXY_KEY_PARAM = process.env.PROXY_KEY_PARAM || "api_key"; // scrape.do uses "token" instead — see README
const PROXY_EXTRA_PARAMS = process.env.PROXY_EXTRA_PARAMS || "";
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 25000;

function buildScraperApiUrl(targetUrl, key) {
  let proxyUrl = `${PROXY_BASE}?${PROXY_KEY_PARAM}=${key}&url=${encodeURIComponent(targetUrl)}`;
  if (PROXY_EXTRA_PARAMS) proxyUrl += `&${PROXY_EXTRA_PARAMS}`;
  return proxyUrl;
}

async function fetchOnce(targetUrl, headers) {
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

export async function fetchWithRetry(targetUrl, headers = {}) {
  try {
    return await fetchOnce(targetUrl, headers);
  } catch (err) {
    await new Promise((r) => setTimeout(r, 1000));
    return await fetchOnce(targetUrl, headers);
  }
}
