// ScraperAPI (api.scraperapi.com) — Multi-Key Rotation. Same rotation pattern as
// serper-multi.js / firecrawl-multi.js / scrapedo-multi.js — supports up to 10 keys via
// SCRAPERAPI_API_KEY_1 through SCRAPERAPI_API_KEY_10 (or a single SCRAPERAPI_API_KEY).
// Distinct service from Scrape.do (scrapedo-multi.js) — different endpoint/auth format
// (api_key + url + render + country_code, vs. Scrape.do's token + url + render + geoCode).
//
// This supersedes the old single-key providers/scraperapi.js, which was never actually
// wired up anywhere (dead code) — safe to delete that file once this is in place.
//
// Used two ways:
//   1. As the primary fetch layer for old.reddit.com scraping (reddit-scrape.js) — every
//      request routes through here proactively when keys are configured, matching
//      redditintel's proxy.js behavior (route via the configured proxy on every request,
//      not just ones that got blocked).
//   2. As a fallback step in fetchChain.js's generic fetch chain, for craigslist expand /
//      general web fetch / X / LinkedIn / Facebook expand, when Firecrawl and Scrape.do
//      both fail or are unconfigured.
const KeyRotator = require('./keyRotator');
const quota = require('../quota');

// Reads keys from every env-var family this project has used for ScraperAPI:
//   SCRAPERAPI_API_KEY, SCRAPERAPI_API_KEY_1..10   (original names)
//   PROXY_API_KEY,      PROXY_API_KEY_1..10         (redditintel's proxy.js names)
// PROXY_API_KEY* is only used here when PROXY_BASE is unset or points at ScraperAPI,
// so a Scrape.do key stored there is never sent to the wrong service.
function initScraperApiKeys() {
  const keys = [];
  const add = (k) => { if (k && !keys.includes(k)) keys.push(k); };

  for (const prefix of ['SCRAPERAPI_API_KEY', 'PROXY_API_KEY']) {
    if (prefix === 'PROXY_API_KEY') {
      const base = process.env.PROXY_BASE || 'https://api.scraperapi.com/';
      if (!/scraperapi\.com/i.test(base)) continue;
    }
    add(process.env[prefix]);
    for (let i = 1; i <= 10; i++) add(process.env[`${prefix}_${i}`]);
  }

  if (keys.length === 0) {
    console.warn('⚠️ ScraperAPI: No API keys configured (SCRAPERAPI_API_KEY[_1..10] or PROXY_API_KEY[_1..10])');
    return null;
  }

  console.log(`✓ ScraperAPI: Loaded ${keys.length} API key(s)`);
  return new KeyRotator(keys);
}

const scraperApiRotator = initScraperApiKeys();

// Lets callers (reddit-scrape.js) check "is this even set up" before deciding whether to
// route through here proactively or just fetch direct.
function isConfigured() {
  return Boolean(scraperApiRotator && scraperApiRotator.getAllKeys().length);
}

async function fetchRaw(url, { render = true, countryCode, extraParams } = {}) {
  if (!isConfigured()) {
    throw new Error('ScraperAPI not configured (SCRAPERAPI_API_KEY or SCRAPERAPI_API_KEY_1, SCRAPERAPI_API_KEY_2, etc.)');
  }

  const q1 = quota.check('scraperapi');
  if (!q1.allowed) {
    throw new Error(`ScraperAPI monthly budget exhausted (${q1.used}/${q1.budget}). You have ${scraperApiRotator.getAllKeys().length} key(s) loaded.`);
  }

  let lastError;
  for (let attempt = 0; attempt < scraperApiRotator.getAllKeys().length; attempt++) {
    const key = scraperApiRotator.getNext();
    if (!key) throw new Error('No ScraperAPI keys available');

    try {
      const params = new URLSearchParams({ api_key: key, url, render: render ? 'true' : 'false' });
      if (countryCode) params.set('country_code', countryCode.toLowerCase());
      if (extraParams) for (const [k, v] of Object.entries(extraParams)) params.set(k, String(v));

      const res = await fetch(`https://api.scraperapi.com/?${params.toString()}`, {
        signal: AbortSignal.timeout(render ? 45000 : 30000), // ScraperAPI recommends >=60s for hard sites; was no timeout at all
      });

      // Rate limited / out of credits / bad key on this one — mark it and try the next.
      if (res.status === 429 || res.status === 401) {
        scraperApiRotator.markFailed(key);
        console.log(`[ScraperAPI] Key ${key.substring(0, 8)}... failed (${res.status}), trying next key...`);
        lastError = new Error(`ScraperAPI request failed: ${res.status}`);
        continue;
      }

      if (!res.ok) {
        lastError = new Error(`ScraperAPI request failed: ${res.status}`);
        throw lastError;
      }

      quota.increment('scraperapi', 1);
      const html = await res.text();
      return { html, sourceUrl: url };
    } catch (error) {
      lastError = error;
      console.error(`[ScraperAPI] Error with key ${key.substring(0, 8)}...:`, error.message);
    }
  }

  throw lastError || new Error('All ScraperAPI keys exhausted or failed');
}

function getStats() {
  if (!scraperApiRotator) return { status: 'not configured' };
  return { provider: 'scraperapi', ...scraperApiRotator.getStats() };
}

module.exports = { fetchRaw, isConfigured, getStats };
