// Light Facebook discovery — tries public / mbasic search surfaces first,
// then Scrape.do when keys are present. No login required.
// Results are best-effort public posts that a logged-out visitor can see.

const cheerio = require('cheerio');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const TIMEOUT_MS = 14000;

async function fetchText(url, { viaProxy = false, mobile = false } = {}) {
  if (viaProxy) {
    const scrapedo = require('./scrapedo-multi');
    const { html } = await scrapedo.fetchRaw(url, { render: true });
    if (/log in|login|create new account|sign up for facebook|you must log in/i.test(html.slice(0, 5000))) {
      // still useful if it contains public post links; only throw if clearly empty wall
    }
    return html;
  }

  const res = await fetch(url, {
    headers: {
      'User-Agent': mobile ? MOBILE_UA : USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function normalizeFbUrl(href) {
  if (!href) return null;
  try {
    // Absolute or relative story/post/permalink
    let u = href;
    if (href.startsWith('/')) u = 'https://www.facebook.com' + href;
    const url = new URL(u);
    if (!/facebook\.com$/i.test(url.hostname.replace(/^www\./, '')) && !/fb\.com$/i.test(url.hostname)) return null;
    // Keep only post-like paths
    if (!/\/(posts|permalink|story\.php|photo\.php|reel|videos|groups\/.+\/posts)\//i.test(url.pathname) &&
        !/[?&]story_fbid=/.test(url.search) &&
        !/[?&]fbid=/.test(url.search)) {
      // also accept /user/posts/ID style
      if (!/\/[A-Za-z0-9.]+\/posts\/\d+/i.test(url.pathname)) return null;
    }
    url.hash = '';
    return url.toString();
  } catch (_) {
    return null;
  }
}

function parseFacebookHtml(html, limit) {
  const $ = cheerio.load(html);
  const results = [];
  const seen = new Set();

  // Collect anchors that look like posts
  $('a[href*="/posts/"], a[href*="/permalink/"], a[href*="story.php"], a[href*="story_fbid"], a[href*="/reel/"], a[href*="/videos/"]').each((_, el) => {
    if (results.length >= limit) return;
    const href = $(el).attr('href') || '';
    const url = normalizeFbUrl(href);
    if (!url || seen.has(url)) return;
    seen.add(url);

    const $el = $(el);
    let snippet =
      $el.attr('aria-label') ||
      $el.find('span, div, p').first().text() ||
      $el.closest('div, article, section, li').text() ||
      '';
    snippet = String(snippet).replace(/\s+/g, ' ').trim().slice(0, 360);

    // Try to pull an author-ish label
    let title = 'Facebook post';
    const nearby = $el.closest('div, article, section').find('a[href*="facebook.com/"], strong, h3, h4').first().text();
    if (nearby && nearby.length > 1 && nearby.length < 80) title = nearby.trim();

    results.push({
      title,
      snippet: snippet || 'Facebook post',
      url,
      date: null,
      minsAgo: null,
      source: 'facebook-light',
    });
  });

  // Fallback regex over raw HTML for common post URL shapes
  if (results.length === 0) {
    const patterns = [
      /https?:\/\/(?:www\.)?facebook\.com\/[A-Za-z0-9.]+\/posts\/\d+/g,
      /https?:\/\/(?:www\.)?facebook\.com\/permalink\.php\?[^"'\\s]+/g,
      /https?:\/\/(?:www\.)?facebook\.com\/story\.php\?[^"'\\s]+/g,
      /https?:\/\/(?:www\.)?facebook\.com\/reel\/\d+/g,
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(html)) && results.length < limit) {
        const url = m[0].replace(/[\\'">].*$/, '');
        if (seen.has(url)) continue;
        seen.add(url);
        results.push({
          title: 'Facebook post',
          snippet: 'Facebook post',
          url,
          date: null,
          minsAgo: null,
          source: 'facebook-light',
        });
      }
    }
  }

  return results;
}

async function searchFacebookLight(query, { limit = 12 } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  const candidates = [
    { url: `https://mbasic.facebook.com/search/posts/?q=${encodeURIComponent(q)}`, mobile: true },
    { url: `https://www.facebook.com/search/posts/?q=${encodeURIComponent(q)}`, mobile: false },
    { url: `https://m.facebook.com/search/posts/?q=${encodeURIComponent(q)}`, mobile: true },
  ];

  // 1) Direct
  for (const c of candidates) {
    try {
      const html = await fetchText(c.url, { mobile: c.mobile });
      const items = parseFacebookHtml(html, limit);
      if (items.length) return items.slice(0, limit);
    } catch (e) {
      console.error(`[facebook-light] direct ${c.url}:`, e.message);
    }
  }

  // 2) Proxied via Scrape.do when available
  const hasKeys = !!(process.env.SCRAPE_DO_API_KEY || process.env.SCRAPE_DO_API_KEY_1 || process.env.SCRAPERAPI_API_KEY);
  if (hasKeys) {
    for (const c of candidates.slice(0, 2)) {
      try {
        const html = await fetchText(c.url, { viaProxy: true, mobile: c.mobile });
        const items = parseFacebookHtml(html, limit);
        if (items.length) {
          console.log(`[facebook-light] got results via Scrape.do`);
          return items.slice(0, limit);
        }
      } catch (e) {
        console.error(`[facebook-light] proxied ${c.url}:`, e.message);
      }
    }
  }

  return [];
}

module.exports = { searchFacebookLight };
