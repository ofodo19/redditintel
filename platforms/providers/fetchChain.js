// Tries on-demand full-page fetch providers in order of preference (lowest risk / best quality
// first), falling through to the next if one fails, is unconfigured, OR returns a login wall /
// near-empty page. The best (longest, non-walled) result seen is what gets returned.
//
// Every result goes through ../extract.js so the caller always gets the same shape:
//   { provider, title, author, date, siteName, text, links, emails, walled, source, sourceUrl, ... }
//
// For Facebook, X and LinkedIn we try multiple alternate URLs of the same post (m./mbasic./
// free./touch for Facebook, fxtwitter/vxtwitter/fixupx for X, public LinkedIn variants) because
// those often serve plain HTML with the full post text, while the normal page is a JS shell
// or a login wall.
const firecrawl = require('./firecrawl-multi');
const scrapedo = require('./scrapedo-multi');
const scraperapi = require('./scraperapi-multi');
const hasdata = require('./hasdata-multi');
const scrapingbot = require('./scrapingbot');
const brightdata = require('./brightdata');
const axios = require('axios');
const extract = require('../extract');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

function urlVariants(url) {
  const out = [];
  let p;
  try { p = new URL(url); } catch (e) { return [{ url, direct: false, mobile: false }]; }
  const host = p.hostname.replace(/^www\./, '').toLowerCase();
  const path = p.pathname + p.search;

  // ----- X / Twitter -----
  if (host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com' || host === 'mobile.x.com') {
    if (/\/status\/\d+/.test(p.pathname)) {
      // Free mirrors first (no credits)
      const mirrors = ['fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'twittpr.com'];
      for (const m of mirrors) {
        const u = new URL(url);
        u.hostname = m;
        out.push({ url: u.toString(), direct: true, mobile: false });
      }
    }
    out.push({ url, direct: false, mobile: true });
    out.push({ url, direct: false, mobile: false });
    return out;
  }

  // ----- Facebook -----
  if (
    host === 'facebook.com' || host === 'm.facebook.com' || host === 'web.facebook.com' ||
    host === 'mbasic.facebook.com' || host === 'free.facebook.com' || host === 'touch.facebook.com' ||
    host === 'fb.com' || host === 'fb.me'
  ) {
    // Prefer mobile / basic HTML versions — they still embed the post text
    const variants = [
      { h: 'mbasic.facebook.com', mobile: true },
      { h: 'm.facebook.com', mobile: true },
      { h: 'free.facebook.com', mobile: true },
      { h: 'touch.facebook.com', mobile: true },
      { h: 'web.facebook.com', mobile: false },
      { h: 'www.facebook.com', mobile: false },
    ];
    const seen = new Set();
    for (const v of variants) {
      const u = new URL(url);
      u.hostname = v.h;
      // Normalise story.php / posts / photos paths a bit
      const key = u.hostname + u.pathname;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ url: u.toString(), direct: false, mobile: v.mobile });
    }
    // Also try the original as last resort
    if (!seen.has(host + p.pathname)) {
      out.push({ url, direct: false, mobile: false });
    }
    return out;
  }

  // ----- LinkedIn -----
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    const u1 = new URL(url);
    u1.hostname = 'www.linkedin.com';
    out.push({ url: u1.toString(), direct: false, mobile: false });

    if (/\/feed\/update\//.test(path) || /\/posts\//.test(path) || /\/pulse\//.test(path)) {
      const u2 = new URL(url);
      u2.hostname = 'www.linkedin.com';
      out.push({ url: u2.toString(), direct: false, mobile: true });
    }

    const um = new URL(url);
    um.hostname = 'www.linkedin.com';
    out.push({ url: um.toString(), direct: false, mobile: true });

    out.push({ url, direct: false, mobile: false });
    return out;
  }

  // ----- Instagram -----
  if (host === 'instagram.com' || host === 'www.instagram.com') {
    // Public post / reel pages expose caption via og + embedded JSON on a good day
    out.push({ url, direct: false, mobile: true });
    out.push({ url, direct: false, mobile: false });
    try {
      const dd = new URL(url);
      dd.hostname = 'ddinstagram.com';
      out.unshift({ url: dd.toString(), direct: true, mobile: false });
    } catch (_) {}
    return out;
  }

  // Default: original only
  out.push({ url, direct: false, mobile: false });
  return out;
}

function simpleHttp(url, mobile) {
  return axios.get(url, {
    timeout: 14000,
    headers: {
      'User-Agent': mobile ? MOBILE_UA : UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
    },
    maxRedirects: 6,
    responseType: 'text',
    validateStatus: s => s < 500,
  }).then(r => {
    if (r.status !== 200) throw new Error(`request returned ${r.status}`);
    return { kind: 'html', content: String(r.data) };
  });
}

function providerList(countryCode) {
  return [
    { name: 'firecrawl', run: async (u) => {
      const r = await firecrawl.fetchClean(u, { countryCode });
      return { kind: 'md', content: r.markdown, title: r.title, fromCache: r.fromCache };
    }},
    { name: 'scrapedo', run: async (u) => ({ kind: 'html', content: (await scrapedo.fetchRaw(u, { countryCode })).html }) },
    { name: 'scraperapi', run: async (u) => ({ kind: 'html', content: (await scraperapi.fetchRaw(u, { countryCode })).html }) },
    { name: 'hasdata', run: async (u) => ({ kind: 'html', content: (await hasdata.fetchRaw(u, { countryCode, render: true })).html }) },
    { name: 'scrapingbot', run: async (u) => ({ kind: 'html', content: (await scrapingbot.fetchRaw(u, { countryCode })).html }) },
    { name: 'brightdata', run: async (u) => ({ kind: 'html', content: (await brightdata.fetchViaUnlocker(u, { countryCode })).html }) },
    // plain HTTP last: works for lots of public sites + free mirrors, no credits used
    { name: 'simple-http', run: (u, mobile) => simpleHttp(u, !!mobile) },
  ];
}

const usable = (ex) => !ex.walled && ex.text.length >= 60;

async function fetchPage(url, countryCode) {
  const attempts = [];
  const variants = urlVariants(url);
  const social = extract.SOCIAL_HOST.test((() => { try { return new URL(url).hostname; } catch (e) { return ''; } })());
  // Be more vigorous on social sites
  const maxAttempts = social ? 12 : 7;
  let best = null;
  let tried = 0;

  const consider = (name, variantUrl, got) => {
    const ex = got.kind === 'md'
      ? extract.fromMarkdown(got.content, variantUrl, got.title)
      : extract.fromHtml(got.content, variantUrl);
    ex.provider = name;
    ex.fromCache = !!got.fromCache;
    ex.fetchedUrl = variantUrl;
    // keep the best non-walled result; a walled result only wins if nothing else exists
    const score = (x) => (x.walled ? 0 : 1) * 1e6 + x.text.length;
    if (!best || score(ex) > score(best)) best = ex;
    return usable(ex);
  };

  outer:
  for (const v of variants) {
    if (v.direct) {
      try {
        tried++;
        const got = await simpleHttp(v.url, !!v.mobile);
        if (consider('direct-mirror', v.url, got)) break outer;
      } catch (e) {
        attempts.push(`direct-mirror(${(() => { try { return new URL(v.url).hostname; } catch (_) { return '?'; } })()}): ${e.message}`);
      }
      continue;
    }

    for (const p of providerList(countryCode)) {
      if (tried >= maxAttempts) break outer;
      try {
        const got = p.name === 'simple-http'
          ? await p.run(v.url, v.mobile)
          : await p.run(v.url);
        tried++;
        if (consider(p.name, v.url, got)) break outer;
        attempts.push(`${p.name}(${(() => { try { return new URL(v.url).hostname; } catch (_) { return '?'; } })()}): login wall or too little text`);
      } catch (e) {
        // an unconfigured/exhausted provider isn't a real attempt — don't burn the budget on it
        if (!/not configured|disabled by default|budget exhausted|No .* keys/i.test(e.message)) tried++;
        attempts.push(`${p.name}: ${e.message}`);
      }
    }
  }

  if (!best) {
    const err = new Error('All fetch providers failed or are unconfigured: ' + attempts.join(' | '));
    err.attempts = attempts;
    throw err;
  }
  best.sourceUrl = url;
  best.countryCode = countryCode || null;
  best.attempts = attempts;
  return best;
}

module.exports = { fetchPage };
