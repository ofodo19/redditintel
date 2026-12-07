// ScrapeCreators — multi-key rotation + defensive response mappers.
// Keys: SCRAPECREATORS_API_KEY and/or SCRAPECREATORS_API_KEY_1..10 (header x-api-key).
// Base URL https://api.scrapecreators.com ; every call is a GET and costs about 1 credit.
//
// The response shapes below were written from the public docs, NOT from captured live responses, so
// every mapper searches for the data instead of assuming one exact layout. Call
// GET /api/platforms/providers-test once to see what each endpoint really returns on your key.
const KeyRotator = require('./keyRotator');
const quota = require('../quota');

const BASE = 'https://api.scrapecreators.com';

function initKeys() {
  const keys = [];
  if (process.env.SCRAPECREATORS_API_KEY) keys.push(process.env.SCRAPECREATORS_API_KEY.trim());
  for (let i = 1; i <= 10; i++) {
    const k = process.env[`SCRAPECREATORS_API_KEY_${i}`];
    if (k) keys.push(k.trim());
  }
  const uniq = [...new Set(keys.filter(Boolean))];
  if (!uniq.length) {
    console.warn('⚠️ ScrapeCreators: No API keys configured (SCRAPECREATORS_API_KEY or SCRAPECREATORS_API_KEY_1, ...)');
    return null;
  }
  console.log(`✓ ScrapeCreators: Loaded ${uniq.length} API key(s)`);
  return new KeyRotator(uniq);
}
const rotator = initKeys();
const isConfigured = () => !!rotator && rotator.getAllKeys().length > 0;

async function get(path, params = {}, { timeoutMs = 45000 } = {}) {
  if (!isConfigured()) throw new Error('ScrapeCreators not configured (SCRAPECREATORS_API_KEY)');
  const q1 = quota.check('scrapecreators');
  if (!q1.allowed) throw new Error(`ScrapeCreators monthly budget exhausted (${q1.used}/${q1.budget}). Raise SCRAPECREATORS_MONTHLY_BUDGET if your trial/plan has more.`);

  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));

  let lastError;
  for (let attempt = 0; attempt < rotator.getAllKeys().length; attempt++) {
    const key = rotator.getNext();
    if (!key) break;
    try {
      const res = await fetch(`${BASE}${path}?${qs}`, { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 401 || res.status === 402 || res.status === 429) {
        rotator.markFailed(key);
        lastError = new Error(`ScrapeCreators ${path} failed: ${res.status}`);
        continue;
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`ScrapeCreators ${path} failed: ${res.status}${detail ? ' — ' + detail.slice(0, 160) : ''}`);
      }
      quota.increment('scrapecreators', 1);
      return await res.json();
    } catch (e) {
      lastError = e;
      if (e.name === 'TimeoutError' || e.name === 'AbortError') break;
      if (/failed: [45]\d\d/.test(e.message) && !/ 4(01|02|29)/.test(e.message)) break; // real 4xx/5xx: another key won't help
    }
  }
  throw lastError || new Error('All ScrapeCreators keys exhausted or failed');
}

// ---------- generic helpers ----------
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return undefined; };

// Finds the list of records in a response: preferred key names first (top level, then under data),
// then a shallow breadth-first search for the first non-empty array of objects.
function findList(j, preferred = []) {
  if (Array.isArray(j)) return j;
  const layers = [j, j && j.data, j && j.data && j.data.data, j && j.result, j && j.results].filter(isObj);
  for (const layer of layers) {
    for (const k of preferred) if (Array.isArray(layer[k])) return layer[k];
  }
  const queue = [j]; let depth = 0;
  while (queue.length && depth < 60) {
    const cur = queue.shift(); depth++;
    if (Array.isArray(cur)) { if (cur.length && isObj(cur[0])) return cur; continue; }
    if (isObj(cur)) for (const v of Object.values(cur)) if (v && typeof v === 'object') queue.push(v);
  }
  return null;
}
function findCursor(j) {
  const layers = [j, j && j.data, j && j.pagination, j && j.more, j && j.data && j.data.pagination].filter(isObj);
  for (const l of layers) { const c = pick(l, 'after', 'cursor', 'next_cursor', 'nextCursor', 'next'); if (c && typeof c !== 'object') return String(c); }
  return null;
}
const toUtcSeconds = (v) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return v > 1e12 ? Math.round(v / 1000) : v;
  const n = Number(v);
  if (Number.isFinite(n)) return n > 1e12 ? Math.round(n / 1000) : n;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.round(t / 1000);
};

// ---------- Reddit ----------
function redditPath(p) {
  const raw = pick(p, 'permalink', 'url', 'link') || '';
  if (/^https?:/i.test(raw)) { try { const u = new URL(raw); return /\/comments\//.test(u.pathname) ? u.pathname : raw; } catch (_) { return raw; } }
  return raw;
}
function mapRedditPost(p) {
  const id = pick(p, 'name') || (p.id ? (String(p.id).startsWith('t3_') ? p.id : `t3_${p.id}`) : redditPath(p));
  const author = pick(p, 'author', 'author_name', 'username');
  const sub = pick(p, 'subreddit', 'subreddit_name') || (pick(p, 'subreddit_name_prefixed') || '').replace(/^r\//, '');
  return {
    id,
    title: String(pick(p, 'title') || '').trim(),
    permalink: redditPath(p),
    isExternalLink: false,
    author: author && author !== '[deleted]' ? author : null,
    score: Number(pick(p, 'score', 'ups', 'upvotes', 'likes')) || 0,
    numComments: Number(pick(p, 'num_comments', 'comment_count', 'comments_count', 'numComments', 'comments')) || 0,
    createdUtc: toUtcSeconds(pick(p, 'created_utc', 'created', 'created_at', 'createdAt', 'timestamp')),
    subreddit: sub || '',
  };
}

// opts: { subreddit, sort, timeRange (Reddit t=hour|day|week|month|year|all), after }
async function redditSearch(query, { subreddit, sort, timeRange, after } = {}) {
  const sortMap = { comments: 'comment_count' };
  const params = { query, sort: sort && sort !== 'hot' ? (sortMap[sort] || sort) : undefined, timeframe: timeRange || undefined, after };
  const j = subreddit
    ? await get('/v1/reddit/subreddit/search', { subreddit, ...params })
    : await get('/v1/reddit/search', params);
  const list = findList(j, ['posts', 'results', 'items', 'data']);
  if (!list) throw new Error('unexpected ScrapeCreators search response (no list of posts found)');
  const posts = list.filter(isObj).map(mapRedditPost).filter((p) => p.title && p.permalink);
  if (list.length && !posts.length) throw new Error('unexpected ScrapeCreators search response (posts had no title/permalink)');
  return { posts, after: findCursor(j) };
}

function mapRedditComments(list) {
  const out = [];
  for (const c of list || []) {
    if (!isObj(c)) continue;
    const body = String(pick(c, 'body', 'text', 'content', 'comment') || '').trim();
    const author = pick(c, 'author', 'username', 'user');
    if (!body && !author) continue;
    if (body === '[deleted]' && author === '[deleted]') continue;
    const kids = pick(c, 'replies', 'children');
    out.push({
      id: pick(c, 'name', 'id') || null,
      author: typeof author === 'object' ? author.name || author.username : author,
      score: Number(pick(c, 'score', 'ups', 'upvotes')) || 0,
      body,
      replies: Array.isArray(kids) ? mapRedditComments(kids) : (isObj(kids) && Array.isArray(kids.children) ? mapRedditComments(kids.children) : []),
    });
  }
  return out;
}

// Same return shape as redditSource.fetchRedditPostJson
async function redditThread(url, { pages = Number(process.env.REDDIT_SC_COMMENT_PAGES) || 1 } = {}) {
  let cursor = null;
  let post = null;
  const comments = [];
  for (let page = 0; page < Math.max(1, pages); page++) {
    const j = await get('/v1/reddit/post/comments', { url, cursor });
    const p = isObj(j.post) ? j.post : isObj(j.data && j.data.post) ? j.data.post : j;
    if (!post) {
      if (!pick(p, 'title')) throw new Error('unexpected ScrapeCreators thread response (no post title)');
      post = p;
    }
    comments.push(...mapRedditComments(findList(j, ['comments', 'replies', 'data']) || []));
    cursor = pick(j.more || {}, 'cursor') || findCursor(j);
    if (!cursor) break;
  }
  return {
    id: pick(post, 'name') || (post.id ? `t3_${post.id}` : null),
    title: String(post.title || '').trim(),
    author: pick(post, 'author', 'author_name'),
    score: Number(pick(post, 'score', 'ups', 'upvotes')) || 0,
    selftext: String(pick(post, 'selftext', 'body', 'text', 'content') || '').trim(),
    subreddit: pick(post, 'subreddit') || '',
    url: pick(post, 'url', 'link') || url,
    permalink: url,
    comments,
  };
}

// ---------- Threads search (fallback for threads-light) ----------
async function threadsSearch(query) {
  const j = await get('/v1/threads/search', { query });
  const list = findList(j, ['posts', 'results', 'items', 'data']);
  if (!list) throw new Error('unexpected ScrapeCreators threads response (no list found)');
  const out = [];
  for (const p of list.filter(isObj)) {
    const user = pick(p.user || {}, 'username', 'handle') || pick(p, 'username', 'handle', 'author');
    const cap = pick(p, 'text', 'caption', 'content');
    const text = String(isObj(cap) ? cap.text || '' : cap || '').trim();
    let url = pick(p, 'url', 'permalink', 'link');
    if (!url && user && pick(p, 'code', 'shortcode')) url = `https://www.threads.com/@${user}/post/${pick(p, 'code', 'shortcode')}`;
    if (!url || !text) continue;
    const ts = toUtcSeconds(pick(p, 'taken_at', 'created_at', 'createdAt', 'timestamp', 'published_on'));
    out.push({
      title: (user ? `@${user}: ` : '') + text.slice(0, 90),
      snippet: text.slice(0, 280),
      url,
      minsAgo: ts ? Math.max(0, Math.round((Date.now() / 1000 - ts) / 60)) : null,
    });
  }
  return out;
}

function getStats() {
  if (!rotator) return { status: 'not configured' };
  return { provider: 'scrapecreators', ...rotator.getStats() };
}

module.exports = { get, isConfigured, redditSearch, redditThread, threadsSearch, mapRedditPost, getStats };
