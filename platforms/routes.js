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
const quota = require('./quota');
const extract = require('./extract');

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

// For Google-backed results the time range was already applied by the search itself (tbs=...),
// so a result with no date string is kept rather than discarded. Only a date we can read and
// that is clearly outside the range gets dropped.
function withinTimeRangeTrusted(minsAgo, rangeId) {
  if (minsAgo === null) return true;
  return withinTimeRange(minsAgo, rangeId);
}

// Google/Craigslist already matched the query against the full page. Re-checking every word
// against the short snippet threw away real hits, so only the Ignore list is re-checked here.
function passesIgnore(parsed, text) {
  const t = String(text || '').toLowerCase();
  return !parsed.ignore.some(term => t.includes(term));
}

// ---- platform result builders ----

async function getCraigslistResults(parsed, searchString, countryList, timeRange, notes) {
  const cities = [...new Set(countryList.flatMap(cKey => (COUNTRIES[cKey] && COUNTRIES[cKey].craigslistCities) || []))];
  const query = parsed.craigslistString || searchString || parsed.positiveWords.join(' ') || 'research study';

  // Primary: Craigslist's own RSS feeds — real, sanctioned, structurally clean by construction
  // (an RSS <item> can't contain sidebar/nav bleed-in the way a scraped HTML page could).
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

  // Fallback: Serper-based discovery (site:craigslist.org) — only reached if the RSS approach
  // above threw, or no country in the current selection has any mapped Craigslist cities.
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

// One discovery call per platform (not per country) for launcher-only platforms, to conserve budget
async function getLauncherDiscovery(platformId, parsed, searchString, countries, timeRange, notes) {
  const plat = PLATFORMS[platformId];
  const firstCountry = countries[0] ? COUNTRIES[countries[0]] : null;
  try {
    const raw = await serper.platformDiscovery(searchString, plat.searchDomain, firstCountry, timeRange);
    const kept = raw
      .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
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
      .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange));
    notes.push(`${plat.name}: Google (site:${plat.searchDomain}) returned ${raw.length} result(s), ${kept.length} kept`);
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
    case 'threads': return `https://www.threads.net/search?q=${q}&serp_type=default`;
    case 'bluesky': return `https://bsky.app/search?q=${q}`;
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
  const notes = [];
  const perPlatformCount = {}; // platformId -> how many results THIS pass found for it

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
        // Real RSS-based search first; falls back to Serper if that fails.
        const { results, errors: errs } = await getCraigslistResults(parsed, searchString, countryList, timeRange, notes);
        allResults.push(...results);
        errors.push(...errs);
        countryList.forEach(cKey => {
          launcherLinks[`craigslist_${cKey}`] = buildLauncherUrl('craigslist', searchString, COUNTRIES[cKey]);
        });
      } else if (platformId === 'bluesky') {
        try {
          const raw = await blueskyLight.searchBluesky(searchString, { limit: 15 });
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
        // Same safety net the other social platforms have: if the public API gave nothing,
        // fall back to Google discovery (site:bsky.app) so the toggle still returns entries.
        if (!allResults.some(r => r.platform === 'bluesky')) {
          const disc = await getLauncherDiscovery('bluesky', parsed, searchString, countryList, timeRange, notes);
          if (Array.isArray(disc)) allResults.push(...disc);
          else if (disc && disc.error) errors.push(disc.error);
        }
        launcherLinks.bluesky = buildLauncherUrl('bluesky', searchString, COUNTRIES[countryList[0]]);
      }
    }

    if (plat.mode === 'launcher+search') {
      // Light public scrapers first (real posts when available), then Serper discovery.
      if (platformId === 'x') {
        try {
          const light = await xLight.searchXLight(searchString, { limit: 12 });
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
          const light = await instagramLight.searchInstagramLight(searchString, { limit: 12 });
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
          const light = await threadsLight.searchThreadsLight(searchString, { limit: 12 });
          const kept = light
            .filter(r => passesIgnore(parsed, `${r.title} ${r.snippet}`))
            .filter(r => withinTimeRangeTrusted(r.minsAgo, timeRange))
            .map((r, i) => ({
              id: `threads_light_${i}_${Buffer.from(r.url).toString('base64').slice(0, 8)}`,
              platform: 'threads',
              country: null,
              title: r.title,
              snippet: r.snippet,
              source: 'threads.net',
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

      const disc = await getLauncherDiscovery(platformId, parsed, searchString, countryList, timeRange, notes);
      if (Array.isArray(disc)) allResults.push(...disc);
      else if (disc && disc.error) errors.push(disc.error);
      launcherLinks[platformId] = buildLauncherUrl(platformId, searchString, COUNTRIES[countryList[0]]);
    }

    perPlatformCount[platformId] = allResults.length - before;
  }));

  // country filter (skip null-country results, e.g. discovery snippets — always shown)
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

// Merge links/emails found by the structured extractor with any that appear as plain text in
// the post body, de-duplicated, so the UI's "Extracted links / emails" panels are complete.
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

// Engagement numbers, pulled out so they show as small chips instead of sitting inside the text.
function pullStats(text) {
  const stats = {}; let m;
  if ((m = text.match(/All reactions:\s*([\d.,KkMm]+)/i))) stats.reactions = m[1];
  else if ((m = text.match(/\b([\d.,]+[KkMm]?)\s*(?:Likes?|Reactions?)\b/i))) stats.reactions = m[1];
  if ((m = text.match(/\b([\d.,]+[KkMm]?)\s*Comments?\b/i))) stats.comments = m[1];
  if ((m = text.match(/\b([\d.,]+[KkMm]?)\s*(?:Shares?|Reposts?|Retweets?)\b/i))) stats.shares = m[1];
  return stats;
}

// On-demand full content fetch — only called when the user clicks a result title.
// Every platform returns the same shape so the UI can show one consistent "reader" layout:
//   title / author / date / siteName   header line (best effort)
//   text            the FULL post body as light-markdown (paragraphs, "## " headings, "• " bullets, "> " quotes)
//   links           [{url,label}]  every link found in the post
//   emails          [string]       every email address found in the post
//   stats           engagement / price / location chips
//   partial + note  set when the site blocked a full fetch and we fell back to the search excerpt
router.post('/expand', async (req, res) => {
  const { url, country, title: hintTitle, snippet: hintSnippet } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url required' });

  const respondFromSnippet = (why) => {
    const text = [hintSnippet || ''].join('').trim();
    if (!text) return false;
    res.json({
      partial: true,
      note: `${why} Showing the excerpt from the search result instead — use "View source" to read the full post on the site.`,
      title: hintTitle || '', author: '', date: '', siteName: '',
      text, stats: {}, links: mergeLinks([], text, url), emails: mergeEmails([], text),
      commentsText: null, commentsCount: 0, sourceUrl: url,
    });
    return true;
  };

  try {
    // Craigslist: scoped extraction of just the posting's own fields (no nav / "also see" / footer).
    if (craigslistScrape.isCraigslistUrl(url)) {
      try {
        const posting = await craigslistScrape.fetchPosting(url);
        const text = posting.body || '(no posting text found)';
        return res.json({
          title: posting.title, author: '', date: posting.postedIso || '', siteName: 'Craigslist',
          text,
          attrs: posting.attrs || [],
          stats: { price: posting.price, location: posting.location },
          links: mergeLinks(posting.links, text, url),
          emails: mergeEmails(posting.emails, text),
          commentsText: null, commentsCount: 0,
          fromCache: false, sourceUrl: url, countryCode: null,
        });
      } catch (clErr) {
        console.error('Craigslist direct posting fetch failed, falling back to generic fetch chain:', clErr.message);
      }
    }

    // Bluesky: bsky.app is a JavaScript app, so read the post (and replies) from the public API.
    const bsky = url.match(/^https?:\/\/bsky\.app\/profile\/([^/]+)\/post\/([A-Za-z0-9]+)/i);
    if (bsky) {
      try {
        const r = await fetch(
          `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?depth=1&parentHeight=0&uri=${encodeURIComponent(`at://${bsky[1]}/app.bsky.feed.post/${bsky[2]}`)}`,
          { headers: { Accept: 'application/json', 'User-Agent': 'signal-research-console/1.0' }, signal: AbortSignal.timeout(10000) }
        );
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = await r.json();
        const post = data && data.thread && data.thread.post;
        if (!post || !post.record) throw new Error('post not found');
        const text = String(post.record.text || '').trim();
        const replies = ((data.thread.replies) || []).filter(x => x && x.post && x.post.record).slice(0, 25);
        const commentsText = replies.length
          ? replies.map(x => `@${x.post.author.handle}: ${String(x.post.record.text || '').trim()}`).join('\n\n')
          : null;
        const linkFacets = [];
        ((post.record.facets) || []).forEach(f => (f.features || []).forEach(ft => { if (ft.uri) linkFacets.push({ url: ft.uri, label: '' }); }));
        const stats = {};
        if (post.likeCount != null) stats.reactions = String(post.likeCount);
        if (post.replyCount != null) stats.comments = String(post.replyCount);
        if (post.repostCount != null) stats.shares = String(post.repostCount);
        return res.json({
          title: `@${post.author.handle}`,
          author: post.author.displayName || post.author.handle,
          date: post.record.createdAt || post.indexedAt || '',
          siteName: 'Bluesky',
          text: text || '(no text)',
          stats,
          links: mergeLinks(linkFacets, text, url),
          emails: mergeEmails([], text),
          commentsText,
          commentsCount: post.replyCount || replies.length,
          fromCache: false, sourceUrl: url, countryCode: null,
        });
      } catch (bskyErr) {
        console.error('Bluesky post fetch failed, falling back to generic fetch chain:', bskyErr.message);
      }
    }

    const page = await fetchChain.fetchPage(url, country);
    const stats = pullStats(page.text);

    // Still a wall / nothing useful after every provider and URL variant → graceful fallback.
    if (page.walled || page.text.length < 40) {
      if (respondFromSnippet('The site (login wall / bot protection) would not return the full post.')) return;
    }

    // Prefer the search excerpt over the page text when the excerpt is clearly the fuller of the two
    // (happens with partial walls that keep only a few words of the post).
    let text = page.text;
    let note = null;
    if (hintSnippet && hintSnippet.replace(/\.\.\.$|…$/, '').length > text.length * 1.5 && page.walled) {
      text = hintSnippet; note = 'Only a partial page could be fetched; showing the search excerpt.';
    }

    res.json({
      title: page.title || hintTitle || '',
      author: page.author, date: page.date, siteName: page.siteName,
      text,
      stats,
      links: mergeLinks(page.links, text, url),
      emails: mergeEmails(page.emails, text),
      partial: !!note, note,
      commentsText: null,
      commentsCount: stats.comments ? parseInt(String(stats.comments).replace(/[^\d]/g, ''), 10) || 0 : 0,
      fromCache: !!page.fromCache, sourceUrl: url, countryCode: page.countryCode,
    });
  } catch (e) {
    console.error('[expand] failed for', url, '-', e.message); // full detail stays in the server log only
    if (respondFromSnippet('The full post could not be fetched right now.')) return;
    res.status(502).json({ error: 'Could not fetch this post. Use “View source” to open it on the site.' });
  }
});

router.get('/quota', (req, res) => {
  res.json(quota.summary());
});

module.exports = router;
