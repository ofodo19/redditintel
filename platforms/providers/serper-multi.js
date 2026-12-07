// Serper.dev — Google Search Results API with Multi-Key Rotation
// Supports multiple API keys for load balancing and quota distribution
// Automatically rotates through available keys

const KeyRotator = require('./keyRotator');
const quota = require('../quota');
const hasdata = require('./hasdata-multi');

// Initialize key rotator with Serper keys from environment
function initSerperKeys() {
  const keys = [];
  
  // Support both single key (SERPER_API_KEY) and multiple keys (SERPER_API_KEY_1, SERPER_API_KEY_2, etc.)
  const singleKey = process.env.SERPER_API_KEY;
  if (singleKey) keys.push(singleKey);
  
  for (let i = 1; i <= 10; i++) {
    const key = process.env[`SERPER_API_KEY_${i}`];
    if (key) keys.push(key);
  }
  
  if (keys.length === 0) {
    console.warn('⚠️ Serper: No API keys configured (SERPER_API_KEY or SERPER_API_KEY_1, SERPER_API_KEY_2, etc.)');
    return null;
  }
  
  console.log(`✓ Serper: Loaded ${keys.length} API key(s)`);
  return new KeyRotator(keys);
}

const serperRotator = initSerperKeys();

async function serperSearch(q, { gl = 'us', num = 10, tbs } = {}) {
  if (!serperRotator || serperRotator.getAllKeys().length === 0) {
    throw new Error('Serper not configured (SERPER_API_KEY or SERPER_API_KEY_1, SERPER_API_KEY_2, etc.)');
  }

  const q1 = quota.check('serper');
  if (!q1.allowed) {
    throw new Error(`Serper monthly budget exhausted (${q1.used}/${q1.budget}). Raise SERPER_MONTHLY_BUDGET in .env if you have room left on your actual plan.`);
  }

  const body = { q, gl, num };
  if (tbs) body.tbs = tbs; // e.g. 'qdr:d' = past day, 'qdr:w' = past week, 'qdr:m' = past month

  // Try every available key before giving up — a single bad/exhausted/wrong-plan key should
  // never fail the whole search when other good keys are sitting right there in rotation.
  let lastError;
  for (let attempt = 0; attempt < serperRotator.getAllKeys().length; attempt++) {
    const apiKey = serperRotator.getNext();
    if (!apiKey) break;

    try {
      const res = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        lastError = new Error(`Serper request failed: ${res.status}${detail ? ' — ' + detail.slice(0, 200) : ''}`);
        // Any failure status (400/401/403/429/5xx) on this key — mark it and try the next one.
        serperRotator.markFailed(apiKey);
        console.log(`[Serper] Key ${apiKey.substring(0, 8)}... failed (${res.status}), trying next key...`);
        continue;
      }

      quota.increment('serper', 1);
      const json = await res.json();
      return (json.organic || []).map(r => ({
        title: r.title,
        snippet: r.snippet || '',
        url: r.link,
        date: r.date || null,
      }));
    } catch (error) {
      lastError = error;
      console.error(`[Serper] Error with key ${apiKey.substring(0, 8)}...:`, error.message);
    }
  }

  throw lastError || new Error('All Serper keys exhausted or failed');
}

// Serper first. Only when Serper is unconfigured, out of budget or failing on every key does the
// search go to HasData's Google SERP API (about 10 credits each). An EMPTY answer is not a failure
// and never triggers the fallback. Turn off with HASDATA_SERP_FALLBACK=false.
async function rawSearch(q, opts = {}) {
  try {
    return await serperSearch(q, opts);
  } catch (err) {
    if (process.env.HASDATA_SERP_FALLBACK === 'false' || !hasdata.isConfigured()) throw err;
    try {
      const out = await hasdata.serpSearch(q, opts);
      console.log(`[Search] Serper failed (${err.message}); HasData answered with ${out.length} result(s)`);
      return out;
    } catch (err2) {
      throw new Error(`${err.message}; HasData fallback: ${err2.message}`);
    }
  }
}

function timeRangeToTbs(rangeId) {
  return { all: undefined, '1h': 'qdr:h', '1d': 'qdr:d', '1w': 'qdr:w', '1m': 'qdr:m' }[rangeId];
}

// Google-style "-ignore" terms. routes.js already applies the Ignore list locally (passesIgnore),
// so dropping them from a query that returned nothing loses no filtering.
function stripNegatives(q) {
  return String(q || '').replace(/(^|\s)-"[^"]+"/g, ' ').replace(/(^|\s)-\S+/g, ' ').replace(/\s+/g, ' ').trim();
}

const WIDER_RANGE = { '1h': '1d', '1d': '1w', '1w': '1m' };

// Tries each query variant in order and returns the first non-empty result set. If every variant
// is empty for the requested time range, retries the simplest variant once with the next wider
// range. The returned array carries a `.note` describing what it had to do (shown in Search details).
async function searchLadder(variants, { gl, timeRange }) {
  const uniq = [...new Set(variants.filter(Boolean))];
  for (let i = 0; i < uniq.length; i++) {
    const out = await rawSearch(uniq[i], { gl, tbs: timeRangeToTbs(timeRange) });
    if (out.length) {
      if (i > 0) out.note = `empty on first try; retried with a simpler query (variant ${i + 1}/${uniq.length})`;
      return out;
    }
  }
  const wider = WIDER_RANGE[timeRange];
  if (wider) {
    const out = await rawSearch(uniq[uniq.length - 1], { gl, tbs: timeRangeToTbs(wider) });
    if (out.length) {
      out.note = `nothing in the ${timeRange} window; widened to ${wider} (results may be older than selected)`;
      return out;
    }
  }
  const empty = [];
  empty.note = `Google returned nothing even after ${uniq.length} query variant(s)${wider ? ' and a wider time range' : ''}`;
  return empty;
}

// General web search, optionally biased to a country
async function generalWeb(searchString, country, timeRange) {
  const gl = (country && country.gl) || 'us';
  return searchLadder([searchString, stripNegatives(searchString)], { gl, timeRange });
}

// University / research-focused: bias toward .edu and common research-recruitment sites
async function universityResearch(searchString, country, timeRange) {
  const gl = (country && country.gl) || 'us';
  const base = stripNegatives(searchString);
  return searchLadder([
    `${searchString} (site:edu OR site:sona-systems.com OR site:researchmatch.org OR "focus group" OR "research study")`,
    `${base} (site:edu OR "research study" OR "focus group")`,
    `${base} site:edu`,
    `${base} "research study" participants`,
  ], { gl, timeRange });
}

// Discovery snippets for a platform we don't have a direct API for (X, LinkedIn, Facebook,
// Craigslist, Threads) — stays 100% on Google's side of the fence, never touches the target platform.
// `domain` may hold several hosts separated by "|" (e.g. "threads.com|threads.net").
async function platformDiscovery(searchString, domain, country, timeRange) {
  const gl = (country && country.gl) || 'us';
  const domains = String(domain).split('|').map(d => d.trim()).filter(Boolean);
  const site = domains.length > 1 ? `(${domains.map(d => `site:${d}`).join(' OR ')})` : `site:${domains[0]}`;
  const base = stripNegatives(searchString);
  return searchLadder([`${searchString} ${site}`, `${base} ${site}`], { gl, timeRange });
}

// Get key rotation stats
function getStats() {
  if (!serperRotator) return { status: 'not configured' };
  return {
    provider: 'serper',
    ...serperRotator.getStats()
  };
}

module.exports = { 
  rawSearch, 
  generalWeb, 
  universityResearch, 
  platformDiscovery,
  stripNegatives,
  timeRangeToTbs,
  getStats 
};
