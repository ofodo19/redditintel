const express = require('express');
const router = express.Router();

// Mounted under /api/platforms by ../server.js (after its API-key check). Only the small
// JSON body of POST /expand needs parsing here.
router.use(express.json({ limit: '100kb' }));

const { PLATFORMS, COUNTRIES } = require('./config');
const { parseQuery, matchesQuery, toSearchString } = require('./queryParser');
const craigslistScrape = require('./providers/craigslist-scrape');
const serper = require('./providers/serper-multi');
const fetchChain = require('./providers/fetchChain');
const quota = require('./quota');

// ---- helpers ----

function minutesAgoFromUnix(sec) {
  return Math.max(0, Math.round((Date.now() / 1000 - sec) / 60));
}

// Best-effort parse of Google SERP's relative date strings ("3 days ago", "2 hours ago",
// "Jun 4, 2026"). Returns minutes-ago, or null if we genuinely can't tell — we do NOT
// fabricate a timestamp for real data; unknown stays unknown.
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
  if (max === null) return true;          // "all time" — no filter
  if (minsAgo === null) return false;      // unknown date + a specific range requested -> exclude, don't guess
  return minsAgo <= max;
}

// ---- platform result builders ----

async function getCraigslistResults(parsed, searchString, countryList, timeRange) {
  const cities = [...new Set(countryList.flatMap(cKey => (COUNTRIES[cKey] && COUNTRIES[cKey].craigslistCities) || []))];
  const query = searchString || parsed.positiveWords.join(' OR ') || 'research study';

  // Primary: Craigslist's own RSS feeds — real, sanctioned, structurally clean by construction
  // (an RSS <item> can't contain sidebar/nav bleed-in the way a scraped HTML page could).
  if (cities.length > 0) {
    try {
      const items = await craigslistScrape.searchCraigslist(cities, query, { limit: 25 });
      const results = items
        .filter(it => matchesQuery(parsed, `${it.title} ${it.description}`))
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
        .filter(r => withinTimeRange(r.minsAgo, timeRange));
      return { results, errors: [] };
    } catch (scrapeErr) {
      console.error('Craigslist RSS search failed, falling back to Serper:', scrapeErr.message);
    }
  }

  // Fallback: Serper-based discovery (site:craigslist.org) — only reached if the RSS approach
  // above threw, or no country in the current selection has any mapped Craigslist cities.
  return getSearchBackedResults('craigslist', parsed, searchString, countryList, timeRange);
}

async function getSearchBackedResults(platformId, parsed, searchString, countries, timeRange) {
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

      raw.forEach((r, i) => {
        const text = `${r.title} ${r.snippet}`;
        if (!matchesQuery(parsed, text)) return;
        const minsAgo = parseRelativeDate(r.date);
        if (!withinTimeRange(minsAgo, timeRange)) return;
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
    } catch (e) {
      errors.push(`${plat.name} (${country ? country.name : cKey}): ${e.message}`);
    }
  }
  return { results, errors };
}

// One discovery call per platform (not per country) for launcher-only platforms, to conserve budget
async function getLauncherDiscovery(platformId, parsed, searchString, countries, timeRange) {
  const plat = PLATFORMS[platformId];
  const firstCountry = countries[0] ? COUNTRIES[countries[0]] : null;
  try {
    const raw = await serper.platformDiscovery(searchString, plat.searchDomain, firstCountry, timeRange);
    return raw
      .filter(r => matchesQuery(parsed, `${r.title} ${r.snippet}`))
      .map((r, i) => {
        const minsAgo = parseRelativeDate(r.date);
        return {
          id: `${platformId}_disc_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
          platform: platformId,
          country: null, // discovery snippet, not reliably tied to one selected country
          title: r.title,
          snippet: r.snippet,
          source: new URL(r.url).hostname,
          url: r.url,
          minsAgo,
          real: true,
          discovery: true, // this is a Google-side snippet ABOUT the platform, not a direct API result
        };
      })
      .filter(r => withinTimeRange(r.minsAgo, timeRange));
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
    case 'craigslist': {
      const city = (country && country.craigslistCities && country.craigslistCities[0]) || 'newyork';
      return `https://${city}.craigslist.org/search/gigs?query=${q}`;
    }
    default: return `https://www.google.com/search?q=${q}`;
  }
}

// ---- routes ----

// Runs one complete search pass across all selected platforms and returns collected results,
// errors, and launcher links. Pulled out into its own function so the route handler below can
// run it twice — once normally, once as an automatic fallback — without duplicating the platform
// dispatch logic.
// Sorts results by the chosen mode.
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
  const perPlatformCount = {}; // platformId -> how many results THIS pass found for it

  await Promise.all(platformList.map(async (platformId) => {
    const plat = PLATFORMS[platformId];
    if (!plat) return;
    const before = allResults.length;

    if (plat.mode === 'search') {
      const { results, errors: errs } = await getSearchBackedResults(platformId, parsed, searchString, countryList, timeRange);
      allResults.push(...results);
      errors.push(...errs);
    }

    if (plat.mode === 'search+fetch') {
      // craigslist: real RSS-based search first (see craigslist-scrape.js), falls back to
      // Serper discovery only if that fails. Full posting content still only fetched on /expand.
      const { results, errors: errs } = await getCraigslistResults(parsed, searchString, countryList, timeRange);
      allResults.push(...results);
      errors.push(...errs);
      countryList.forEach(cKey => {
        launcherLinks[`craigslist_${cKey}`] = buildLauncherUrl('craigslist', searchString, COUNTRIES[cKey]);
      });
    }

    if (plat.mode === 'launcher+search') {
      const disc = await getLauncherDiscovery(platformId, parsed, searchString, countryList, timeRange);
      if (Array.isArray(disc)) allResults.push(...disc);
      else if (disc && disc.error) errors.push(disc.error);
      launcherLinks[platformId] = buildLauncherUrl(platformId, searchString, COUNTRIES[countryList[0]]);
    }

    perPlatformCount[platformId] = allResults.length - before;
  }));

  // country filter (skip null-country results, e.g. discovery snippets — always shown)
  allResults = allResults.filter(r => r.country === null || countryList.includes(r.country));

  sortResults(allResults, sort, parsed);

  return { results: allResults, errors, launcherLinks, perPlatformCount };
}

router.get('/search', async (req, res) => {
  const { query = '', platforms = '', countries = '', timeRange = 'all', sort = 'relevance', matchMode = 'phrase' } = req.query;
  const platformList = platforms ? platforms.split(',').filter(Boolean) : [];
  const countryList = countries ? countries.split(',').filter(Boolean) : [];

  if (platformList.length === 0 || countryList.length === 0) {
    return res.json({ results: [], errors: [], meta: { note: 'Select at least one platform and one country.' } });
  }

  const wantsExactPhrase = matchMode !== 'logic' && query.trim().includes(' ');
  const parsed = parseQuery(query, { exactPhrase: wantsExactPhrase });
  const searchString = toSearchString(parsed) || query.trim();

  const firstPass = await runSearchPass(platformList, parsed, searchString, countryList, timeRange, sort);
  let results = firstPass.results;
  let errors = firstPass.errors;
  let launcherLinks = firstPass.launcherLinks;

  // Automatic fallback — PER PLATFORM, not all-or-nothing. An exact phrase is a narrow ask, and
  // different platforms genuinely vary in whether they have a post using that literal wording.
  // The earlier version of this only re-ran everything when the WHOLE combined result set was
  // empty, which meant a platform like Reddit could silently return zero results forever while
  // Craigslist/General Web still found plenty — looking exactly like "that platform stopped working"
  // from the outside, when really it just needed its own, narrower fallback.
  let fallbackApplied = false;
  let fallbackPlatforms = [];
  if (wantsExactPhrase) {
    const emptyPlatforms = platformList.filter(pid => !firstPass.perPlatformCount[pid]);
    if (emptyPlatforms.length > 0) {
      const fallbackParsed = parseQuery(query, { exactPhrase: false });
      const fallbackSearchString = toSearchString(fallbackParsed) || query.trim();
      const fallbackPass = await runSearchPass(emptyPlatforms, fallbackParsed, fallbackSearchString, countryList, timeRange, sort);
      if (fallbackPass.results.length > 0) {
        results = [...results, ...fallbackPass.results];
        errors = [...errors, ...fallbackPass.errors];
        launcherLinks = { ...launcherLinks, ...fallbackPass.launcherLinks };
        fallbackApplied = true;
        fallbackPlatforms = emptyPlatforms.filter(pid => fallbackPass.perPlatformCount[pid]).map(pid => (PLATFORMS[pid] && PLATFORMS[pid].name) || pid);
        // Re-sort the merged set so fallback results interleave properly rather than just
        // getting appended at the end.
        sortResults(results, sort, parsed);
      }
    }
  }

  res.json({
    results,
    errors,
    launcherLinks,
    meta: {
      searchString, quota: quota.summary(),
      fallbackApplied,
      fallbackNote: fallbackApplied
        ? `No exact "${query.trim()}" matches on ${fallbackPlatforms.join(', ')} — showing broader results for each word from ${fallbackPlatforms.length === 1 ? 'it' : 'those'} instead.`
        : null,
    },
  });
});

// On-demand full content fetch — only called when the user clicks "expand" on a specific result.
// Pass the result's country so the fetch is geo-targeted (helps with geo-restricted content).
//
// The response shape is deliberately the same for every platform, so the frontend can render
// one consistent "beginner friendly" layout instead of a wall of raw scraped text:
//   text          — just the actual post/article content, no comments, no chrome
//   stats         — best-effort engagement numbers (points/comments/shares/reactions/price/location)
//   commentsText  — formatted discussion thread, or null if we don't have a clean one
//   commentsCount — number of comments, so the UI can show "Show 12 comments" even if
//                   commentsText itself is unavailable (e.g. generic scraped pages)

// Formats a craigslist-scrape.js fetchPosting() result into readable text, same purpose as
// the old Reddit formatter. Craigslist postings have no comments, so there's nothing to hide.
function formatCraigslistPosting(p) {
  return p.body || '(no posting text found)';
}

// Generic cleaner for pages fetched via the generic fetchChain (Facebook, X/Twitter, LinkedIn,
// general web, university, etc.) — platforms we have no structured scraper for. Raw scraped
// text from these tends to interleave the actual post/article with page chrome (nav, "Log In",
// author header) and engagement noise (reaction counts, "Like Comment Share", the comment
// thread itself). This is a best-effort heuristic, not a guarantee, but it makes the common
// case (a single social post) far more readable: real content only, engagement numbers pulled
// out as separate "stats" instead of being left inline, and the comment thread dropped rather
// than shown as an undifferentiated wall of text.
function cleanScrapedText(raw) {
  if (!raw) return { text: '', stats: {} };
  let text = raw.replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

  // Pull out engagement numbers before we start cutting, so we can still show them as chips.
  const stats = {};
  let m;
  if ((m = text.match(/All reactions:\s*(\d+)/i))) stats.reactions = m[1];
  else if ((m = text.match(/(\d+)\s*(?:Likes?|Reactions?)\b/i))) stats.reactions = m[1];
  if ((m = text.match(/(\d+)\s*Comments?\b/i))) stats.comments = m[1];
  if ((m = text.match(/(\d+)\s*(?:Shares?|Reposts?|Retweets?)\b/i))) stats.shares = m[1];

  // Cut everything from the first engagement/comment marker onward — that's where the real
  // content ends and the noise (reactions, "Like Comment Share", the comment thread) begins.
  // Require the marker to be reasonably far into the text so we don't nuke a genuinely short post.
  const cutRe = /All reactions:|Like\s+Comment\s+Share|Like\s+Comment\b|\bMost relevant\b|\bTop comments?\b|\d+\s+Repl(?:y|ies)\b/i;
  const cutMatch = text.match(cutRe);
  if (cutMatch && cutMatch.index > 30) {
    text = text.slice(0, cutMatch.index);
  }

  // Drop the header chrome that precedes the actual post text: page/author name, "Log In",
  // "'s Post", "Verified account", a relative timestamp, then a "Shared with Public"-style
  // visibility marker right before the real content starts.
  const headerRe = /^.*?Shared with Public\s*/i;
  if (headerRe.test(text)) {
    text = text.replace(headerRe, '');
  } else {
    text = text
      .replace(/^.*?\bFacebook\s+Log In\b/i, '')
      .replace(/^.*?'s Post\b/i, '')
      .replace(/\bVerified account\b/gi, '')
      .replace(/^.*?·\s*\d+\s*(?:h|hr|hrs|d|day|days|w|wk|m|min)\b\s*·\s*/i, '');
  }

  text = text
    .replace(/\bSee more\b/gi, ' ')
    .replace(/\bSee translation\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { text, stats };
}

router.post('/expand', async (req, res) => {
  const { url, country } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url required' });
  try {
    // Same idea for Craigslist: scoped extraction of just the posting's own fields, instead of
    // the generic chain stripping the whole page (nav, "also see" related postings, footer).
    if (craigslistScrape.isCraigslistUrl(url)) {
      try {
        const posting = await craigslistScrape.fetchPosting(url);
        return res.json({
          provider: 'craigslist-scrape',
          text: formatCraigslistPosting(posting),
          stats: { price: posting.price, location: posting.location },
          commentsText: null,
          commentsCount: 0,
          title: posting.title,
          fromCache: false,
          sourceUrl: url,
          countryCode: null,
        });
      } catch (clErr) {
        console.error('Craigslist direct posting fetch failed, falling back to generic fetch chain:', clErr.message);
        // fall through to the generic chain below
      }
    }
    const page = await fetchChain.fetchPage(url, country);
    const cleaned = cleanScrapedText(page.text);
    res.json({
      ...page,
      text: cleaned.text || page.text, // never leave the user with a blank panel if cleaning over-trims
      stats: cleaned.stats,
      commentsText: null, // no structured scraper for these platforms, so nothing clean to show
      commentsCount: cleaned.stats.comments ? Number(cleaned.stats.comments) : 0,
    });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

router.get('/quota', (req, res) => {
  res.json(quota.summary());
});

module.exports = router;
