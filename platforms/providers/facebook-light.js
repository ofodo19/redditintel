// Light Facebook discovery — try once quickly; if it clearly won't return public
// results (400, login wall, empty), skip further attempts including Scrape.do.

const cheerio = require('cheerio');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const TIMEOUT_MS = 4000;

function looksLikeLoginWall(html) {
  const head = (html || '').slice(0, 6000).toLowerCase();
  return /log in to facebook|you must log in|create new account|sign up for facebook|login_form|checkpoint/.test(head);
}

async function fetchText(url, { viaProxy = false, mobile = false } = {}) {
  if (viaProxy) {
    const scrapedo = require('./scrapedo-multi');
    const { html } = await scrapedo.fetchRaw(url, { render: false });
    return html;
  }

  const res = await fetch(url, {
    headers: {
      'User-Agent': mobile ? MOBILE_UA : USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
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
    let u = href;
    if (href.startsWith('/')) u = 'https://www.facebook.com' + href;
    const url = new URL(u);
    if (!/facebook\.com$/i.test(url.hostname.replace(/^www\./, '')) && !/fb\.com$/i.test(url.hostname)) return null;
    if (
      !/\/(posts|permalink|story\.php|photo\.php|reel|videos|groups\/.+\/posts)\//i.test(url.pathname) &&
      !/[?&]story_fbid=/.test(url.search) &&
      !/[?&]fbid=/.test(url.search)
    ) {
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

  const probeUrl = `https://mbasic.facebook.com/search/posts/?q=${encodeURIComponent(q)}`;

  let html = null;
  try {
    html = await fetchText(probeUrl, { mobile: true });
  } catch (e) {
    console.error(`[facebook-light] probe failed (${e.message}); skipping further attempts`);
    return [];
  }

  if (looksLikeLoginWall(html)) {
    console.error('[facebook-light] login wall detected; skipping proxy');
    return [];
  }

  const items = parseFacebookHtml(html, limit);
  if (items.length) return items.slice(0, limit);

  const hasKeys = !!(process.env.SCRAPE_DO_API_KEY || process.env.SCRAPE_DO_API_KEY_1 || process.env.SCRAPERAPI_API_KEY);
  if (!hasKeys) return [];

  try {
    const proxied = await fetchText(probeUrl, { viaProxy: true, mobile: true });
    if (looksLikeLoginWall(proxied)) {
      console.error('[facebook-light] login wall via proxy; giving up');
      return [];
    }
    const more = parseFacebookHtml(proxied, limit);
    if (more.length) {
      console.log('[facebook-light] got results via Scrape.do');
      return more.slice(0, limit);
    }
  } catch (e) {
    console.error(`[facebook-light] proxied skip:`, e.message);
  }

  return [];
}

const breaker = require('./breaker');
module.exports = { searchFacebookLight: breaker.wrap('facebook-light', searchFacebookLight) };
