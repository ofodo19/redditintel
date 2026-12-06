// Light LinkedIn discovery — prefer linkedin.com via Scrape.do (returned HTTP 200
// on the dashboard). Direct cloud requests usually hit a login wall.

const cheerio = require('cheerio');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const TIMEOUT_MS = 5000;

async function fetchText(url, { viaProxy = false } = {}) {
  if (viaProxy) {
    const scrapedo = require('./scrapedo-multi');
    const { html } = await scrapedo.fetchRaw(url, { render: false });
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
  return res.text();
}

function normalizeLiUrl(href) {
  if (!href) return null;
  try {
    let u = href;
    if (href.startsWith('/')) u = 'https://www.linkedin.com' + href;
    const url = new URL(u);
    if (!/linkedin\.com$/i.test(url.hostname.replace(/^www\./, ''))) return null;
    if (
      !/\/(posts|feed\/update|pulse|in\/.+\/recent-activity|company\/.+\/posts)\//i.test(url.pathname) &&
      !/activity-\d+/.test(url.pathname) &&
      !/urn:li:activity:/.test(url.href)
    ) {
      return null;
    }
    url.hash = '';
    return url.toString();
  } catch (_) {
    return null;
  }
}

function parseLinkedInHtml(html, limit) {
  const $ = cheerio.load(html);
  const results = [];
  const seen = new Set();

  $('a[href*="/posts/"], a[href*="/feed/update/"], a[href*="activity-"], a[href*="/pulse/"]').each((_, el) => {
    if (results.length >= limit) return;
    const href = $(el).attr('href') || '';
    const url = normalizeLiUrl(href);
    if (!url || seen.has(url)) return;
    seen.add(url);

    const $el = $(el);
    let snippet =
      $el.attr('aria-label') ||
      $el.find('span, p, div').first().text() ||
      $el.closest('div, article, li, section').text() ||
      '';
    snippet = String(snippet).replace(/\s+/g, ' ').trim().slice(0, 360);

    let title = 'LinkedIn post';
    const name = $el
      .closest('div, article, li')
      .find('span[dir="ltr"], .actor-name, .update-components-actor__name, strong')
      .first()
      .text();
    if (name && name.length > 1 && name.length < 90) title = name.trim();

    results.push({
      title,
      snippet: snippet || 'LinkedIn post',
      url,
      date: null,
      minsAgo: null,
      source: 'linkedin-light',
    });
  });

  if (results.length === 0) {
    const re = /https?:\/\/(?:www\.)?linkedin\.com\/(?:posts|feed\/update|pulse)\/[A-Za-z0-9._%-]+/g;
    let m;
    while ((m = re.exec(html)) && results.length < limit) {
      const url = m[0].replace(/[\\"'>].*$/, '');
      if (seen.has(url)) continue;
      seen.add(url);
      results.push({
        title: 'LinkedIn post',
        snippet: 'LinkedIn post',
        url,
        date: null,
        minsAgo: null,
        source: 'linkedin-light',
      });
    }
  }

  return results;
}

async function searchLinkedInLight(query, { limit = 12 } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  const url = `https://www.linkedin.com/search/results/content/?keywords=${encodeURIComponent(q)}`;
  const hasKeys = !!(process.env.SCRAPE_DO_API_KEY || process.env.SCRAPE_DO_API_KEY_1 || process.env.SCRAPERAPI_API_KEY);
  const modes = hasKeys ? [true, false] : [false];

  for (const viaProxy of modes) {
    try {
      const html = await fetchText(url, { viaProxy });
      const items = parseLinkedInHtml(html, limit);
      if (items.length) {
        if (viaProxy) console.log('[linkedin-light] got results via Scrape.do');
        return items.slice(0, limit);
      }
    } catch (e) {
      console.error(`[linkedin-light] ${viaProxy ? 'proxied' : 'direct'}:`, e.message);
    }
  }

  return [];
}

const breaker = require('./breaker');
module.exports = { searchLinkedInLight: breaker.wrap('linkedin-light', searchLinkedInLight) };
