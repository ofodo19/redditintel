// Bluesky via the public AppView API (no key). Search, author feeds, and post threads.
//
// Improvements over the first version:
//  - search asks Bluesky for the selected time window (sort=latest + since) and pages through
//    results with the cursor instead of taking one page
//  - if the full query finds nothing, retries with a looser query (note shown in Search details)
//  - rich facets: shortened link text is expanded to the real URL, and links / #hashtags /
//    @mentions and link-card embeds are returned as structured fields
//  - engagement counts, author display name
//  - getAuthorFeed() and getPostThread() for the expand view and /author route
//
// As of late 2025 / 2026 public.api.bsky.app sometimes answers 403 for searchPosts, while
// api.bsky.app still works, so both hosts are tried.
const { getJson, minsSince, unique, queryWords } = require('./social-util');

const HOSTS = ['https://api.bsky.app', 'https://public.api.bsky.app'];

async function bskyGet(method, params) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
  let lastErr = null;
  for (const host of HOSTS) {
    try {
      return await getJson(`${host}/xrpc/${method}?${qs}`, { timeout: 12000 });
    } catch (e) {
      lastErr = new Error(`Bluesky ${method} ${e.message} from ${host}`);
      lastErr.status = e.status;
      // 403 / 429 / network problems: try the other host. Anything else (400, 404) is final.
      if (e.status && e.status !== 403 && e.status !== 429 && e.status < 500) throw lastErr;
    }
  }
  throw lastErr || new Error('Bluesky request failed on all hosts');
}

// Facet ranges are UTF-8 byte offsets. Replace each link's (often shortened) visible text with
// its real URL and collect links / tags / mentions.
function applyFacets(text, facets) {
  const out = { text: text || '', links: [], tags: [], mentions: [] };
  if (!Array.isArray(facets) || !facets.length) return out;
  const buf = Buffer.from(text || '', 'utf8');
  const sorted = facets
    .filter((f) => f && f.index && Number.isInteger(f.index.byteStart) && Number.isInteger(f.index.byteEnd))
    .sort((a, b) => a.index.byteStart - b.index.byteStart);
  let cursor = 0;
  let rebuilt = '';
  for (const f of sorted) {
    const { byteStart, byteEnd } = f.index;
    if (byteStart < cursor || byteEnd > buf.length) continue;
    const visible = buf.slice(byteStart, byteEnd).toString('utf8');
    rebuilt += buf.slice(cursor, byteStart).toString('utf8');
    let replacement = visible;
    for (const feat of f.features || []) {
      const t = feat.$type || '';
      if (t.endsWith('#link') && feat.uri) { out.links.push(feat.uri); replacement = feat.uri; }
      else if (t.endsWith('#tag') && feat.tag) out.tags.push(feat.tag);
      else if (t.endsWith('#mention') && feat.did) out.mentions.push(feat.did);
    }
    rebuilt += replacement;
    cursor = byteEnd;
  }
  rebuilt += buf.slice(cursor).toString('utf8');
  out.text = rebuilt;
  return out;
}

function webUrlFor(handle, uri) {
  const m = String(uri || '').match(/\/app\.bsky\.feed\.post\/([^/]+)$/);
  return m ? `https://bsky.app/profile/${handle}/post/${m[1]}` : `https://bsky.app/profile/${handle}`;
}

function normalizePost(p) {
  const author = p.author || {};
  const handle = author.handle || author.did || 'unknown';
  const rec = p.record || {};
  const f = applyFacets(rec.text || '', rec.facets);
  const embed = p.embed || {};
  const ext = (embed.external) || (embed.media && embed.media.external) || null;
  const links = unique([...f.links, ext && ext.uri]);
  const tags = unique([...f.tags, ...(Array.isArray(rec.tags) ? rec.tags : [])]);
  const indexed = p.indexedAt || rec.createdAt || null;
  const display = author.displayName && author.displayName.trim();
  return {
    title: display ? `${display} (@${handle})` : `@${handle}`,
    snippet: f.text.slice(0, 360),
    text: f.text,
    url: webUrlFor(handle, p.uri),
    date: indexed,
    minsAgo: minsSince(indexed),
    source: 'bluesky-light',
    links,
    tags,
    linkCard: ext ? { url: ext.uri, title: ext.title || '', description: ext.description || '' } : null,
    stats: { likes: p.likeCount ?? 0, replies: p.replyCount ?? 0, reposts: p.repostCount ?? 0, quotes: p.quoteCount ?? 0 },
    author: { handle, displayName: display || '', did: author.did || '' },
    uri: p.uri || '',
  };
}

async function searchPages(q, { limit, sinceMinutes, maxPages = 3 }) {
  const out = [];
  const seen = new Set();
  let cursor;
  for (let page = 0; page < maxPages && out.length < limit; page++) {
    const params = { q, limit: Math.min(100, Math.max(25, limit)), sort: 'latest', cursor };
    if (sinceMinutes) params.since = new Date(Date.now() - sinceMinutes * 60000).toISOString();
    const data = await bskyGet('app.bsky.feed.searchPosts', params);
    const posts = Array.isArray(data.posts) ? data.posts : [];
    for (const p of posts) {
      if (!p.uri || seen.has(p.uri)) continue;
      seen.add(p.uri);
      out.push(normalizePost(p));
    }
    cursor = data.cursor;
    if (!cursor || posts.length === 0) break;
  }
  return out.slice(0, limit);
}

async function searchBluesky(query, { limit = 30, sinceMinutes = null } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  const words = queryWords(q);
  // Bluesky ANDs every term, so long queries can come back empty. Looser variants are tried
  // only when the full query finds nothing.
  const variants = [q];
  if (words.length > 2) variants.push(words.slice(0, 2).join(' '));
  if (words.length > 1) variants.push(words[0]);

  let lastErr = null;
  for (let i = 0; i < variants.length; i++) {
    try {
      const posts = await searchPages(variants[i], { limit, sinceMinutes });
      if (posts.length) {
        if (i > 0) posts.note = `full query found nothing; used looser query "${variants[i]}"`;
        return posts;
      }
    } catch (err) {
      lastErr = err;
      console.error('[bluesky-light]', err.message);
      break; // host-level failure: looser queries will not help
    }
  }
  if (lastErr) throw lastErr;
  return [];
}

async function getAuthorFeed(actor, { limit = 20, includeReposts = false } = {}) {
  const data = await bskyGet('app.bsky.feed.getAuthorFeed', {
    actor, limit: Math.min(100, limit), filter: 'posts_no_replies',
  });
  const feed = Array.isArray(data.feed) ? data.feed : [];
  return feed
    .filter((it) => it && it.post && (includeReposts || !(it.reason && String(it.reason.$type || '').includes('Repost'))))
    .map((it) => normalizePost(it.post));
}

const didCache = new Map();
async function resolveDid(handleOrDid) {
  if (/^did:/.test(handleOrDid)) return handleOrDid;
  if (didCache.has(handleOrDid)) return didCache.get(handleOrDid);
  const data = await bskyGet('com.atproto.identity.resolveHandle', { handle: handleOrDid });
  if (!data.did) throw new Error('could not resolve Bluesky handle');
  didCache.set(handleOrDid, data.did);
  return data.did;
}

function flattenReplies(node, depth, out) {
  for (const r of (node && node.replies) || []) {
    if (r && r.post) {
      out.push({ depth, post: normalizePost(r.post) });
      flattenReplies(r, depth + 1, out);
    }
  }
}

// url: https://bsky.app/profile/<handle or did>/post/<rkey>
async function getPostThread(url, { depth = 4 } = {}) {
  const m = String(url).match(/bsky\.app\/profile\/([^/]+)\/post\/([^/?#]+)/);
  if (!m) throw new Error('not a Bluesky post URL');
  const did = await resolveDid(m[1]);
  const data = await bskyGet('app.bsky.feed.getPostThread', {
    uri: `at://${did}/app.bsky.feed.post/${m[2]}`, depth, parentHeight: 0,
  });
  const thread = data.thread;
  if (!thread || !thread.post) throw new Error('post not found (deleted or blocked)');
  const replies = [];
  flattenReplies(thread, 1, replies);
  return { post: normalizePost(thread.post), replies };
}

module.exports = { searchBluesky, getAuthorFeed, getPostThread, applyFacets, normalizePost };
