// Mastodon search across several instances, using only public endpoints.
//
// Without an account token, Mastodon does not allow full-text search of posts, so the default
// is hashtag timelines (/api/v1/timelines/tag/<tag>): your query becomes a few hashtags and the
// results are then filtered locally against your words. With a token for an instance
// (MASTODON_TOKENS="mastodon.social=TOKEN,fosstodon.org=TOKEN") that instance uses real
// full-text search (/api/v2/search?type=statuses).
//
// Env:
//   MASTODON_INSTANCES  comma-separated hosts (default: 5 large general instances)
//   MASTODON_TOKENS     optional host=token pairs, comma-separated
const { getJson, minsSince, stripHtml, queryWords, matchesQuery, unique, matchCount } = require('./social-util');

const DEFAULT_INSTANCES = ['mastodon.social', 'mastodon.online', 'mstdn.social', 'fosstodon.org', 'hachyderm.io'];
const PER_INSTANCE_TIMEOUT = 9000;

function cleanHost(h) {
  return String(h || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
}

function getInstances(extra) {
  const fromEnv = (process.env.MASTODON_INSTANCES || '').split(',').map(cleanHost).filter(Boolean);
  const list = unique([...(extra || []).map(cleanHost), ...(fromEnv.length ? fromEnv : DEFAULT_INSTANCES)]);
  return list.slice(0, 8);
}

function getTokens() {
  const map = {};
  for (const pair of (process.env.MASTODON_TOKENS || '').split(',')) {
    const i = pair.indexOf('=');
    if (i > 0) map[cleanHost(pair.slice(0, i))] = pair.slice(i + 1).trim();
  }
  return map;
}

// "survey compensation" -> ["surveycompensation", "compensation", "survey"] (max 3)
function tagCandidates(words) {
  const clean = words.map((w) => w.replace(/^#/, '').replace(/[^\p{L}\p{N}_]/gu, '')).filter((w) => w.length >= 3);
  const tags = [];
  if (clean.length > 1 && clean.length <= 3) tags.push(clean.join(''));
  [...clean].sort((a, b) => b.length - a.length).forEach((w) => tags.push(w));
  return unique(tags).slice(0, 3);
}

function normalizeStatus(s, host) {
  const st = s.reblog || s;
  const acct = st.account || {};
  const handle = acct.acct && acct.acct.includes('@') ? acct.acct : `${acct.acct || acct.username || 'unknown'}@${host}`;
  const spoiler = st.spoiler_text ? `[${st.spoiler_text}] ` : '';
  const text = spoiler + stripHtml(st.content);
  const links = unique([st.card && st.card.url]);
  return {
    title: `${acct.display_name ? acct.display_name + ' ' : ''}(@${handle})`.trim(),
    snippet: text.slice(0, 360),
    text,
    url: st.url || st.uri,
    date: st.created_at || null,
    minsAgo: minsSince(st.created_at),
    source: host,
    links,
    tags: (st.tags || []).map((t) => t.name),
    stats: { likes: st.favourites_count ?? 0, reposts: st.reblogs_count ?? 0, replies: st.replies_count ?? 0 },
    author: { handle, displayName: acct.display_name || '' },
  };
}

async function searchInstance(host, q, words, token, sinceMinutes) {
  let statuses = [];
  if (token) {
    const data = await getJson(
      `https://${host}/api/v2/search?q=${encodeURIComponent(q)}&type=statuses&limit=40&resolve=false`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: PER_INSTANCE_TIMEOUT }
    );
    statuses = data.statuses || [];
  } else {
    const tags = tagCandidates(words);
    if (!tags.length) throw new Error('query has no usable hashtag words');
    const pages = await Promise.allSettled(
      tags.map((t) => getJson(`https://${host}/api/v1/timelines/tag/${encodeURIComponent(t)}?limit=40`, { timeout: PER_INSTANCE_TIMEOUT }))
    );
    const okPages = pages.filter((p) => p.status === 'fulfilled');
    if (!okPages.length) throw pages[0].reason;
    statuses = okPages.flatMap((p) => p.value || []);
  }
  return statuses
    .map((s) => normalizeStatus(s, host))
    .filter((r) => r.url)
    .filter((r) => sinceMinutes == null || r.minsAgo == null || r.minsAgo <= sinceMinutes)
    .filter((r) => matchesQuery(r.text, words));
}

async function searchMastodon(query, { limit = 30, sinceMinutes = null, instances } = {}) {
  const q = (query || '').trim();
  if (!q) return [];
  const words = queryWords(q);
  const hosts = getInstances(instances);
  const tokens = getTokens();

  const settled = await Promise.allSettled(hosts.map((h) => searchInstance(h, q, words, tokens[h], sinceMinutes)));
  const seen = new Set();
  const out = [];
  const status = [];
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') {
      status.push(`${hosts[i]} ${s.value.length}${tokens[hosts[i]] ? ' (search)' : ' (tags)'}`);
      for (const r of s.value) {
        if (seen.has(r.url)) continue;
        seen.add(r.url);
        out.push(r);
      }
    } else {
      status.push(`${hosts[i]} failed (${s.reason && s.reason.message})`);
    }
  });
  if (settled.every((s) => s.status === 'rejected')) {
    throw new Error(`all instances failed: ${status.join('; ')}`);
  }
  out.sort((a, b) => (matchCount(b.text, words) - matchCount(a.text, words)) || ((a.minsAgo ?? 1e9) - (b.minsAgo ?? 1e9)));
  const res = out.slice(0, limit);
  res.note = status.join('; ');
  return res;
}

// Expand one status (public) with its replies. url: https://<host>/@user/<id> or /users/x/statuses/<id>
function parseStatusUrl(url) {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/\/@[^/]+\/(\d{6,})$/) || u.pathname.match(/\/users\/[^/]+\/statuses\/(\d{6,})$/);
    return m ? { host: u.hostname, id: m[1] } : null;
  } catch (_) { return null; }
}

async function getStatusThread(url) {
  const p = parseStatusUrl(url);
  if (!p) throw new Error('not a Mastodon status URL');
  const [st, ctx] = await Promise.all([
    getJson(`https://${p.host}/api/v1/statuses/${p.id}`, { timeout: 10000 }),
    getJson(`https://${p.host}/api/v1/statuses/${p.id}/context`, { timeout: 10000 }).catch(() => ({ descendants: [] })),
  ]);
  return { post: normalizeStatus(st, p.host), replies: (ctx.descendants || []).slice(0, 40).map((d) => normalizeStatus(d, p.host)) };
}

module.exports = { searchMastodon, getStatusThread, parseStatusUrl, tagCandidates, getInstances };
