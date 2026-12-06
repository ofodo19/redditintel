// Light Instagram discovery — prefer domains that returned HTTP 200 via Scrape.do
// (picuki.com, imginn.com). Direct cloud requests get 403; proxy those two only.

const cheerio = require('cheerio');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const TIMEOUT_MS = 5000;

// Only viewers that returned 200 on the Scrape.do dashboard
const VIEWERS = [
  {
    name: 'picuki',
    hashtag: (tag) => `https://www.picuki.com/tag/${encodeURIComponent(tag)}`,
    search: (q) => `https://www.picuki.com/search/${encodeURIComponent(q)}`,
  },
  {
    name: 'imginn',
    hashtag: (tag) => `https://imginn.com/tags/${encodeURIComponent(tag)}/`,
    search: (q) => `https://imginn.com/search/?q=${encodeURIComponent(q)}`,
  },
];

async function fetchText(url, { viaProxy = false } = {}) {
  if (viaProxy) {
    const scrapedo = require('./scrapedo-multi');
    const { html } = await scrapedo.fetchRaw(url, { render: false, extraParams: { super: 'true' }, timeoutMs: 25000 });
    if (/just a moment|cf-browser-verification|attention required|prove you.?re human/i.test(html.slice(0, 3000))) {
      throw new Error('challenge page (proxied)');
    }
    return html;
  }

  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (/just a moment|cf-browser-verification|attention required/i.test(text.slice(0, 3000))) {
    throw new Error('challenge page');
  }
  return text;
}

function normalizeIgUrl(href) {
  if (!href) return null;
  const m = String(href).match(/\/(p|reel|tv|reels)\/([A-Za-z0-9_-]+)/i);
  if (!m) return null;
  const kind = m[1].toLowerCase() === 'reels' ? 'reel' : m[1].toLowerCase();
  return `https://www.instagram.com/${kind}/${m[2]}/`;
}

function parseViewerHtml(html, limit) {
  const $ = cheerio.load(html);
  const results = [];
  const seen = new Set();

  $('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]').each((_, el) => {
    if (results.length >= limit) return;
    const href = $(el).attr('href') || '';
    const url = normalizeIgUrl(href);
    if (!url || seen.has(url)) return;
    seen.add(url);

    const $el = $(el);
    let snippet =
      $el.find('img').attr('alt') ||
      $el.attr('title') ||
      $el.closest('div, article, li, figure').text() ||
      '';
    snippet = String(snippet).replace(/\s+/g, ' ').trim().slice(0, 360);

    results.push({
      title: 'Instagram post',
      snippet: snippet || 'Instagram post',
      url,
      date: null,
      minsAgo: null,
      source: 'instagram-light',
    });
  });

  if (results.length === 0) {
    const re = /https?:\/\/(?:www\.)?instagram\.com\/(?:p|reel|tv)\/[A-Za-z0-9_-]+/g;
    let m;
    while ((m = re.exec(html)) && results.length < limit) {
      const url = m[0].replace(/[\\"'>].*$/, '');
      if (seen.has(url)) continue;
      seen.add(url);
      results.push({
        title: 'Instagram post',
        snippet: 'Instagram post',
        url,
        date: null,
        minsAgo: null,
        source: 'instagram-light',
      });
    }
  }

  return results;
}

async function searchInstagramLight(query, { limit = 15 } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  const tag = q.replace(/^#/, '').split(/\s+/)[0].replace(/[^A-Za-z0-9_]/g, '');
  const isLikelyTag = !q.includes(' ') && tag.length >= 2;
  const hasKeys = !!(process.env.SCRAPE_DO_API_KEY || process.env.SCRAPE_DO_API_KEY_1 || process.env.SCRAPERAPI_API_KEY);

  // Prefer Scrape.do on picuki/imginn first (those returned 200 on the dashboard).
  const order = hasKeys
    ? [{ viaProxy: true }, { viaProxy: false }]
    : [{ viaProxy: false }];

  for (const mode of order) {
    for (const viewer of VIEWERS) {
      const urls = [];
      if (isLikelyTag && viewer.hashtag) urls.push(viewer.hashtag(tag));
      if (viewer.search) urls.push(viewer.search(q));
      const tryUrls = mode.viaProxy ? urls.slice(0, 1) : urls;

      for (const url of tryUrls) {
        try {
          const html = await fetchText(url, mode);
          const items = parseViewerHtml(html, limit);
          if (items.length > 0) {
            if (mode.viaProxy) console.log(`[instagram-light] got results via Scrape.do on ${viewer.name}`);
            return items.slice(0, limit);
          }
        } catch (e) {
          console.error(`[instagram-light] ${mode.viaProxy ? 'proxied ' : ''}${viewer.name} ${url}:`, e.message);
        }
      }
    }
  }

  return [];
}

const breaker = require('./breaker');
module.exports = { searchInstagramLight: breaker.wrap('instagram-light', searchInstagramLight) };
