import axios from "axios";

// Shared by scraper.js (Reddit) and craigslist.js — both were hitting
// Render's IP directly, which is why Craigslist started 403-ing the same
// way Reddit did. Routing both through the same proxy fixes both at once,
// if PROXY_API_KEY is configured.
const PROXY_API_KEY = process.env.PROXY_API_KEY;
const PROXY_BASE = process.env.PROXY_BASE || "https://api.scraperapi.com/";
const PROXY_EXTRA_PARAMS = process.env.PROXY_EXTRA_PARAMS || "";
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 25000;

export function buildFetchUrl(targetUrl) {
  if (!PROXY_API_KEY) return targetUrl;
  let proxyUrl = `${PROXY_BASE}?api_key=${PROXY_API_KEY}&url=${encodeURIComponent(targetUrl)}`;
  if (PROXY_EXTRA_PARAMS) proxyUrl += `&${PROXY_EXTRA_PARAMS}`;
  return proxyUrl;
}

export async function fetchWithRetry(targetUrl, headers = {}) {
  const fetchUrl = buildFetchUrl(targetUrl);
  try {
    return await axios.get(fetchUrl, { headers, timeout: REQUEST_TIMEOUT_MS });
  } catch (err) {
    await new Promise((r) => setTimeout(r, 1000));
    return await axios.get(fetchUrl, { headers, timeout: REQUEST_TIMEOUT_MS });
  }
}
