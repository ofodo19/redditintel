// Light Threads search — tries the public logged-out search surface and the
// guest GraphQL endpoint Meta still exposes for public content. No login,
// no API keys. Results are best-effort (top public posts Threads shows guests).
// When SCRAPE_DO_API_KEY is present we also try a proxied search page.

const cheerio = require('cheerio');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const TIMEOUT_MS = 12000;
const IG_APP_ID = '238260118697367'; // long-lived Threads/IG web app id

async function fetchText(url, extraHeaders = {}, { viaProxy = false } = {}) {
  if (viaProxy) {
    const scrapedo = require('./scrapedo-multi');
    const { html } = await scrapedo.fetchRaw(url, { render: true });
    return html;
  }

  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      ...extraHeaders,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
      ...(opts.headers || {}),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function decodeJsonString(raw) {
  try { return JSON.parse('"' + raw + '"'); } catch (_) { return null; }
}

/**
 * Parse post-like objects out of a Threads HTML or JSON blob.
 */
function extractPostsFromBlob(blob, limit) {
  const results = [];
  const seen = new Set();

  // URLs: https://www.threads.com/@user/post/CODE  or threads.com
  const urlRe = /https?:\/\/(?:www\.)?threads\.(?:net|com)\/@([A-Za-z0-9._]+)\/post\/([A-Za-z0-9_-]+)/g;
  let m;
  const urlHits = [];
  while ((m = urlRe.exec(blob)) && urlHits.length < limit * 3) {
    const url = `https://www.threads.com/@${m[1]}/post/${m[2]}`;
    if (seen.has(url)) continue;
    seen.add(url);
    urlHits.push({ handle: m[1], code: m[2], url });
  }

  // Caption / text near those codes
  for (const hit of urlHits) {
    if (results.length >= limit) break;
    // Look for a nearby "text":"..." or caption-like string
    const idx = blob.indexOf(hit.code);
    let snippet = '';
    if (idx > 0) {
      const window = blob.slice(Math.max(0, idx - 800), idx + 800);
      const textRe = /"(?:text|caption|post_text)"\s*:\s*"((?:[^"\\]|\\.){15,})"/g;
      let tm;
      let best = '';
      while ((tm = textRe.exec(window))) {
        const t = decodeJsonString(tm[1]);
        if (t && t.length > best.length) best = t;
      }
      snippet = best.slice(0, 360);
    }
    results.push({
      title: `@${hit.handle}`,
      snippet: snippet || `Threads post by @${hit.handle}`,
      url: hit.url,
      date: null,
      minsAgo: null,
      source: 'threads-light',
    });
  }

  return results;
}

/**
 * Try guest GraphQL search (keyword). Doc ids change; this is best-effort.
 */
async function tryGraphqlSearch(query, limit) {
  try {
    // Public search page often embeds the first page of results; also hit the API
    const variables = JSON.stringify({
      query: query,
      first: Math.min(limit, 20),
    });
    // Common public search doc — may need refresh if Meta rotates it
    const body = new URLSearchParams({
      variables,
      doc_id: '24164601679868067', // keyword search-ish; fails gracefully if stale
    });
    const data = await fetchJson('https://www.threads.com/api/graphql', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-IG-App-ID': IG_APP_ID,
        'X-FB-LSD': 'AVqbxe3J_LA',
        'Referer': 'https://www.threads.com/search',
      },
      body: body.toString(),
    });
    const blob = JSON.stringify(data);
    return extractPostsFromBlob(blob, limit);
  } catch (e) {
    return [];
  }
}

/**
 * Scrape the public search HTML for embedded result JSON.
 */
async function trySearchPage(query, limit, { viaProxy = false } = {}) {
  const url = `https://www.threads.com/search?q=${encodeURIComponent(query)}&serp_type=default`;
  const html = await fetchText(url, { 'X-IG-App-ID': IG_APP_ID }, { viaProxy });
  // Prefer script JSON blobs
  const $ = cheerio.load(html);
  let blob = html;
  $('script').each((_, el) => {
    const t = $(el).html() || '';
    if (t.includes('thread_items') || t.includes('/post/') || t.includes('caption')) {
      if (t.length > blob.length * 0.1) blob = t;
    }
  });
  return extractPostsFromBlob(blob, limit);
}

async function searchThreadsLight(query, { limit = 15 } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  // 1) Search page HTML (most reliable for logged-out top results)
  try {
    const fromPage = await trySearchPage(q, limit);
    if (fromPage.length) return fromPage.slice(0, limit);
  } catch (e) {
    console.error('[threads-light] search page:', e.message);
  }

  // 2) Guest GraphQL
  try {
    const fromGql = await tryGraphqlSearch(q, limit);
    if (fromGql.length) return fromGql.slice(0, limit);
  } catch (e) {
    console.error('[threads-light] graphql:', e.message);
  }

  // 3) Proxied search page if Scrape.do is available
  const hasKeys = !!(process.env.SCRAPE_DO_API_KEY || process.env.SCRAPE_DO_API_KEY_1 || process.env.SCRAPERAPI_API_KEY);
  if (hasKeys) {
    try {
      const fromProxy = await trySearchPage(q, limit, { viaProxy: true });
      if (fromProxy.length) {
        console.log('[threads-light] got results via Scrape.do proxy');
        return fromProxy.slice(0, limit);
      }
    } catch (e) {
      console.error('[threads-light] proxied search page:', e.message);
    }
  }

  return [];
}

const breaker = require('./breaker');
module.exports = { searchThreadsLight: breaker.wrap('threads-light', searchThreadsLight) };
