// Scrape.do — multi-key rotation. Short timeouts to avoid search hangs.
const KeyRotator = require('./keyRotator');
const quota = require('../quota');

function initScrapeDoKeys() {
  const keys = [];
  const singleKey = process.env.SCRAPE_DO_API_KEY; // do NOT fall back to SCRAPERAPI_API_KEY: different service, different key
  if (singleKey) keys.push(singleKey);
  for (let i = 1; i <= 10; i++) {
    const key = process.env[`SCRAPE_DO_API_KEY_${i}`];
    if (key) keys.push(key);
  }
  if (keys.length === 0) {
    console.warn('⚠️ Scrape.do: No API keys configured (SCRAPE_DO_API_KEY or SCRAPE_DO_API_KEY_1, ...)');
    return null;
  }
  console.log(`✓ Scrape.do: Loaded ${keys.length} API key(s)`);
  return new KeyRotator(keys);
}

const scrapeDoRotator = initScrapeDoKeys();

async function fetchRaw(url, { render = true, countryCode, extraParams, timeoutMs } = {}) {
  if (!scrapeDoRotator || scrapeDoRotator.getAllKeys().length === 0) {
    throw new Error('Scrape.do not configured (SCRAPE_DO_API_KEY or SCRAPE_DO_API_KEY_1, ...)');
  }

  const q1 = quota.check('scrapedo');
  if (!q1.allowed) {
    throw new Error(`Scrape.do monthly budget exhausted (${q1.used}/${q1.budget}). You have ${scrapeDoRotator.getAllKeys().length} key(s) loaded.`);
  }

  let lastError;
  const maxAttempts = Math.min(2, scrapeDoRotator.getAllKeys().length);
  const isTimeout = (e) => e && (e.name === 'TimeoutError' || e.name === 'AbortError');
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const token = scrapeDoRotator.getNext();
    if (!token) throw new Error('No Scrape.do API keys available');

    try {
      const params = new URLSearchParams({ token, url, render: render ? 'true' : 'false' });
      if (countryCode) params.set('geoCode', countryCode.toLowerCase());
      if (extraParams) for (const [k, v] of Object.entries(extraParams)) params.set(k, String(v));

      const res = await fetch(`https://api.scrape.do/?${params.toString()}`, {
        signal: AbortSignal.timeout(timeoutMs || (render || (extraParams && extraParams.super) ? 30000 : 15000)),
      });

      if (res.status === 429 || res.status === 401) {
        scrapeDoRotator.markFailed(token);
        console.log(`[Scrape.do] Key ${token.substring(0, 8)}... failed (${res.status}), trying next key...`);
        lastError = new Error(`Scrape.do request failed: ${res.status}`);
        continue;
      }

      if (!res.ok) {
        lastError = new Error(`Scrape.do request failed: ${res.status}`);
        console.error(`[Scrape.do] ${res.status} for ${url.slice(0, 80)}… (render=${render})`);
        continue;
      }

      quota.increment('scrapedo', 1);
      const html = await res.text();
      return { html, sourceUrl: url };
    } catch (error) {
      lastError = error;
      console.error(`[Scrape.do] Error with key ${token.substring(0, 8)}...:`, error.message);
      // A timeout is about the target site being slow, not the key: retrying with the other
      // key just burns another full timeout window. Give up on this URL.
      if (isTimeout(error)) break;
    }
  }

  throw lastError || new Error('All Scrape.do keys exhausted or failed');
}

function getStats() {
  if (!scrapeDoRotator) return { status: 'not configured' };
  return { provider: 'scrapedo', ...scrapeDoRotator.getStats() };
}

module.exports = { fetchRaw, getStats };
