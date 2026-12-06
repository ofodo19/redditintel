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
const instagramLight = require('./providers/instagram-light');
const threadsLight = require('./providers/threads-light');
const facebookLight = require('./providers/facebook-light');
const linkedinLight = require('./providers/linkedin-light');
const quota = require('./quota');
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

function buildLauncherUrl(platformId, searchString, country) {
  const q = encodeURIComponent(searchString || '');
  switch (platformId) {
    case 'x': return `https://twitter.com/search?q=${q}&src=typed_query&f=live`;
    case 'linkedin': return `https://www.linkedin.com/search/results/content/?keywords=${q}`;
    case 'facebook': return `https://www.facebook.com/search/posts/?q=${q}`;
    case 'instagram': return `https://www.instagram.com/explore/search/keyword/?q=${q}`;
    case 'threads': return `https://www.threads.com/search?q=${q}&serp_type=default`;
    case 'bluesky': return `https://bsky.app/search?q=${q}`;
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
      } else if (platformId === 'bluesky') {
        try {
          const raw = await blueskyLight.searchBluesky(lightQuery, { limit: 30, sinceMinutes: timeRangeMaxMinutes(timeRange) });
          const kept = raw
            .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
            .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange))
            .map((r, i) => ({
              id: `bluesky_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
              platform: 'bluesky',
              country: null,
              title: r.title,
              snippet: r.snippet,
              source: 'bsky.app',
              url: r.url,
              minsAgo: r.minsAgo,
              real: true,
              discovery: false,
            }));
          allResults.push(...kept);
          notes.push(`Bluesky: public API returned ${raw.length}, ${kept.length} kept`);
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
        try {
          const light = await xLight.searchXLight(lightQuery, { limit: 12 });
          const kept = light
            .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
            .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange))
            .map((r, i) => ({
              id: `x_light_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
              platform: 'x',
              country: null,
              title: r.title,
              snippet: r.snippet,
              source: 'x.com',
              url: r.url,
              minsAgo: r.minsAgo,
              real: true,
              discovery: false,
            }));
          allResults.push(...kept);
          notes.push(`X light scrape: ${light.length} raw, ${kept.length} kept`);
        } catch (e) {
          notes.push(`X light scrape failed: ${e.message}`);
        }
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
          const light = await threadsLight.searchThreadsLight(lightQuery, { limit: 12 });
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
      result = await fetchChain.fetchPage(url, country);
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

router.get('/quota', (req, res) => {
  res.json(quota.summary());
});

module.exports = router;
