// Light X / Twitter discovery — tries public Nitter/Teapawt frontends before Serper.
const cheerio = require('cheerio');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const TIMEOUT_MS = 5000;

const PUBLIC_INSTANCES = [
  'https://xitter.cf',
  'https://nitter.gq',
  'https://xitter.gq',
  'https://nitter.cf',
  'https://teapawt.net',
  'https://teapaw.org',
  'https://teapawt.org',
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

async function fetchText(url, { viaProxy = false } = {}) {
  if (viaProxy) {
    const scrapedo = require('./scrapedo-multi');
    const { html } = await scrapedo.fetchRaw(url, { render: false });
    if (/anubis|prove you.?re human|just a moment|checking your browser|dogwaf|are you a robot/i.test(html.slice(0, 4000))) {
      throw new Error('bot challenge page (proxied)');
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
  if (/anubis|prove you.?re human|just a moment|checking your browser|dogwaf|are you a robot/i.test(text.slice(0, 4000))) {
    throw new Error('bot challenge page');
  }
  return text;
}

function parseStatusUrl(href, base) {
  if (!href) return null;
  let full = href;
  try {
    if (href.startsWith('/')) full = new URL(href, base).pathname;
  } catch (_) {}
  const m = String(full).match(/\/([^/?#]+)\/status(?:es)?\/(\d+)/i);
  if (!m) return null;
  return { handle: m[1], id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` };
}

function parseResultsFromHtml(html, base, limit, seen, results) {
  const $ = cheerio.load(html);
  const items = $('article, .timeline-item, .tweet, .status-item, .timeline-item').toArray();
  if (items.length === 0) {
    const linkMap = new Map();
    $('a[href*="/status"]').each((_, a) => {
      const href = $(a).attr('href');
      const parsed = parseStatusUrl(href, base);
      if (!parsed) return;
      const text = $(a).closest('div, li, article').text().replace(/\s+/g, ' ').trim().slice(0, 360);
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
    return;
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
}

async function searchXLight(query, { limit = 18 } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  const results = [];
  const seen = new Set();
  const instances = PUBLIC_INSTANCES.slice();

  // Cap at 5 direct attempts to fail fast when all mirrors are down
  for (const base of instances.slice(0, 5)) {
    if (results.length >= limit) break;
    try {
      const searchUrl = `${base.replace(/\/$/, '')}/search?f=tweets&q=${encodeURIComponent(q)}`;
      const html = await fetchText(searchUrl);
      parseResultsFromHtml(html, base, limit, seen, results);
      if (results.length > 0) break;
    } catch (err) {
      console.error(`[x-light] ${base} failed:`, err.message);
    }
  }

  // One proxied attempt only
  if (results.length === 0) {
    try {
      const hasKeys = !!(process.env.SCRAPE_DO_API_KEY || process.env.SCRAPE_DO_API_KEY_1 || process.env.SCRAPERAPI_API_KEY);
      if (hasKeys) {
        for (const base of instances.slice(0, 1)) {
          try {
            const searchUrl = `${base.replace(/\/$/, '')}/search?f=tweets&q=${encodeURIComponent(q)}`;
            const html = await fetchText(searchUrl, { viaProxy: true });
            parseResultsFromHtml(html, base, limit, seen, results);
            if (results.length > 0) {
              console.log(`[x-light] got results via Scrape.do proxy on ${base}`);
              break;
            }
          } catch (err) {
            console.error(`[x-light] proxied ${base} failed:`, err.message);
          }
        }
      }
    } catch (_) {}
  }

  return results.slice(0, limit);
}

module.exports = { searchXLight };
