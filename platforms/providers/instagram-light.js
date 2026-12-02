// Light Instagram discovery — no login, no API keys.
// Strategy:
//  1. Public viewer frontends (imginn / picuki style) for hashtag or keyword pages
//  2. Parse post links + captions from whatever HTML they return
//  3. Fall back to empty (caller can still use Serper site:instagram.com)
//  4. If SCRAPE_DO_API_KEY is set, proxy the viewer pages when direct fails

const cheerio = require('cheerio');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const TIMEOUT_MS = 12000;

// Public viewers that still surface hashtag / search content without login
const VIEWERS = [
  {
    name: 'imginn',
    // hashtag: https://imginn.com/tags/{tag}/
    hashtag: (tag) => `https://imginn.com/tags/${encodeURIComponent(tag)}/`,
    search: (q) => `https://imginn.com/search/?q=${encodeURIComponent(q)}`,
  },
  {
    name: 'picuki',
    hashtag: (tag) => `https://www.picuki.com/tag/${encodeURIComponent(tag)}`,
    search: (q) => `https://www.picuki.com/search/${encodeURIComponent(q)}`,
  },
  {
    name: 'ddinstagram-tag',
    hashtag: (tag) => `https://ddinstagram.com/explore/tags/${encodeURIComponent(tag)}/`,
    search: null,
  },
];

async function fetchText(url, { viaProxy = false } = {}) {
  if (viaProxy) {
    const scrapedo = require('./scrapedo-multi');
    const { html } = await scrapedo.fetchRaw(url, { render: true });
    if (/just a moment|cf-browser-verification|attention required|prove you.?re human/i.test(html.slice(0, 3000))) {
      throw new Error('challenge page (proxied)');
    }
    return html;
  }

  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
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
  // /p/CODE /reel/CODE /tv/CODE  → https://www.instagram.com/p/CODE/
  const m = String(href).match(/\/(p|reel|tv|reels)\/([A-Za-z0-9_-]+)/i);
  if (!m) return null;
  const kind = m[1].toLowerCase() === 'reels' ? 'reel' : m[1].toLowerCase();
  return `https://www.instagram.com/${kind}/${m[2]}/`;
}

function parseViewerHtml(html, limit) {
  const $ = cheerio.load(html);
  const results = [];
  const seen = new Set();

  // Collect anchors that look like posts
  $('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]').each((_, el) => {
    if (results.length >= limit) return;
    const href = $(el).attr('href') || '';
    const url = normalizeIgUrl(href);
    if (!url || seen.has(url)) return;
    seen.add(url);

    // Caption candidates: img alt, nearby text, title
    const $el = $(el);
    let snippet =
      $el.find('img').attr('alt') ||
      $el.attr('title') ||
      $el.closest('article, .post, .item, li, div').find('img').attr('alt') ||
      $el.closest('article, .post, .item, li, div').text() ||
      '';
    snippet = String(snippet).replace(/\s+/g, ' ').trim().slice(0, 320);

    // Username sometimes in the path of a profile link nearby
    let handle = '';
    const profile = $el.closest('article, .post, .item, li, div').find('a[href*="instagram.com/"], a[href^="/"]').filter((_, a) => {
      const h = $(a).attr('href') || '';
      return /^\/?[A-Za-z0-9._]+\/?$/.test(h.replace(/https?:\/\/(www\.)?instagram\.com/, '')) && !/\/(p|reel|tv)\//.test(h);
    }).first().attr('href') || '';
    const hm = String(profile).match(/instagram\.com\/([A-Za-z0-9._]+)/) || String(profile).match(/^\/([A-Za-z0-9._]+)\/?$/);
    if (hm) handle = hm[1];

    results.push({
      title: handle ? `@${handle}` : 'Instagram post',
      snippet: snippet || 'Instagram post',
      url,
      date: null,
      minsAgo: null,
      source: 'instagram-light',
    });
  });

  // Fallback: regex over raw HTML for /p/CODE links
  if (results.length === 0) {
    const re = /\/(p|reel|tv)\/([A-Za-z0-9_-]+)/g;
    let m;
    while ((m = re.exec(html)) && results.length < limit) {
      const url = `https://www.instagram.com/${m[1]}/${m[2]}/`;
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

/**
 * Prefer hashtag form when the query looks like one tag; otherwise try search URLs.
 */
async function searchInstagramLight(query, { limit = 15 } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  // Strip leading # for hashtag path
  const tag = q.replace(/^#/, '').split(/\s+/)[0].replace(/[^A-Za-z0-9_]/g, '');
  const isLikelyTag = !q.includes(' ') && tag.length >= 2;

  // 1) Direct
  for (const viewer of VIEWERS) {
    const urls = [];
    if (isLikelyTag && viewer.hashtag) urls.push(viewer.hashtag(tag));
    if (viewer.search) urls.push(viewer.search(q));
    if (!isLikelyTag && viewer.hashtag && tag) urls.push(viewer.hashtag(tag));

    for (const url of urls) {
      try {
        const html = await fetchText(url);
        const items = parseViewerHtml(html, limit);
        if (items.length > 0) {
          return items.slice(0, limit);
        }
      } catch (e) {
        console.error(`[instagram-light] ${viewer.name} ${url}:`, e.message);
      }
    }
  }

  // 2) If empty and Scrape.do is configured, try proxying the first viewer URLs
  const hasKeys = !!(process.env.SCRAPE_DO_API_KEY || process.env.SCRAPE_DO_API_KEY_1 || process.env.SCRAPERAPI_API_KEY);
  if (hasKeys) {
    for (const viewer of VIEWERS.slice(0, 2)) {
      const urls = [];
      if (isLikelyTag && viewer.hashtag) urls.push(viewer.hashtag(tag));
      if (viewer.search) urls.push(viewer.search(q));
      for (const url of urls) {
        try {
          const html = await fetchText(url, { viaProxy: true });
          const items = parseViewerHtml(html, limit);
          if (items.length > 0) {
            console.log(`[instagram-light] got results via Scrape.do on ${viewer.name}`);
            return items.slice(0, limit);
          }
        } catch (e) {
          console.error(`[instagram-light] proxied ${viewer.name}:`, e.message);
        }
      }
    }
  }

  return [];
}

module.exports = { searchInstagramLight };
