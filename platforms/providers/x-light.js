// Light X / Twitter discovery — tries a broad list of currently-working public
// Nitter / Teapawt-style frontends before falling back to the existing Serper path.
// No API keys, no account cookies, no rotation logic.
//
// Goal: give "real" post results when a public instance is healthy.

const cheerio = require('cheerio');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const TIMEOUT_MS = 9000;

// Broad list of public frontends still answering in late 2026.
// Order is preference (community-funded / low latency first). Easy to update.
const PUBLIC_INSTANCES = [
  // Teapawt / community-funded (often fastest)
  'https://xitter.cf',
  'https://nitter.gq',
  'https://xitter.gq',
  'https://teapawt.net',
  'https://teapaw.org',
  'https://teapawt.org',
  // Classic Nitter forks that were healthy recently
  'https://nitter.netbub.com',
  'https://nitter.r4fo.com',
  'https://nitter.catsarch.com',
  'https://nitter.mie.foundation',
  'https://nitter.jaydenha.uk',
  'https://nitter.tiekoetter.com',
  'https://nitter.meowing.monster',
  'https://shitter.thepixora.com',
  'https://nitter.pp.ua',
  'https://nitter.kareem.one',
];

async function fetchText(url) {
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
  // Detect common bot-challenge / error pages so we skip them quickly
  if (/anubis|prove you.?re human|just a moment|checking your browser|dogwaf|are you a robot/i.test(text.slice(0, 4000))) {
    throw new Error('bot challenge page');
  }
  return text;
}

function parseStatusUrl(href, base) {
  if (!href) return null;
  // Absolute or relative
  let full = href;
  try {
    if (href.startsWith('/')) full = new URL(href, base).pathname;
  } catch (_) {}
  const m = String(full).match(/\/([^/?#]+)\/status(?:es)?\/(\d+)/i);
  if (!m) return null;
  return { handle: m[1], id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` };
}

/**
 * Try to get recent posts matching a query from public Nitter/Teapawt instances.
 * Returns an array of { title, snippet, url, date, minsAgo } or [] on total failure.
 */
async function searchXLight(query, { limit = 18 } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  const results = [];
  const seen = new Set();

  // Shuffle a copy lightly so we don't always hammer the same first instance
  const instances = PUBLIC_INSTANCES.slice();
  // Keep preferred order but allow a little rotation by moving a random healthy-looking one up occasionally
  if (Math.random() < 0.35) {
    const i = 3 + Math.floor(Math.random() * Math.min(6, instances.length - 3));
    const [picked] = instances.splice(i, 1);
    instances.unshift(picked);
  }

  for (const base of instances) {
    if (results.length >= limit) break;
    try {
      // Prefer the tweets filter when supported
      const searchUrl = `${base.replace(/\/$/, '')}/search?f=tweets&q=${encodeURIComponent(q)}`;
      const html = await fetchText(searchUrl);
      const $ = cheerio.load(html);

      // Multiple selector sets used by different forks
      let items = $(
        'div.timeline-item, div.tweet-body, article.tweet, .timeline-item, ' +
        '.status-el, .tweet-content, .tweet, li.timeline-item'
      ).toArray();

      // Fallback: collect unique status links from the page
      if (items.length === 0) {
        const linkMap = new Map();
        $('a[href*="/status"]').each((_, el) => {
          const parsed = parseStatusUrl($(el).attr('href'), base);
          if (!parsed || linkMap.has(parsed.url)) return;
          const container = $(el).closest('div, article, li, section');
          const text = container.text().replace(/\s+/g, ' ').trim().slice(0, 320);
          linkMap.set(parsed.url, { ...parsed, text });
        });
        for (const [, v] of linkMap) {
          if (results.length >= limit) break;
          if (seen.has(v.url)) continue;
          seen.add(v.url);
          results.push({
            title: `@${v.handle}`,
            snippet: v.text || `Post by @${v.handle}`,
            url: v.url,
            date: null,
            minsAgo: null,
            source: 'x-light',
          });
        }
        if (results.length > 0) break;
        continue;
      }

      for (const el of items) {
        if (results.length >= limit) break;
        const $el = $(el);
        let href =
          $el.find('a[href*="/status"]').first().attr('href') ||
          $el.find('a').filter((_, a) => /\/status\/\d+/.test($(a).attr('href') || '')).first().attr('href') ||
          '';
        const parsed = parseStatusUrl(href, base);
        if (!parsed || seen.has(parsed.url)) continue;
        seen.add(parsed.url);

        const text = (
          $el.find('.tweet-content, .status-content, .tweet-body, .content, p').first().text() ||
          $el.text()
        ).replace(/\s+/g, ' ').trim().slice(0, 360);

        const timeEl = $el.find('time, .tweet-date, a.tweet-date, .timestamp').first();
        let minsAgo = null;
        const datetime = timeEl.attr('datetime') || timeEl.attr('title') || timeEl.attr('data-time') || '';
        if (datetime) {
          const d = new Date(datetime);
          if (!isNaN(d.getTime())) minsAgo = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
        }

        results.push({
          title: `@${parsed.handle}`,
          snippet: text || `Post by @${parsed.handle}`,
          url: parsed.url,
          date: datetime || null,
          minsAgo,
          source: 'x-light',
        });
      }

      if (results.length > 0) break; // one healthy instance is enough
    } catch (err) {
      console.error(`[x-light] ${base} failed:`, err.message);
    }
  }

  return results.slice(0, limit);
}

module.exports = { searchXLight };
