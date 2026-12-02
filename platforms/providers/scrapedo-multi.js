// Scrape.do — generic fetcher fallback with Multi-Key Rotation (handles proxies + optional JS
// rendering + geo-targeting). Same rotation pattern as serper-multi.js / firecrawl-multi.js —
// supports up to 10 keys via SCRAPE_DO_API_KEY_1 through SCRAPE_DO_API_KEY_10 (or a single
// SCRAPE_DO_API_KEY). Distinct service from ScraperAPI.com — different endpoint/auth format.
//
// Quota bucket changed from 'scraperapi' to 'scrapedo' (see config.js PROVIDER_BUDGETS).
// This used to reuse the 'scraperapi' bucket back when providers/scraperapi.js was dead code
// that nothing called — now that scraperapi-multi.js is a real, actively-used provider (see
// reddit-scrape.js and fetchChain.js), sharing a bucket would mean Scrape.do and ScraperAPI
// usage silently ate into the same monthly budget number. Each now tracks separately.
const KeyRotator = require('./keyRotator');
const quota = require('../quota');

function initScrapeDoKeys() {
  const keys = [];

  // Single-key form, plus legacy fallback to the old (mis-named) SCRAPERAPI_API_KEY slot in
  // case that's where a Scrape.do token is still sitting from earlier setup.
  const singleKey = process.env.SCRAPE_DO_API_KEY || process.env.SCRAPERAPI_API_KEY;
  if (singleKey) keys.push(singleKey);

  for (let i = 1; i <= 10; i++) {
    const key = process.env[`SCRAPE_DO_API_KEY_${i}`];
    if (key) keys.push(key);
  }

  if (keys.length === 0) {
    console.warn('⚠️ Scrape.do: No API keys configured (SCRAPE_DO_API_KEY or SCRAPE_DO_API_KEY_1, SCRAPE_DO_API_KEY_2, etc.)');
    return null;
  }

  console.log(`✓ Scrape.do: Loaded ${keys.length} API key(s)`);
  return new KeyRotator(keys);
}

const scrapeDoRotator = initScrapeDoKeys();

async function fetchRaw(url, { render = true, countryCode, extraParams } = {}) {
  if (!scrapeDoRotator || scrapeDoRotator.getAllKeys().length === 0) {
    throw new Error('Scrape.do not configured (SCRAPE_DO_API_KEY or SCRAPE_DO_API_KEY_1, SCRAPE_DO_API_KEY_2, etc.)');
  }

  const q1 = quota.check('scrapedo');
  if (!q1.allowed) {
    throw new Error(`Scrape.do monthly budget exhausted (${q1.used}/${q1.budget}). You have ${scrapeDoRotator.getAllKeys().length} key(s) loaded.`);
  }

  // Try the requested render mode first; if it 502s/404s, retry once with the opposite
  // (many sites block or time out with JS rendering, others need it).
  const renderModes = render ? [true, false] : [false, true];
  let lastError;

  for (const useRender of renderModes) {
    for (let attempt = 0; attempt < scrapeDoRotator.getAllKeys().length; attempt++) {
      const token = scrapeDoRotator.getNext();
      if (!token) throw new Error('No Scrape.do API keys available');

      try {
        const params = new URLSearchParams({ token, url, render: useRender ? 'true' : 'false' });
        if (countryCode) params.set('geoCode', countryCode.toLowerCase());
        if (extraParams) for (const [k, v] of Object.entries(extraParams)) params.set(k, String(v));

        const res = await fetch(`https://api.scrape.do/?${params.toString()}`, {
          signal: AbortSignal.timeout(45000),
        });

        // Rate limited or out of credits on this key — mark it and try the next one
        if (res.status === 429 || res.status === 401) {
          scrapeDoRotator.markFailed(token);
          console.log(`[Scrape.do] Key ${token.substring(0, 8)}... failed (${res.status}), trying next key...`);
          lastError = new Error(`Scrape.do request failed: ${res.status}`);
          continue;
        }

        // 502/504 often means the upstream timed out under render=true — try other mode
        if (res.status === 502 || res.status === 504 || res.status === 404) {
          lastError = new Error(`Scrape.do request failed: ${res.status}`);
          console.error(`[Scrape.do] ${res.status} for ${url.slice(0, 80)}… (render=${useRender})`);
          break; // break inner key loop, try next render mode
        }

        if (!res.ok) {
          lastError = new Error(`Scrape.do request failed: ${res.status}`);
          throw lastError;
        }

        quota.increment('scrapedo', 1);
        const html = await res.text();
        return { html, sourceUrl: url };
      } catch (error) {
        lastError = error;
        console.error(`[Scrape.do] Error with key ${token.substring(0, 8)}...:`, error.message);
      }
    }
  }

  throw lastError || new Error('All Scrape.do keys exhausted or failed');
}

function getStats() {
  if (!scrapeDoRotator) return { status: 'not configured' };
  return {
    provider: 'scrapedo',
    ...scrapeDoRotator.getStats()
  };
}

module.exports = { fetchRaw, getStats };
