// Light X / Twitter discovery — tries public Nitter/Teapawt frontends before Serper.
// Scrape.do on Nitter skipped: dashboard showed 502 for those hosts.
const cheerio = require('cheerio');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const TIMEOUT_MS = 6000;

// Mirrors reported healthy by community trackers (Dec 2026). Order does not matter: the pool
// below tests them live and remembers which ones actually answered. The old xitter.cf / nitter.gq /
// teapawt.* family is left out; it returned 503 to this server on every attempt.
const SEED_INSTANCES = [
  'https://nitter.netbub.com',
  'https://nitter.mie.foundation',
  'https://nitter.mizuki.st',
  'https://nitter.catsarch.com',
  'https://shitter.thepixora.com',
  'https://nitter.privacyredirect.com',
  'https://x.n0g.xyz',
  'https://nitter.meowing.monster',
  'https://nitter.tiekoetter.com',
  'https://nitter.click',
  'https://nitter.r4fo.com',
  'https://nitter.jaydenha.uk',
  'https://nitter.kareem.one',
  'https://nitter.femboy.delivery',
];
// Optional: NITTER_INSTANCES="https://a.example,https://b.example" is tried first.
// Optional: NITTER_STATUS_URL = JSON endpoint of a community status tracker listing healthy hosts.
const STATUS_URLS = [process.env.NITTER_STATUS_URL, 'https://status.d420.net/api/v1/instances'].filter(Boolean);

const GOOD_TTL_MS = 30 * 60 * 1000;   // trust a mirror that worked for this long
const BAD_TTL_MS = 20 * 60 * 1000;    // skip a mirror that failed for this long
const DISCOVERY_TTL_MS = 6 * 60 * 60 * 1000;
const BATCH_SIZE = 6;
const MAX_BATCHES = 2;
const health = new Map();             // base -> { ok, at, reason }
let discovered = { at: 0, hosts: [] };

function normBase(u) {
  try { const x = new URL(/^https?:/i.test(u) ? u : `https://${u}`); return `${x.protocol}//${x.host}`; } catch (_) { return null; }
}

// Best-effort: ask a community status tracker which mirrors are healthy. Silent on failure.
async function discoverInstances() {
  if (Date.now() - discovered.at < DISCOVERY_TTL_MS) return discovered.hosts;
  discovered.at = Date.now(); // do not retry on every search even when it fails
  for (const url of STATUS_URLS) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const data = await res.json();
      const list = Array.isArray(data) ? data : (data.hosts || data.instances || []);
      const hosts = list
        .filter((h) => h && (h.healthy === undefined || h.healthy === true))
        .map((h) => normBase(h.url || h.domain || h.host || (typeof h === 'string' ? h : '')))
        .filter(Boolean);
      if (hosts.length) { discovered.hosts = hosts; return hosts; }
    } catch (_) { /* try next */ }
  }
  return discovered.hosts;
}

async function candidateList() {
  const env = (process.env.NITTER_INSTANCES || '').split(',').map(normBase).filter(Boolean);
  const dyn = await discoverInstances();
  const all = [...new Set([...env, ...dyn, ...SEED_INSTANCES.map(normBase)])];
  const now = Date.now();
  const score = (b) => {
    const h = health.get(b);
    if (!h) return 1;                                   // unknown
    if (h.ok && now - h.at < GOOD_TTL_MS) return 0;     // recently good: first
    if (!h.ok && now - h.at < BAD_TTL_MS) return 3;     // recently bad: last
    return 2;
  };
  return all.map((b, i) => ({ b, i })).sort((x, y) => score(x.b) - score(y.b) || x.i - y.i).map((x) => x.b)
    .filter((b) => score(b) !== 3);
}

async function fetchText(url, signal) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal: signal || AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (/anubis|prove you.?re human|just a moment|checking your browser|dogwaf|are you a robot/i.test(text.slice(0, 4000))) {
    throw new Error('bot challenge page');
  }
  return text;
}

function parseStatusUrl(href, base) {
  if (!href) return null;
  let full = href;
  try {
    if (href.startsWith('/')) full = new URL(href, base).pathname;
  } catch (_) {}
  const m = String(full).match(/\/([^/?#]+)\/status(?:es)?\/(\d+)/i);
  if (!m) return null;
  return { handle: m[1], id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` };
}

function parseResultsFromHtml(html, base, limit, seen, results) {
  const $ = cheerio.load(html);
  const items = $('article, .timeline-item, .tweet, .status-item, .timeline-item').toArray();
  if (items.length === 0) {
    const linkMap = new Map();
    $('a[href*="/status"]').each((_, a) => {
      const href = $(a).attr('href');
      const parsed = parseStatusUrl(href, base);
      if (!parsed) return;
      const text = $(a).closest('div, li, article').text().replace(/\s+/g, ' ').trim().slice(0, 360);
      linkMap.set(parsed.url, { ...parsed, text });
    });
    for (const [, v] of linkMap) {
      if (results.length >= limit) break;
      if (seen.has(v.url)) continue;
      seen.add(v.url);
      results.push({
        title: `@${v.handle}`,
        snippet: v.text || `Post by @${v.handle}`,
        url: v.url,
        date: null,
        minsAgo: null,
        source: 'x-light',
      });
    }
    return;
  }

  for (const el of items) {
    if (results.length >= limit) break;
    const $el = $(el);
    let href =
      $el.find('a[href*="/status"]').first().attr('href') ||
      $el.find('a').filter((_, a) => /\/status\/\d+/.test($(a).attr('href') || '')).first().attr('href') ||
      '';
    const parsed = parseStatusUrl(href, base);
    if (!parsed || seen.has(parsed.url)) continue;
    seen.add(parsed.url);

    const text = (
      $el.find('.tweet-content, .status-content, .tweet-body, .content, p').first().text() ||
      $el.text()
    ).replace(/\s+/g, ' ').trim().slice(0, 360);

    const timeEl = $el.find('time, .tweet-date, a.tweet-date, .timestamp').first();
    let minsAgo = null;
    const datetime = timeEl.attr('datetime') || timeEl.attr('title') || timeEl.attr('data-time') || '';
    if (datetime) {
      const d = new Date(datetime);
      if (!isNaN(d.getTime())) minsAgo = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
    }

    results.push({
      title: `@${parsed.handle}`,
      snippet: text || `Post by @${parsed.handle}`,
      url: parsed.url,
      date: datetime || null,
      minsAgo,
      source: 'x-light',
    });
  }
}

// Tests mirrors in parallel batches; the first one that returns real tweets wins and the rest are
// cancelled. Every outcome is remembered so later searches start with mirrors that worked.
async function searchXLight(query, { limit = 18 } = {}) {
  const q = (query || '').trim();
  if (!q) return [];
  const candidates = (await candidateList()).slice(0, BATCH_SIZE * MAX_BATCHES);
  if (!candidates.length) return [];

  for (let start = 0; start < candidates.length; start += BATCH_SIZE) {
    const batch = candidates.slice(start, start + BATCH_SIZE);
    const master = new AbortController();
    const winner = await new Promise((resolve) => {
      let pending = batch.length;
      batch.forEach(async (base) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
        master.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
        try {
          const html = await fetchText(`${base}/search?f=tweets&q=${encodeURIComponent(q)}`, ctrl.signal);
          const results = [];
          parseResultsFromHtml(html, base, limit, new Set(), results);
          if (results.length) {
            health.set(base, { ok: true, at: Date.now(), reason: `${results.length} tweets` });
            resolve({ base, results });
          } else {
            health.set(base, { ok: false, at: Date.now(), reason: 'no tweets in page' });
          }
        } catch (err) {
          if (!master.signal.aborted) health.set(base, { ok: false, at: Date.now(), reason: err.name === 'AbortError' ? 'timeout' : err.message });
        } finally {
          clearTimeout(timer);
          if (--pending === 0) resolve(null);
        }
      });
    });
    master.abort();
    if (winner) {
      console.log(`[x-light] ${winner.base} answered (${winner.results.length} tweets)`);
      return winner.results.slice(0, limit);
    }
  }
  console.error(`[x-light] no mirror answered (${candidates.length} tried)`);
  return [];
}

function poolStatus() {
  return [...health.entries()].map(([base, h]) => ({ base, ok: h.ok, reason: h.reason, ageMin: Math.round((Date.now() - h.at) / 60000) }));
}

const breaker = require('./breaker');
module.exports = { searchXLight: breaker.wrap('x-light', searchXLight), searchXLightRaw: searchXLight, poolStatus };
