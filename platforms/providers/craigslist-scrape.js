// Craigslist provider — two parts:
//
// 1. searchCraigslist() uses Craigslist's own published RSS feeds (&format=rss) for search
//    results. This is a real, documented, sanctioned feature — not HTML scraping — which is
//    exactly why it can't "leak" sidebar/nav content the way scraping a results page could:
//    an RSS <item> only ever contains that listing's own title/link/description/date, by
//    construction. Ported from a similar approach in the "redditintel" project.
//
// 2. fetchPosting() fetches a single posting's page and scopes extraction to the posting's own
//    known-stable containers (#titletextonly, section#postingbody, .attrgroup, the ISO
//    <time datetime> attribute) instead of stripping the whole page, which would otherwise pull
//    in "also see" related-postings, category nav, and footer boilerplate along with the actual
//    ad text — the same class of bug that was fixed for Reddit's expand.
const cheerio = require('cheerio');
const scrapedo = require('./scrapedo-multi');
const extract = require('../extract');

const USER_AGENT = 'signal-research-console/1.0 (contact: you@example.com)';
const MIN_REQUEST_GAP_MS = 1500;
const CACHE_TTL_MS = 60 * 1000;

let lastRequestAt = 0;
let queue = Promise.resolve();
const cache = new Map();

// Craigslist blocks most datacenter IPs (403/429). Once we see that, every other direct request
// in the same search will fail too, so remember it for a while instead of re-trying all of them.
const BLOCK_TTL_MS = 10 * 60 * 1000;
let directBlockedUntil = 0;
const isDirectBlocked = () => Date.now() < directBlockedUntil;

// Opt-in: how many Scrape.do credits ONE search may spend on RSS pages when direct is blocked.
// Default 0 (never spend credits on bulk search) -> the search falls back to Serper instead.
const PROXY_RSS_MAX = parseInt(process.env.CRAIGSLIST_PROXY_RSS_MAX || '0', 10);

function blockedError(msg) {
  const e = new Error(msg);
  e.blocked = true;
  return e;
}

async function viaProxy(url) {
  try {
    const proxied = await scrapedo.fetchRaw(url, { render: false });
    return proxied.html;
  } catch (proxyErr) {
    throw new Error(`Craigslist blocked this request and the Scrape.do fallback also failed: ${proxyErr.message}`);
  }
}

async function fetchCraigslistUrl(url, { allowProxy = false } = {}) {
  // Known-blocked: don't waste 8s on a direct try that will 403 again.
  if (isDirectBlocked()) {
    if (!allowProxy) throw blockedError('Craigslist blocked this request (direct blocked recently; proxy not allowed for this call)');
    return viaProxy(url);
  }

  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return await res.text();
    if (res.status !== 403 && res.status !== 429) {
      throw new Error(`Craigslist request failed: ${res.status}`);
    }
    directBlockedUntil = Date.now() + BLOCK_TTL_MS; // 403/429 — datacenter IP is blocked
  } catch (directErr) {
    if (!allowProxy) throw directErr.blocked ? directErr : new Error(`Craigslist direct request failed: ${directErr.message || 'failed'}`);
  }

  if (!allowProxy) throw blockedError('Craigslist blocked this request (HTTP 403/429 from this server IP)');
  return viaProxy(url);
}

function throttledFetch(url, opts = {}) {
  queue = queue.then(async () => {
    const wait = Math.max(0, lastRequestAt + MIN_REQUEST_GAP_MS - Date.now());
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastRequestAt = Date.now();
    return fetchCraigslistUrl(url, opts);
  });
  return queue;
}

async function cachedFetch(url, opts = {}) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.html;
  const html = await throttledFetch(url, opts);
  cache.set(url, { html, at: Date.now() });
  return html;
}

function stripHtml(str) {
  return (str || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

const DEFAULT_CATEGORIES = ['etc', 'ggg', 'vnn'];

async function searchOneCityCategory(city, category, query, limit, fetchOpts = {}) {
  const url = `https://${city}.craigslist.org/search/${encodeURIComponent(category)}?query=${encodeURIComponent(query)}&format=rss`;
  const html = await cachedFetch(url, fetchOpts);
  const $ = cheerio.load(html, { xmlMode: true });

  const items = [];
  $('item').each((_, el) => {
    if (items.length >= limit) return;
    const $el = $(el);
    const pubDateStr = (
      $el.find('pubDate').first().text() ||
      $el.find('dc\\:date').first().text() ||
      $el.find('date').first().text()
    ).trim();
    const parsedDate = pubDateStr ? new Date(pubDateStr) : null;
    const title = $el.find('title').first().text().trim();
    const link = $el.find('link').first().text().trim();
    if (!title || !link) return;
    items.push({
      title,
      link,
      description: stripHtml($el.find('description').first().text()),
      createdUtc: parsedDate && !isNaN(parsedDate.getTime()) ? parsedDate.getTime() / 1000 : null,
      city,
      category,
    });
  });
  return items;
}

async function searchCraigslist(cities, query, { categories = DEFAULT_CATEGORIES, limit = 25 } = {}) {
  const all = [];
  const seen = new Set();
  let ok = 0;
  let failed = 0;
  let lastErr = null;
  let proxyLeft = PROXY_RSS_MAX;

  outer:
  for (const city of cities) {
    for (const category of categories) {
      let useProxy = false;
      if (isDirectBlocked()) {
        if (proxyLeft <= 0) {
          // every remaining request would fail the same way
          failed++;
          lastErr = blockedError('Craigslist blocked this request (direct blocked recently; skipped)');
          break outer;
        }
        proxyLeft--;
        useProxy = true;
      }
      try {
        const results = await searchOneCityCategory(city, category, query, limit, { allowProxy: useProxy });
        ok++;
        for (const r of results) {
          if (seen.has(r.link)) continue;
          seen.add(r.link);
          all.push(r);
          if (all.length >= limit * 2) break;
        }
      } catch (err) {
        failed++;
        lastErr = err;
        console.error(`[Craigslist] ${city}/${category} failed:`, err.message);
        if (err.blocked && proxyLeft <= 0) break outer; // stop after the first block instead of 78 identical failures
      }
    }
  }

  // Nothing succeeded: throw so routes.js falls back to the Serper (site:craigslist.org) search
  // instead of reporting a misleading "0 listings".
  if (ok === 0 && failed > 0) throw lastErr || new Error('Craigslist RSS unavailable');

  all.sort((a, b) => (b.createdUtc || 0) - (a.createdUtc || 0));
  return all.slice(0, limit);
}

async function fetchPosting(url) {
  const html = await cachedFetch(url, { allowProxy: true });
  const $ = cheerio.load(html);

  const title = $('#titletextonly').first().text().trim();
  const price = $('.postingtitletext .price').first().text().trim() || null;
  const locationRaw = $('.postingtitletext small').first().text().trim();
  const location = locationRaw ? locationRaw.replace(/^[\s(]+|[\s)]+$/g, '') : null;

  const postedIso = $('time.timeago').first().attr('datetime') || null;

  const attrs = [];
  $('.attrgroup span').each((_, el) => {
    const t = $(el).text().trim();
    if (t) attrs.push(t);
  });

  const bodyEl = $('section#postingbody, #postingbody').first().clone();
  bodyEl.find('.print-information, .print-qrcode-container').remove();
  const body = extract.elementToText($, bodyEl).replace(/QR Code Link to This Post/gi, '').trim();
  const links = extract.collectLinks($, bodyEl, url, false);
  const emails = extract.mailtoEmails($, bodyEl);

  return { title, price, location, postedIso, attrs, body, links, emails, url };
}

function isCraigslistUrl(url) {
  return /^https?:\/\/[a-z0-9-]+\.craigslist\.org\//i.test(url);
}

module.exports = { searchCraigslist, fetchPosting, isCraigslistUrl };
