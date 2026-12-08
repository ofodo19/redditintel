const express = require('express');
const router = express.Router();

// Mounted under /api/platforms by ../server.js (after its API-key check). Only the small
// JSON body of POST /expand needs parsing here.
router.use(express.json({ limit: '100kb' }));

const { PLATFORMS, COUNTRIES } = require('./config');
const { parseFilters } = require('./queryParser');
const craigslistScrape = require('./providers/craigslist-scrape');
const serper = require('./providers/serper-multi');
const fetchChain = require('./providers/fetchChain');
const xLight = require('./providers/x-light');
const blueskyLight = require('./providers/bluesky-light');
const mastodonLight = require('./providers/mastodon-light');
const lemmyLight = require('./providers/lemmy-light');
const fxtwitter = require('./providers/fxtwitter');
const socialExpand = require('./providers/social-expand');
const instagramLight = require('./providers/instagram-light');
const threadsLight = require('./providers/threads-light');
const facebookLight = require('./providers/facebook-light');
const linkedinLight = require('./providers/linkedin-light');
const quota = require('./quota');
const scrapecreators = require('./providers/scrapecreators-multi');
const hasdata = require('./providers/hasdata-multi');
const extract = require('./extract');

// ---- helpers ----

function minutesAgoFromUnix(sec) {
  return Math.max(0, Math.round((Date.now() / 1000 - sec) / 60));
}

function parseRelativeDate(str) {
  if (!str) return null;
  const s = str.toLowerCase().trim();
  const rel = s.match(/(\d+)\s*(minute|hour|day|week|month|year)s?\s*ago/);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const unit = rel[2];
    const mult = { minute: 1, hour: 60, day: 1440, week: 10080, month: 43200, year: 525600 }[unit];
    return n * mult;
  }
  const parsed = Date.parse(str);
  if (!isNaN(parsed)) return Math.max(0, Math.round((Date.now() - parsed) / 60000));
  return null;
}

function timeRangeMaxMinutes(rangeId) {
  return { all: null, '1h': 60, '1d': 1440, '1w': 10080, '1m': 43200 }[rangeId] ?? null;
}

function withinTimeRange(minsAgo, rangeId) {
  const max = timeRangeMaxMinutes(rangeId);
  if (max === null) return true;
  if (minsAgo === null) return false;
  return minsAgo <= max;
}

function withinTimeRangeTrusted(minsAgo, rangeId) {
  if (minsAgo === null) return true;
  return withinTimeRange(minsAgo, rangeId);
}

function passesIgnore(parsed, text) {
  const t = String(text || '').toLowerCase();
  return !parsed.ignore.some(term => t.includes(term));
}

// ---- platform result builders ----

async function getCraigslistResults(parsed, searchString, countryList, timeRange, notes) {
  const cities = [...new Set(countryList.flatMap(cKey => (COUNTRIES[cKey] && COUNTRIES[cKey].craigslistCities) || []))];
  const query = parsed.craigslistString || searchString || parsed.positiveWords.join(' ') || 'research study';

  if (cities.length > 0) {
    try {
      const items = await craigslistScrape.searchCraigslist(cities, query, { limit: 25 });
      const results = items
        .filter(it => passesIgnore(parsed, `${it.title} ${it.description}`))
        .map((it, i) => {
          const minsAgo = it.createdUtc ? Math.max(0, Math.floor((Date.now() / 1000 - it.createdUtc) / 60)) : null;
          const cKey = Object.keys(COUNTRIES).find(k => (COUNTRIES[k].craigslistCities || []).includes(it.city)) || null;
          return {
            id: `craigslist_${i}_${Buffer.from(it.link).toString('base64').slice(0, 8)}`,
            platform: 'craigslist',
            country: cKey,
            title: it.title,
            snippet: it.description,
            source: `${it.city}.craigslist.org`,
            url: it.link,
            minsAgo,
            discovery: false,
          };
        })
        .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange));
      notes.push(`Craigslist: RSS returned ${items.length} listing(s) from ${cities.join(', ')}; ${results.length} kept after the time range and Ignore list`);
      return { results, errors: [] };
    } catch (scrapeErr) {
      console.error('Craigslist RSS search failed, falling back to Serper:', scrapeErr.message);
    }
  }

  notes.push('Craigslist: RSS search failed, used Google search instead');
  return getSearchBackedResults('craigslist', parsed, searchString, countryList, timeRange, notes);
}

async function getSearchBackedResults(platformId, parsed, searchString, countries, timeRange, notes) {
  const results = [];
  const errors = [];
  const plat = PLATFORMS[platformId];

  for (const cKey of countries) {
    const country = COUNTRIES[cKey];
    try {
      let raw;
      if (platformId === 'web') raw = await serper.generalWeb(searchString, country, timeRange);
      else if (platformId === 'university') raw = await serper.universityResearch(searchString, country, timeRange);
      else raw = await serper.platformDiscovery(searchString, plat.searchDomain, country, timeRange);

      if (raw.note) notes.push(`${plat.name} (${country ? country.name : cKey}): ${raw.note}`);
      const before = results.length;
      raw.forEach((r, i) => {
        const text = `${r.title} ${r.snippet}`;
        if (!passesIgnore(parsed, text)) return;
        const minsAgo = parseRelativeDate(r.date);
        if (!withinTimeRangeTrusted(minsAgo, timeRange)) return;
        results.push({
          id: `${platformId}_${cKey}_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
          platform: platformId,
          country: cKey,
          title: r.title,
          snippet: r.snippet,
          source: new URL(r.url).hostname,
          url: r.url,
          minsAgo,
          real: true,
        });
      });
      notes.push(`${plat.name} (${country ? country.name : cKey}): search returned ${raw.length} result(s), ${results.length - before} kept`);
    } catch (e) {
      errors.push(`${plat.name} (${country ? country.name : cKey}): ${e.message}`);
    }
  }
  return { results, errors };
}

async function getLauncherDiscovery(platformId, parsed, searchString, countries, timeRange, notes) {
  const plat = PLATFORMS[platformId];
  const firstCountry = countries[0] ? COUNTRIES[countries[0]] : null;
  try {
    const raw = await serper.platformDiscovery(searchString, plat.searchDomain, firstCountry, timeRange);
    if (raw.note) notes.push(`${plat.name}: ${raw.note}`);
    const kept = raw
      .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
      .map((r, i) => {
        const minsAgo = parseRelativeDate(r.date);
        return {
          id: `${platformId}_disc_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
          platform: platformId,
          country: null,
          title: r.title,
          snippet: r.snippet,
          source: new URL(r.url).hostname,
          url: r.url,
          minsAgo,
          real: true,
          discovery: true,
        };
      })
      .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange));
    notes.push(`${plat.name}: Google (site:${String(plat.searchDomain).split('|').join(' OR site:')}) returned ${raw.length} result(s), ${kept.length} kept`);
    return kept;
  } catch (e) {
    return { error: `${plat.name} discovery: ${e.message}` };
  }
}

// Shared mapper for the open-API sources (Bluesky, Mastodon, Lemmy).
function mapOpenApiResults(platformId, prefix, raw, parsed, timeRange, fallbackSource) {
  return raw
    .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
    .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange))
    .map((r, i) => ({
      id: `${prefix}_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
      platform: platformId,
      country: null,
      title: r.title,
      snippet: r.snippet,
      source: r.source && !/-light$/.test(r.source) ? r.source : fallbackSource,
      url: r.url,
      minsAgo: r.minsAgo,
      real: true,
      discovery: false,
      stats: r.stats || null,
    }));
}

const X_MIN_BEFORE_NITTER = parseInt(process.env.X_MIN_RESULTS_BEFORE_NITTER || '3', 10);

// X / Twitter: (1) Google finds the post links, (2) FxTwitter fills in the real text, time and
// engagement for each post, (3) Nitter mirrors are tried only when too few posts were found.
async function getXResults(parsed, searchString, lightQuery, countryList, timeRange, notes) {
  const plat = PLATFORMS.x;
  const firstCountry = countryList[0] ? COUNTRIES[countryList[0]] : null;
  const errors = [];
  let items = [];

  try {
    const raw = await serper.platformDiscovery(searchString, plat.searchDomain, firstCountry, timeRange);
    if (raw.note) notes.push(`X / Twitter: ${raw.note}`);
    items = raw.map(r => ({
      url: r.url, title: r.title, snippet: r.snippet, minsAgo: parseRelativeDate(r.date),
      enriched: false, stats: null,
    }));
    notes.push(`X / Twitter: Google (site:${plat.searchDomain}) returned ${raw.length} result(s)`);
  } catch (e) {
    errors.push(`X / Twitter discovery: ${e.message}`);
  }

  if (items.length) {
    const { tried, enriched } = await fxtwitter.enrichMany(items, { max: 10 });
    if (tried) notes.push(`X / Twitter: FxTwitter filled in ${enriched} of ${tried} post(s)${fxtwitter.isBlocked() ? ' (rate-limited, paused 5 min)' : ''}`);
  }

  const keep = (r) => passesIgnore(parsed, `${r.title} ${r.snippet}`) && withinTimeRangeTrusted(r.minsAgo, timeRange);
  items = items.filter(keep);

  if (items.length < X_MIN_BEFORE_NITTER) {
    try {
      const nit = await xLight.searchXLight(lightQuery, { limit: 12 });
      const have = new Set(items.map(r => r.url));
      const added = nit.filter(r => !have.has(r.url)).map(r => ({
        url: r.url, title: r.title, snippet: r.snippet, minsAgo: r.minsAgo, enriched: false, stats: null, viaNitter: true,
      })).filter(keep);
      items.push(...added);
      notes.push(`X / Twitter: only ${items.length - added.length} from Google, tried Nitter mirrors: ${nit.length} raw, ${added.length} added`);
    } catch (e) {
      notes.push(`X / Twitter: Nitter fallback failed: ${e.message}`);
    }
  }

  const results = items.map((r, i) => ({
    id: `x_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
    platform: 'x',
    country: null,
    title: r.title,
    snippet: r.snippet,
    source: 'x.com',
    url: r.url,
    minsAgo: r.minsAgo,
    real: true,
    discovery: !r.enriched && !r.viaNitter,
    stats: r.stats || null,
  }));
  return { results, errors };
}

function buildLauncherUrl(platformId, searchString, country) {
  const q = encodeURIComponent(searchString || '');
  switch (platformId) {
    case 'x': return `https://twitter.com/search?q=${q}&src=typed_query&f=live`;
    case 'linkedin': return `https://www.linkedin.com/search/results/content/?keywords=${q}`;
    case 'facebook': return `https://www.facebook.com/search/posts/?q=${q}`;
    case 'instagram': return `https://www.instagram.com/explore/search/keyword/?q=${q}`;
    case 'threads': return `https://www.threads.com/search?q=${q}&serp_type=default`;
    case 'bluesky': return `https://bsky.app/search?q=${q}`;
    case 'mastodon': return `https://mastodon.social/search?q=${q}`;
    case 'lemmy': return `https://lemmy.world/search?q=${q}&type=Posts&sort=New`;
    case 'craigslist': {
      const city = (country && country.craigslistCities && country.craigslistCities[0]) || 'newyork';
      return `https://${city}.craigslist.org/search/gigs?query=${q}`;
    }
    default: return `https://www.google.com/search?q=${q}`;
  }
}

function sortResults(results, sort, parsed) {
  if (sort === 'newest') {
    results.sort((a, b) => (a.minsAgo ?? Infinity) - (b.minsAgo ?? Infinity));
  } else {
    const score = (r) => {
      const text = `${r.title} ${r.snippet || ''}`.toLowerCase();
      const hits = parsed.positiveWords.filter(w => text.includes(w)).length;
      return hits * 1000 - (r.minsAgo ?? 999999) * 0.001;
    };
    results.sort((a, b) => score(b) - score(a));
  }
  return results;
}

async function runSearchPass(platformList, parsed, searchString, countryList, timeRange, sort) {
  let allResults = [];
  const errors = [];
  const launcherLinks = {};
  const notes = [];
  const perPlatformCount = {};

  // Light scrapers must NOT receive Google-style "-ignore" terms.
  const lightQuery = (parsed.positiveWords && parsed.positiveWords.length)
    ? parsed.positiveWords.join(' ')
    : (searchString || '').replace(/(^|\s)-"[^"]+"/g, ' ').replace(/(^|\s)-\S+/g, ' ').replace(/\s+/g, ' ').trim();

  await Promise.all(platformList.map(async (platformId) => {
    const plat = PLATFORMS[platformId];
    if (!plat) return;
    const before = allResults.length;

    if (plat.mode === 'search') {
      const { results, errors: errs } = await getSearchBackedResults(platformId, parsed, searchString, countryList, timeRange, notes);
      allResults.push(...results);
      errors.push(...errs);
    }

    if (plat.mode === 'search+fetch') {
      if (platformId === 'craigslist') {
        const { results, errors: errs } = await getCraigslistResults(parsed, searchString, countryList, timeRange, notes);
        allResults.push(...results);
        errors.push(...errs);
        countryList.forEach(cKey => {
          launcherLinks[`craigslist_${cKey}`] = buildLauncherUrl('craigslist', searchString, COUNTRIES[cKey]);
        });
      } else if (platformId === 'mastodon') {
        try {
          const raw = await mastodonLight.searchMastodon(lightQuery, { limit: 30, sinceMinutes: timeRangeMaxMinutes(timeRange) });
          const kept = mapOpenApiResults('mastodon', 'masto', raw, parsed, timeRange, 'mastodon');
          allResults.push(...kept);
          notes.push(`Mastodon: ${raw.length} matched, ${kept.length} kept [${raw.note || ''}]`);
        } catch (e) {
          notes.push(`Mastodon failed: ${e.message}`);
        }
        if (!allResults.some(r => r.platform === 'mastodon')) {
          const disc = await getLauncherDiscovery('mastodon', parsed, searchString, countryList, timeRange, notes);
          if (Array.isArray(disc)) allResults.push(...disc);
          else if (disc && disc.error) errors.push(disc.error);
        }
        launcherLinks.mastodon = buildLauncherUrl('mastodon', searchString, null);
      } else if (platformId === 'lemmy') {
        try {
          const raw = await lemmyLight.searchLemmy(lightQuery, { limit: 30, sinceMinutes: timeRangeMaxMinutes(timeRange) });
          const kept = mapOpenApiResults('lemmy', 'lemmy', raw, parsed, timeRange, 'lemmy');
          allResults.push(...kept);
          notes.push(`Lemmy: ${raw.length} matched, ${kept.length} kept [${raw.note || ''}]`);
        } catch (e) {
          notes.push(`Lemmy failed: ${e.message}`);
        }
        if (!allResults.some(r => r.platform === 'lemmy')) {
          const disc = await getLauncherDiscovery('lemmy', parsed, searchString, countryList, timeRange, notes);
          if (Array.isArray(disc)) allResults.push(...disc);
          else if (disc && disc.error) errors.push(disc.error);
        }
        launcherLinks.lemmy = buildLauncherUrl('lemmy', searchString, null);
      } else if (platformId === 'bluesky') {
        try {
          const raw = await blueskyLight.searchBluesky(lightQuery, { limit: 30, sinceMinutes: timeRangeMaxMinutes(timeRange) });
          const kept = mapOpenApiResults('bluesky', 'bluesky', raw, parsed, timeRange, 'bsky.app')
            .map(r => ({ ...r, source: 'bsky.app' }));
          allResults.push(...kept);
          notes.push(`Bluesky: public API returned ${raw.length}, ${kept.length} kept${raw.note ? ' (' + raw.note + ')' : ''}`);
        } catch (e) {
          notes.push(`Bluesky public API failed: ${e.message}`);
        }
        if (!allResults.some(r => r.platform === 'bluesky')) {
          const disc = await getLauncherDiscovery('bluesky', parsed, searchString, countryList, timeRange, notes);
          if (Array.isArray(disc)) allResults.push(...disc);
          else if (disc && disc.error) errors.push(disc.error);
        }
        launcherLinks.bluesky = buildLauncherUrl('bluesky', searchString, COUNTRIES[countryList[0]]);
      }
    }

    if (plat.mode === 'launcher+search') {
      if (platformId === 'x') {
        const xr = await getXResults(parsed, searchString, lightQuery, countryList, timeRange, notes);
        allResults.push(...xr.results);
        errors.push(...xr.errors);
        launcherLinks.x = buildLauncherUrl('x', searchString, COUNTRIES[countryList[0]]);
        perPlatformCount.x = allResults.length - before;
        return;
      }

      if (platformId === 'instagram') {
        try {
          const light = await instagramLight.searchInstagramLight(lightQuery, { limit: 12 });
          const kept = light
            .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
            .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange))
            .map((r, i) => ({
              id: `ig_light_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
              platform: 'instagram',
              country: null,
              title: r.title,
              snippet: r.snippet,
              source: 'instagram.com',
              url: r.url,
              minsAgo: r.minsAgo,
              real: true,
              discovery: false,
            }));
          allResults.push(...kept);
          notes.push(`Instagram light: ${light.length} raw, ${kept.length} kept`);
        } catch (e) {
          notes.push(`Instagram light failed: ${e.message}`);
        }
      }

      if (platformId === 'threads') {
        try {
          let light = [];
          try { light = await threadsLight.searchThreadsLight(lightQuery, { limit: 12 }); }
          catch (e) { notes.push(`Threads light viewer failed: ${e.message}`); }
          if (!light.length && scrapecreators.isConfigured() && process.env.THREADS_USE_SCRAPECREATORS !== 'false') {
            try {
              light = (await scrapecreators.threadsSearch(lightQuery)).slice(0, 12);
              notes.push(`Threads: ScrapeCreators returned ${light.length}`);
            } catch (e) { notes.push(`Threads ScrapeCreators failed: ${e.message}`); }
          }
          const kept = light
            .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
            .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange))
            .map((r, i) => ({
              id: `threads_light_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
              platform: 'threads',
              country: null,
              title: r.title,
              snippet: r.snippet,
              source: 'threads.com',
              url: r.url,
              minsAgo: r.minsAgo,
              real: true,
              discovery: false,
            }));
          allResults.push(...kept);
          notes.push(`Threads light: ${light.length} raw, ${kept.length} kept`);
        } catch (e) {
          notes.push(`Threads light failed: ${e.message}`);
        }
      }

      if (platformId === 'facebook') {
        try {
          const light = await facebookLight.searchFacebookLight(lightQuery, { limit: 12 });
          const kept = light
            .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
            .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange))
            .map((r, i) => ({
              id: `fb_light_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
              platform: 'facebook',
              country: null,
              title: r.title,
              snippet: r.snippet,
              source: 'facebook.com',
              url: r.url,
              minsAgo: r.minsAgo,
              real: true,
              discovery: false,
            }));
          allResults.push(...kept);
          notes.push(`Facebook light: ${light.length} raw, ${kept.length} kept`);
        } catch (e) {
          notes.push(`Facebook light failed: ${e.message}`);
        }
      }

      if (platformId === 'linkedin') {
        try {
          const light = await linkedinLight.searchLinkedInLight(lightQuery, { limit: 12 });
          const kept = light
            .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
            .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange))
            .map((r, i) => ({
              id: `li_light_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
              platform: 'linkedin',
              country: null,
              title: r.title,
              snippet: r.snippet,
              source: 'linkedin.com',
              url: r.url,
              minsAgo: r.minsAgo,
              real: true,
              discovery: false,
            }));
          allResults.push(...kept);
          notes.push(`LinkedIn light: ${light.length} raw, ${kept.length} kept`);
        } catch (e) {
          notes.push(`LinkedIn light failed: ${e.message}`);
        }
      }

      const disc = await getLauncherDiscovery(platformId, parsed, searchString, countryList, timeRange, notes);
      if (Array.isArray(disc)) allResults.push(...disc);
      else if (disc && disc.error) errors.push(disc.error);
      launcherLinks[platformId] = buildLauncherUrl(platformId, searchString, COUNTRIES[countryList[0]]);
    }

    perPlatformCount[platformId] = allResults.length - before;
  }));

  allResults = allResults.filter(r => r.country === null || countryList.includes(r.country));
  sortResults(allResults, sort, parsed);
  return { results: allResults, errors, launcherLinks, perPlatformCount, notes };
}

router.get('/search', async (req, res) => {
  const { query = '', must = '', any = '', ignore = '', platforms = '', countries = '', timeRange = 'all', sort = 'relevance' } = req.query;
  const platformList = platforms ? platforms.split(',').filter(Boolean) : [];
  const countryList = countries ? countries.split(',').filter(Boolean) : [];

  if (platformList.length === 0 || countryList.length === 0) {
    return res.json({ results: [], errors: [], meta: { note: 'Select at least one platform and one country.' } });
  }

  const parsed = parseFilters({ query, must, any, ignore });
  if (parsed.isEmpty) {
    return res.status(400).json({ error: 'Enter a query or an Advanced filter first.' });
  }

  const { results, errors, launcherLinks, notes } = await runSearchPass(platformList, parsed, parsed.searchString, countryList, timeRange, sort);

  res.json({
    results,
    errors,
    launcherLinks,
    meta: { searchString: parsed.searchString, notes, quota: quota.summary() },
  });
});

function mergeLinks(structured, text, exclude) {
  const seen = new Set(); const out = [];
  const add = (url, label) => {
    if (!url || url === exclude || seen.has(url)) return;
    seen.add(url); out.push({ url, label: label || '' });
  };
  (structured || []).forEach(l => add(l.url, l.label));
  extract.findUrls(text).forEach(u => add(u, ''));
  return out;
}

function mergeEmails(structured, text) {
  const seen = new Set(); const out = [];
  [...(structured || []), ...extract.findEmails(text)].forEach(e => {
    const k = String(e).toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(e); }
  });
  return out;
}

function pullStats(text) {
  const stats = {}; let m;
  if ((m = text.match(/All reactions:\s*([\d.,KkMm]+)/i))) stats.reactions = m[1];
  else if ((m = text.match(/\b([\d.,]+[KkMm]?)\s*(?:reactions?|likes?)/i))) stats.reactions = m[1];
  if ((m = text.match(/\b([\d.,]+[KkMm]?)\s*comments?/i))) stats.comments = m[1];
  if ((m = text.match(/\b([\d.,]+[KkMm]?)\s*shares?/i))) stats.shares = m[1];
  if ((m = text.match(/\b([\d.,]+[KkMm]?)\s*(?:points?|upvotes?)/i))) stats.points = m[1];
  if ((m = text.match(/\$?([\d.,]+)\s*(?:USD|CAD|AUD|GBP|EUR)?/i))) stats.price = m[0];
  return Object.keys(stats).length ? stats : null;
}

router.post('/expand', async (req, res) => {
  const { url, platform, country } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url required' });

  try {
    let result;
    if (platform === 'craigslist' || craigslistScrape.isCraigslistUrl(url)) {
      const posting = await craigslistScrape.fetchPosting(url);
      result = {
        provider: 'craigslist',
        title: posting.title,
        author: null,
        date: posting.postedIso,
        siteName: 'Craigslist',
        text: posting.body,
        links: posting.links || [],
        emails: posting.emails || [],
        walled: false,
        source: posting.url,
        sourceUrl: posting.url,
        stats: posting.price || posting.location ? { price: posting.price, location: posting.location } : null,
      };
    } else {
      // Sources with a real API (X via FxTwitter, Bluesky, Mastodon, Lemmy) open without any scraping proxy.
      let social = null;
      try {
        social = await socialExpand.expandSocial(url, platform);
      } catch (e) {
        console.error('[expand social]', e.message);
      }
      result = social || await fetchChain.fetchPage(url, country);
    }

    const text = result.text || '';
    const links = mergeLinks(result.links, text, url);
    const emails = mergeEmails(result.emails, text);
    const stats = result.stats || pullStats(text);

    res.json({
      title: result.title,
      author: result.author,
      date: result.date,
      siteName: result.siteName,
      text,
      links,
      emails,
      walled: !!result.walled,
      source: result.source || result.provider,
      sourceUrl: result.sourceUrl || url,
      stats,
      commentsText: result.commentsText || null,
      commentsCount: result.commentsCount || null,
    });
  } catch (e) {
    console.error('[expand]', e.message);
    res.status(502).json({ error: e.message || 'expand failed' });
  }
});

// Author's recent posts (Bluesky): GET /api/platforms/author?handle=someone.bsky.social
router.get('/author', async (req, res) => {
  const handle = String(req.query.handle || '').replace(/^@/, '').trim();
  if (!handle) return res.status(400).json({ error: 'handle required' });
  try {
    const posts = await blueskyLight.getAuthorFeed(handle, { limit: Math.min(50, parseInt(req.query.limit, 10) || 20) });
    res.json({ handle, posts });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Quick self-test of the open-API sources: GET /api/platforms/health
router.get('/health', async (req, res) => {
  const timed = async (fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      return { ok: true, ms: Date.now() - t0, detail };
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, detail: e.message };
    }
  };
  const [bsky, masto, lem, fx] = await Promise.all([
    timed(async () => { const r = await blueskyLight.searchBluesky('news', { limit: 3 }); return `${r.length} post(s)`; }),
    timed(async () => { const r = await mastodonLight.searchMastodon('news', { limit: 5 }); return `${r.length} post(s) [${r.note}]`; }),
    timed(async () => { const r = await lemmyLight.searchLemmy('news', { limit: 5 }); return `${r.length} post(s) [${r.note}]`; }),
    timed(async () => { const t = await fxtwitter.fetchStatus('jack', '20'); if (!t) throw new Error('no data'); return `ok: ${t.title}`; }),
  ]);
  const nitter = req.query.nitter === '1'
    ? await timed(async () => { const r = await xLight.searchXLightRaw('news', { limit: 3 }); return `${r.length} tweet(s)`; })
    : { ok: null, detail: 'add ?nitter=1 to test the mirrors live' };
  res.json({
    bluesky: bsky, mastodon: masto, lemmy: lem, fxtwitter: fx,
    nitter: { ...nitter, mirrors: xLight.poolStatus() },
  });
});

// One-shot self-test for the two paid providers: shows status, what came back and which top-level
// keys the response has, so mapper problems are visible. Costs about 2 ScrapeCreators credits and
// 1-5 HasData credits per run. Add ?sc=0 or ?hd=0 to skip one of them.
router.get('/providers-test', async (req, res) => {
  const out = {};
  const t0 = () => Date.now();
  if (req.query.hd !== '0') {
    const t = t0();
    if (!hasdata.isConfigured()) out.hasdata = { ok: false, error: 'not configured' };
    else {
      try {
        const url = 'https://www.reddit.com/search.json?q=test&limit=3&raw_json=1';
        const a = await hasdata.fetchRaw(url, { render: false });
        let j = null; try { j = JSON.parse(a.html); } catch (_) {}
        out.hasdata = { ok: !!(j && j.data), ms: Date.now() - t, redditJsonPosts: j && j.data ? j.data.children.length : 0, head: a.html.slice(0, 160) };
      } catch (e) { out.hasdata = { ok: false, ms: Date.now() - t, error: e.message }; }
    }
  }
  if (req.query.sc !== '0') {
    const t = t0();
    if (!scrapecreators.isConfigured()) out.scrapecreators = { ok: false, error: 'not configured' };
    else {
      try {
        const raw = await scrapecreators.get('/v1/reddit/search', { query: 'test' });
        const mapped = await scrapecreators.redditSearch('test').catch((e) => ({ error: e.message }));
        out.scrapecreators = {
          ok: !mapped.error, ms: Date.now() - t,
          topLevelKeys: Object.keys(raw || {}), mappedPosts: mapped.posts ? mapped.posts.length : 0,
          firstMapped: mapped.posts ? mapped.posts[0] : undefined, mapError: mapped.error,
        };
      } catch (e) { out.scrapecreators = { ok: false, ms: Date.now() - t, error: e.message }; }
    }
  }
  res.json(out);
});

router.get('/quota', (req, res) => {
  res.json(quota.summary());
});

module.exports = router;
