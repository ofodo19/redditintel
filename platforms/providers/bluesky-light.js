// Light Bluesky search — uses the public AppView API (no auth required for search).
// Returns the same shape as other light scrapers so routes can merge results easily.

const TIMEOUT_MS = 10000;

async function searchBluesky(query, { limit = 15 } = {}) {
  const q = (query || '').trim();
  if (!q) return [];

  try {
    const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent(q)}&limit=${Math.min(limit, 25)}`;
    const res = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'signal-research-console/1.0',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Bluesky search HTTP ${res.status}`);
    const data = await res.json();
    const posts = Array.isArray(data.posts) ? data.posts : [];

    return posts.slice(0, limit).map((p, i) => {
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
    console.error('[bluesky-light]', err.message);
    throw err; // the route records this and falls back to Google discovery
  }
}

module.exports = { searchBluesky };
