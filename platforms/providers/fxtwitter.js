// FxTwitter (FixTweet) public API: fills in the details of X posts that Google already found.
//
// It can fetch ONE tweet by URL/ID (full text, real timestamp, likes / reposts / replies / views,
// author, media, quoted tweet). It cannot search by keyword, so discovery stays with Google.
// Reported behaviour: single-tweet lookups work from cloud IPs; profile/timeline lookups may be
// blocked there, so only single tweets are used here. Free; identify the app with a User-Agent.
const { getJson, findUrls, unique } = require('./social-util');

const BASE = 'https://api.fxtwitter.com';
const STATUS_RE = /(?:x|twitter)\.com\/([^/?#]+)\/status(?:es)?\/(\d+)/i;
const CACHE_MS = 30 * 60 * 1000;
const BLOCK_MS = 5 * 60 * 1000;

const cache = new Map(); // id -> { at, value|null }
let blockedUntil = 0;

function parseStatusUrl(url) {
  const m = String(url || '').match(STATUS_RE);
  return m ? { handle: m[1], id: m[2] } : null;
}

function normalizeTweet(t) {
  const a = t.author || {};
  const ts = t.created_timestamp ? t.created_timestamp * 1000 : Date.parse(t.created_at || '');
  const text = String(t.text || t.raw_text?.text || '').trim();
  const quote = t.quote ? String(t.quote.text || '').trim() : '';
  const media = (t.media && (t.media.all || [])) || [];
  const links = unique(findUrls(`${text}\n${quote}`).filter((u) => !/^https?:\/\/(?:t\.co|x\.com|twitter\.com)\//i.test(u)));
  return {
    handle: a.screen_name || '',
    title: a.name ? `${a.name} (@${a.screen_name})` : `@${a.screen_name || 'unknown'}`,
    text,
    quoteText: quote,
    quoteAuthor: t.quote && t.quote.author ? t.quote.author.screen_name : '',
    date: isNaN(ts) ? null : new Date(ts).toISOString(),
    minsAgo: isNaN(ts) ? null : Math.max(0, Math.round((Date.now() - ts) / 60000)),
    stats: { likes: t.likes ?? 0, reposts: t.retweets ?? 0, replies: t.replies ?? 0, views: t.views ?? null },
    links,
    mediaCount: media.length,
    followers: a.followers ?? null,
    url: t.url || (a.screen_name ? `https://x.com/${a.screen_name}/status/${t.id}` : ''),
  };
}

async function fetchStatus(handleOrI, id, { timeout = 4500 } = {}) {
  if (Date.now() < blockedUntil) return null;
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  try {
    const data = await getJson(`${BASE}/${encodeURIComponent(handleOrI || 'i')}/status/${id}`, { timeout });
    const value = data && data.tweet ? normalizeTweet(data.tweet) : null;
    cache.set(id, { at: Date.now(), value });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return value;
  } catch (e) {
    if (e.status === 404) { cache.set(id, { at: Date.now(), value: null }); return null; } // deleted / private
    if (e.status === 403 || e.status === 429) blockedUntil = Date.now() + BLOCK_MS; // back off for a while
    throw e;
  }
}

// Mutates each result that is a tweet URL: replaces the Google snippet with the full tweet and adds
// stats / real timestamp. Returns { tried, enriched }.
async function enrichMany(items, { max = 10, concurrency = 4 } = {}) {
  const targets = items.filter((it) => parseStatusUrl(it.url)).slice(0, max);
  let enriched = 0;
  let idx = 0;
  async function worker() {
    while (idx < targets.length) {
      const it = targets[idx++];
      const p = parseStatusUrl(it.url);
      try {
        const t = await fetchStatus(p.handle, p.id);
        if (!t || !t.text) continue;
        it.title = t.title;
        it.snippet = (t.text + (t.quoteText ? `\n↪ @${t.quoteAuthor}: ${t.quoteText}` : '')).slice(0, 360);
        it.minsAgo = t.minsAgo ?? it.minsAgo;
        it.date = t.date;
        it.stats = t.stats;
        it.links = t.links;
        it.enriched = true;
        enriched++;
      } catch (_) { /* keep the Google snippet */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  return { tried: targets.length, enriched };
}

function isBlocked() { return Date.now() < blockedUntil; }

module.exports = { parseStatusUrl, fetchStatus, enrichMany, normalizeTweet, isBlocked };
