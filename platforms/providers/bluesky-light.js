// Light Bluesky search — uses the public AppView API (no auth required for search).
// Returns the same shape as other light scrapers so routes can merge results easily.
//
// As of late 2025 / 2026 the public.api.bsky.app host frequently returns 403 on
// searchPosts (load-limiting). api.bsky.app still answers many unauthenticated
// searches, so we try that first and fall back to the public host.

const TIMEOUT_MS = 12000;
const HOSTS = [
  'https://api.bsky.app',
  'https://public.api.bsky.app',
];

async function searchBluesky(query, { limit = 15, sinceMinutes = null } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  let lastErr = null;
  for (const host of HOSTS) {
    try {
      // sort=latest + since lets Bluesky itself return only posts inside the selected time range
      // (previously it returned the top posts of all time and the app discarded most of them).
      let url = `${host}/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent(q)}&limit=${Math.min(limit, 100)}&sort=latest`;
      if (sinceMinutes) url += `&since=${encodeURIComponent(new Date(Date.now() - sinceMinutes * 60000).toISOString())}`;
      const res = await fetch(url, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        lastErr = new Error(`Bluesky search HTTP ${res.status} from ${host}`);
        // 403 is the common load-limit response — try the other host
        if (res.status === 403 || res.status === 429) continue;
        throw lastErr;
      }
      const data = await res.json();
      const posts = Array.isArray(data.posts) ? data.posts : [];

      return posts.slice(0, limit).map((p) => {
        const author = p.author || {};
        const handle = author.handle || author.did || 'unknown';
        const text = (p.record && p.record.text) || '';
        const uri = p.uri || '';
        // at://did:plc:.../app.bsky.feed.post/rkey  →  https://bsky.app/profile/handle/post/rkey
        let webUrl = `https://bsky.app/profile/${handle}`;
        const m = uri.match(/\/app\.bsky\.feed\.post\/([^/]+)$/);
        if (m) webUrl = `https://bsky.app/profile/${handle}/post/${m[1]}`;

        let minsAgo = null;
        const indexed = p.indexedAt || (p.record && p.record.createdAt);
        if (indexed) {
          const d = new Date(indexed);
          if (!isNaN(d.getTime())) minsAgo = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
        }

        return {
          title: `@${handle}`,
          snippet: text.slice(0, 360),
          url: webUrl,
          date: indexed || null,
          minsAgo,
          source: 'bluesky-light',
        };
      });
    } catch (err) {
      lastErr = err;
      console.error('[bluesky-light]', err.message);
      // network / timeout — try next host
    }
  }

  // All hosts failed
  throw lastErr || new Error('Bluesky search failed on all hosts');
}

module.exports = { searchBluesky };
