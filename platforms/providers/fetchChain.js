// Tries on-demand full-page fetch providers in order of preference (lowest risk / best quality
// first), falling through to the next if one fails, is unconfigured, OR returns a login wall /
// near-empty page. The best (longest, non-walled) result seen is what gets returned.
//
// Every result goes through ../extract.js so the caller always gets the same shape:
//   { provider, title, author, date, siteName, text, links, emails, walled, source, sourceUrl, ... }
//
// For Facebook and X we additionally try alternate URLs of the same post (m./mbasic. for
// Facebook, fxtwitter for X) because those serve plain HTML with the full post text embedded,
// where the normal page is a JavaScript shell or a login wall.
const firecrawl = require('./firecrawl-multi');
const scrapedo = require('./scrapedo-multi');
const scraperapi = require('./scraperapi-multi');
const scrapingbot = require('./scrapingbot');
const brightdata = require('./brightdata');
const axios = require('axios');
const extract = require('../extract');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';

function urlVariants(url) {
  const out = [{ url, direct: false }];
  let p;
  try { p = new URL(url); } catch (e) { return out; }
  const host = p.hostname.replace(/^www\./, '');
  if (host === 'facebook.com' || host === 'm.facebook.com' || host === 'web.facebook.com' || host === 'mbasic.facebook.com') {
    const m = new URL(url); m.hostname = 'm.facebook.com';
    const b = new URL(url); b.hostname = 'mbasic.facebook.com';
    if (host !== 'm.facebook.com') out.push({ url: m.toString(), direct: false });
    if (host !== 'mbasic.facebook.com') out.push({ url: b.toString(), direct: false });
  }
  if ((host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com') && /\/status\/\d+/.test(p.pathname)) {
    const fx = new URL(url); fx.hostname = 'fxtwitter.com';
    out.unshift({ url: fx.toString(), direct: true }); // cheap, no credits, usually has the full text
  }
  return out;
}

function simpleHttp(url, mobile) {
  return axios.get(url, {
    timeout: 12000,
    headers: {
      'User-Agent': mobile ? MOBILE_UA : UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    maxRedirects: 5,
    responseType: 'text',
    validateStatus: s => s < 500,
  }).then(r => {
    if (r.status !== 200) throw new Error(`request returned ${r.status}`);
    return { kind: 'html', content: String(r.data) };
  });
}

function providerList(countryCode) {
  return [
    { name: 'firecrawl', run: async (u) => { const r = await firecrawl.fetchClean(u, { countryCode }); return { kind: 'md', content: r.markdown, title: r.title, fromCache: r.fromCache }; } },
    { name: 'scrapedo', run: async (u) => ({ kind: 'html', content: (await scrapedo.fetchRaw(u, { countryCode })).html }) },
    { name: 'scraperapi', run: async (u) => ({ kind: 'html', content: (await scraperapi.fetchRaw(u, { countryCode })).html }) },
    { name: 'scrapingbot', run: async (u) => ({ kind: 'html', content: (await scrapingbot.fetchRaw(u, { countryCode })).html }) },
    { name: 'brightdata', run: async (u) => ({ kind: 'html', content: (await brightdata.fetchViaUnlocker(u, { countryCode })).html }) },
    // plain HTTP last: works for lots of public sites, no credits used
    { name: 'simple-http', run: (u) => simpleHttp(u, false) },
  ];
}

const usable = (ex) => !ex.walled && ex.text.length >= 60;

async function fetchPage(url, countryCode) {
  const attempts = [];
  const variants = urlVariants(url);
  const social = extract.SOCIAL_HOST.test((() => { try { return new URL(url).hostname; } catch (e) { return ''; } })());
  const maxAttempts = social ? 8 : 6;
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
        const got = await simpleHttp(v.url, false);
        if (consider('direct-mirror', v.url, got)) break outer;
      } catch (e) { attempts.push(`direct-mirror(${new URL(v.url).hostname}): ${e.message}`); }
      continue;
    }
    for (const p of providerList(countryCode)) {
      if (tried >= maxAttempts) break outer;
      try {
        const got = await p.run(v.url);
        tried++;
        if (consider(p.name, v.url, got)) break outer;
        attempts.push(`${p.name}(${new URL(v.url).hostname}): returned a login wall or too little text`);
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
