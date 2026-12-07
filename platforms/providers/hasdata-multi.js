// HasData — multi-key rotation. Two jobs:
//   1) fetchRaw(url, opts)  -> page fetch through the Web Scraping API (POST /scrape/web)
//   2) serpSearch(q, opts)  -> Google results through the SERP API (GET /scrape/google/serp)
// Keys: HASDATA_API_KEY and/or HASDATA_API_KEY_1..10 (sent as the x-api-key header).
// Endpoint is https://api.hasdata.com/... (note the "api." sub-domain).
//
// Credit costs are only an estimate used for the in-app quota counter (the HasData dashboard is the
// truth). Override with HASDATA_FETCH_COST (default 1), HASDATA_RESIDENTIAL_COST (default 5, a guess —
// set it to what your dashboard shows) and HASDATA_SERP_COST (default 10, per HasData docs).
const KeyRotator = require('./keyRotator');
const quota = require('../quota');

const BASE = 'https://api.hasdata.com';
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
const COST = {
  fetch: num(process.env.HASDATA_FETCH_COST, 1),
  residential: num(process.env.HASDATA_RESIDENTIAL_COST, 5),
  serp: num(process.env.HASDATA_SERP_COST, 10),
};
// proxyCountry values HasData accepts for the web scraper
const PROXY_COUNTRIES = new Set(['US', 'UK', 'DE', 'IE', 'FR', 'IT', 'SE', 'BR', 'CA', 'JP', 'SG', 'IN', 'ID']);

function initKeys() {
  const keys = [];
  if (process.env.HASDATA_API_KEY) keys.push(process.env.HASDATA_API_KEY.trim());
  for (let i = 1; i <= 10; i++) {
    const k = process.env[`HASDATA_API_KEY_${i}`];
    if (k) keys.push(k.trim());
  }
  const uniq = [...new Set(keys.filter(Boolean))];
  if (!uniq.length) {
    console.warn('⚠️ HasData: No API keys configured (HASDATA_API_KEY or HASDATA_API_KEY_1, ...)');
    return null;
  }
  console.log(`✓ HasData: Loaded ${uniq.length} API key(s)`);
  return new KeyRotator(uniq);
}
const rotator = initKeys();

const isConfigured = () => !!rotator && rotator.getAllKeys().length > 0;
const isTimeout = (e) => e && (e.name === 'TimeoutError' || e.name === 'AbortError');

function decodeEntities(s) {
  return String(s)
    .replace(/&quot;/g, '"').replace(/&#0*39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// HasData answers with the raw page when ONE non-JSON output format is asked for, or with a JSON
// wrapper ({requestMetadata, html|text|content|json ...}) otherwise. Handle both, and also pages
// that wrap a JSON document in <pre>. A real Reddit listing has no "requestMetadata" key, so it is
// returned untouched.
function unwrapBody(text) {
  const t = String(text || '');
  const trimmed = t.trim();
  if (trimmed.startsWith('{')) {
    let j = null;
    try { j = JSON.parse(trimmed); } catch (_) { /* not JSON, fall through */ }
    if (j && j.requestMetadata) {
      const inner = j.html ?? j.text ?? j.content ?? j.json ?? j.markdown;
      if (inner == null) throw new Error('HasData response had no content field');
      return typeof inner === 'string' ? inner : JSON.stringify(inner);
    }
  }
  const m = /^<(?:html|body)[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/i.exec(trimmed);
  if (m) return decodeEntities(m[1]);
  return t;
}

// Same call shape as scrapedo-multi / scraperapi-multi so it drops into existing provider lists.
//   extraParams is merged into the request body, e.g. { proxyType: 'residential' }.
async function fetchRaw(url, { render = false, countryCode, extraParams, timeoutMs } = {}) {
  if (!isConfigured()) throw new Error('HasData not configured (HASDATA_API_KEY or HASDATA_API_KEY_1, ...)');
  const q1 = quota.check('hasdata');
  if (!q1.allowed) throw new Error(`HasData monthly budget exhausted (${q1.used}/${q1.budget}). Raise HASDATA_MONTHLY_BUDGET if your plan has room.`);

  const body = { url, jsRendering: !!render, proxyType: 'datacenter', outputFormat: ['html'], ...(extraParams || {}) };
  const cc = countryCode && String(countryCode).toUpperCase();
  if (cc && PROXY_COUNTRIES.has(cc)) body.proxyCountry = cc;
  const residential = body.proxyType === 'residential';

  let lastError;
  const maxAttempts = Math.min(2, rotator.getAllKeys().length);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const key = rotator.getNext();
    if (!key) throw new Error('No HasData API keys available');
    try {
      const res = await fetch(`${BASE}/scrape/web`, {
        method: 'POST',
        headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs || (render || residential ? 60000 : 30000)),
      });
      if (res.status === 401 || res.status === 402 || res.status === 429) {
        rotator.markFailed(key);
        lastError = new Error(`HasData request failed: ${res.status}`);
        console.log(`[HasData] Key ${key.substring(0, 8)}... failed (${res.status}), trying next key...`);
        continue;
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        lastError = new Error(`HasData request failed: ${res.status}${detail ? ' — ' + detail.slice(0, 160) : ''}`);
        console.error(`[HasData] ${res.status} for ${url.slice(0, 80)}…`);
        continue;
      }
      const raw = await res.text();
      quota.increment('hasdata', residential ? COST.residential : COST.fetch);
      return { html: unwrapBody(raw), sourceUrl: url };
    } catch (e) {
      lastError = e;
      console.error(`[HasData] Error with key ${key.substring(0, 8)}...:`, e.message);
      if (isTimeout(e)) break; // slow target, not a bad key
    }
  }
  throw lastError || new Error('All HasData keys exhausted or failed');
}

// Google SERP. Returns the same shape as serper-multi's rawSearch: [{title, snippet, url, date}]
async function serpSearch(q, { gl = 'us', num: n = 10, tbs } = {}) {
  if (!isConfigured()) throw new Error('HasData not configured');
  const q1 = quota.check('hasdata');
  if (q1.remaining < COST.serp) throw new Error(`HasData budget too low for a search (${q1.used}/${q1.budget}).`);

  const attemptWith = async (withTbs) => {
    const params = new URLSearchParams({ q, gl, hl: 'en', deviceType: 'desktop', num: String(n) });
    if (withTbs && tbs) params.set('tbs', tbs);
    let lastError;
    for (let attempt = 0; attempt < rotator.getAllKeys().length; attempt++) {
      const key = rotator.getNext();
      if (!key) break;
      try {
        const res = await fetch(`${BASE}/scrape/google/serp?${params}`, {
          headers: { 'x-api-key': key },
          signal: AbortSignal.timeout(30000),
        });
        if (res.status === 401 || res.status === 402 || res.status === 429) {
          rotator.markFailed(key);
          lastError = new Error(`HasData SERP failed: ${res.status}`);
          continue;
        }
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          const err = new Error(`HasData SERP failed: ${res.status}${detail ? ' — ' + detail.slice(0, 160) : ''}`);
          err.status = res.status;
          throw err;
        }
        quota.increment('hasdata', COST.serp);
        const j = await res.json();
        return (j.organicResults || []).map((r) => ({
          title: r.title,
          snippet: r.snippet || '',
          url: r.link,
          date: r.date || null,
        }));
      } catch (e) {
        lastError = e;
        if (e.status === 400) throw e; // bad parameter: let the caller retry without it
      }
    }
    throw lastError || new Error('All HasData keys exhausted or failed');
  };

  try {
    return await attemptWith(true);
  } catch (e) {
    // If the API rejected the time-range parameter, search again without it (callers still filter by date).
    if (tbs && e.status === 400) return attemptWith(false);
    throw e;
  }
}

function getStats() {
  if (!rotator) return { status: 'not configured' };
  return { provider: 'hasdata', ...rotator.getStats() };
}

module.exports = { fetchRaw, serpSearch, isConfigured, getStats, unwrapBody };
