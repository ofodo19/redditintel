// Lemmy post search across several instances (public API, no key).
// Lemmy's API moved from /api/v3 to /api/v4 on newer releases; both are tried and the working
// version is remembered per instance.
//
// Env: LEMMY_INSTANCES  comma-separated hosts (default: 5 large instances)
const { getJson, minsSince, queryWords, matchesQuery, matchCount, unique } = require('./social-util');

const DEFAULT_INSTANCES = ['lemmy.world', 'lemmy.ml', 'sh.itjust.works', 'programming.dev', 'lemmy.ca'];
const PER_INSTANCE_TIMEOUT = 10000;
const versionOf = new Map(); // host -> 'v3' | 'v4'

function cleanHost(h) {
  return String(h || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
}
function getInstances(extra) {
  const fromEnv = (process.env.LEMMY_INSTANCES || '').split(',').map(cleanHost).filter(Boolean);
  return unique([...(extra || []).map(cleanHost), ...(fromEnv.length ? fromEnv : DEFAULT_INSTANCES)]).slice(0, 8);
}

async function apiGet(host, path, params) {
  const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const order = versionOf.has(host) ? [versionOf.get(host)] : ['v3', 'v4'];
  let lastErr = null;
  for (const v of order) {
    try {
      const data = await getJson(`https://${host}/api/${v}${path}?${qs}`, { timeout: PER_INSTANCE_TIMEOUT });
      versionOf.set(host, v);
      return data;
    } catch (e) {
      lastErr = e;
      if (e.status !== 404 && e.status !== 405) throw e; // only a missing version is worth retrying
    }
  }
  throw lastErr;
}

function normalizeItem(x, host) {
  const post = x.post || (x.type_ === 'post' ? x : null);
  if (!post || !post.name) return null;
  const community = (x.community && x.community.name) || '';
  const creator = (x.creator && x.creator.name) || '';
  const score = (x.counts && x.counts.score) ?? post.score ?? null;
  const comments = (x.counts && x.counts.comments) ?? post.comments ?? null;
  const body = String(post.body || '').replace(/\s+/g, ' ').trim();
  const meta = [community ? `c/${community}` : '', score != null ? `${score} pts` : '', comments != null ? `${comments} comments` : '']
    .filter(Boolean).join(' · ');
  return {
    title: post.name,
    snippet: `${meta}${meta && body ? ' — ' : ''}${body}`.slice(0, 360),
    text: `${post.name}\n\n${post.body || ''}`.trim(),
    url: post.ap_id || `https://${host}/post/${post.id}`,
    date: post.published || null,
    minsAgo: minsSince(post.published),
    source: host,
    links: unique([post.url]),
    stats: { points: score, comments },
    author: { handle: creator, displayName: '' },
    community,
    postId: post.id,
    host,
  };
}

async function searchInstance(host, q, words, sinceMinutes) {
  const data = await apiGet(host, '/search', { q, type_: 'Posts', sort: 'New', listing_type: 'All', limit: 40 });
  const items = data.posts || (Array.isArray(data.results) ? data.results : []);
  const kept = items
    .map((x) => normalizeItem(x, host))
    .filter(Boolean)
    .filter((r) => sinceMinutes == null || r.minsAgo == null || r.minsAgo <= sinceMinutes)
    .filter((r) => matchesQuery(`${r.title} ${r.text}`, words));
  kept.rawCount = items.length; // how many Lemmy returned before the time-window / relevance filters
  return kept;
}

// Lemmy's search wants ALL words to appear, so a long query often finds nothing. Try the full
// query first, then progressively shorter versions built from the longest words.
function relaxedQueries(q, words) {
  const longest = [...new Set(words)].sort((a, b) => b.length - a.length);
  const out = [q];
  if (longest.length > 3) out.push(longest.slice(0, 3).join(' '));
  if (longest.length > 2) out.push(longest.slice(0, 2).join(' '));
  if (longest.length > 1) out.push(longest[0]);
  return unique(out);
}

async function searchLemmy(query, { limit = 30, sinceMinutes = null, instances } = {}) {
  const q = (query || '').trim();
  if (!q) return [];
  const hosts = getInstances(instances);
  const variants = relaxedQueries(q, queryWords(q));
  let finalNote = '';
  let lastOut = [];

  for (let vi = 0; vi < variants.length; vi++) {
    const variant = variants[vi];
    const words = queryWords(variant);
    const settled = await Promise.allSettled(hosts.map((h) => searchInstance(h, variant, words, sinceMinutes)));
    const seen = new Set();
    const out = [];
    const status = [];
    settled.forEach((s, i) => {
      if (s.status === 'fulfilled') {
        status.push(`${hosts[i]} ${s.value.length}/${s.value.rawCount}`);
        for (const r of s.value) {
          // federated copies of one post share the title + creator; keep the first
          const key = `${r.title}|${r.author.handle}`;
          if (seen.has(r.url) || seen.has(key)) continue;
          seen.add(r.url); seen.add(key);
          out.push(r);
        }
      } else {
        status.push(`${hosts[i]} failed (${s.reason && s.reason.message})`);
      }
    });
    if (settled.every((s) => s.status === 'rejected')) throw new Error(`all instances failed: ${status.join('; ')}`);
    finalNote = `${status.join('; ')} (kept/found)`;
    if (vi > 0) finalNote += `; no match for the full query, searched "${variant}" instead`;
    out.sort((a, b) => (matchCount(`${b.title} ${b.text}`, words) - matchCount(`${a.title} ${a.text}`, words)) || ((a.minsAgo ?? 1e9) - (b.minsAgo ?? 1e9)));
    lastOut = out;
    if (out.length) break;
  }
  const res = lastOut.slice(0, limit);
  res.note = finalNote;
  return res;
}

function parsePostUrl(url) {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/^\/post\/(\d+)\/?$/);
    return m ? { host: u.hostname, id: m[1] } : null;
  } catch (_) { return null; }
}

async function getPostThread(url) {
  const p = parsePostUrl(url);
  if (!p) throw new Error('not a Lemmy post URL');
  const [post, comments] = await Promise.all([
    apiGet(p.host, '/post', { id: p.id }),
    apiGet(p.host, '/comment/list', { post_id: p.id, sort: 'Top', type_: 'All', max_depth: 3, limit: 40 }).catch(() => ({ comments: [] })),
  ]);
  const view = post.post_view || post;
  const item = normalizeItem(view, p.host);
  if (!item) throw new Error('post not found');
  const list = (comments.comments || []).map((c) => ({
    author: (c.creator && c.creator.name) || 'unknown',
    text: String((c.comment && c.comment.content) || '').trim(),
    score: (c.counts && c.counts.score) ?? null,
  })).filter((c) => c.text);
  return { post: item, comments: list };
}

module.exports = { searchLemmy, getPostThread, parsePostUrl, getInstances };
