# Signal Log

Private research search tool, packaged for web2apk / desktop browser.

- **Reddit Search tab** — unchanged from the original redditintel build (old.reddit.com / Redlib
  scraping, boolean query builder, inline thread expand). Routes: `/api/search`, `/api/post`,
  `/api/subreddit/:name`.
- **X · FB · LinkedIn · Craigslist · Web · Univ. tab** — same look, fields and entry layout as the
  Reddit tab (Query, Sort, Time range, Advanced filters: Must / Any / Ignore, Entries). Platform and
  country pickers use the same toggle buttons. There is no query syntax: the three filter lists are
  sent to the server as separate parameters (`query`, `must`, `any`, `ignore`) and multi-word terms
  match as phrases. "direct" vs "discovery" shows in each entry's stamp, launcher links for X /
  Facebook / LinkedIn, Craigslist via official RSS feeds (falls back to Serper), click a title to
  expand the cleaned text with extracted links/emails/comments. Provider quota is in the ⚙ panel.
  Routes: `/api/platforms/search`, `/api/platforms/expand`, `/api/platforms/quota`.

All routes except `/api/health` require the `x-api-key` header when `API_KEY` is set (the app sends
the key from its ⚙ settings).

## Layout

```
server.js            Express entry (API-key check, Reddit routes, mounts /api/platforms)
scraper.js redditSource.js redlib.js proxy.js keys.js   Reddit side (redditSource.js is the primary source)
platforms/           signal2 code, kept CommonJS (own package.json) — routes.js, config.js,
                     queryParser.js, quota.js, providers/*
index.html           single-file UI (Reddit tab + scoped platforms panel)
```

## Setup

`npm install`, `npm start`, then set env vars (see `.env.example`). On the page, open ⚙ and enter
the server address + API key. The platforms tab needs at least `SERPER_API_KEY`; expanding results
works better with Firecrawl / Scrape.do / ScraperAPI keys.

## Notes

- The platforms tab does not search on page load (saves Serper quota) — tap Search.
- Usage counters are written to `data/usage.json` (gitignored; resets if the host's disk is ephemeral).
- X / Facebook / LinkedIn are discovery-only: Google-indexed public snippets plus launcher links.

## Full-post reader (all platforms)

Clicking a result title on the platforms tab now fetches the **entire** post and shows it as a formatted
reader card: title / author / date header, real paragraphs, headings, bullet lists and quotes, engagement
chips, then **Extracted links** and **Extracted emails** panels with a Copy button per item plus Copy all.
The Reddit tab got the same emails panel and per-link copy buttons.

- `platforms/extract.js` — HTML/markdown → structured text + links + emails (no more 3000-char cut-off).
- Facebook: tries the normal URL, then `m.` and `mbasic.` variants; reads the post text embedded in the page
  (Open Graph, JSON-LD, Facebook's inline `"message":{"text":…}`); skips login-wall pages and tries the next provider.
- X: tries a `fxtwitter.com` mirror first (free, no credits), then the normal provider chain.
- If a site still refuses (private group / login-only post), the card shows the search excerpt with a clear notice
  instead of an error, and "View source" opens the real post.

## Resume where you left off

Reloading restores the active tab, every field, the last results of **both** tabs, which posts/threads were
expanded (their content is cached on-device, so reopening makes no new request) and the scroll position.
A new search clears that cache. Stored under `sl:*` keys in localStorage (oldest cached posts are dropped if
storage fills up). Provider names are never shown in results; fetch errors are logged server-side only.

## Reddit source order (Redlib no longer required)

Reddit now returns 403 to Redlib on Render's IP, so search and thread-expand try, in order:

1. **Reddit JSON through your Scrape.do / ScraperAPI keys** (`redditSource.js`) — standard tier first,
   then the premium/residential tier only if standard is blocked. The tier that worked is tried first next time.
   Identical requests are cached for 60 s so they don't burn credits.
2. **Official Reddit OAuth API** — only if step 1 fails. Set `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`
   (and optionally `REDDIT_USERNAME`, `REDDIT_USER_AGENT`). Skipped when unset.
3. Legacy Redlib (only if `REDLIB_URL` is set), then old.reddit.com.

Optional env: `REDDIT_PROXY_TIER` (`auto` | `standard` | `premium`), `REDDIT_MAX_PAGES` (default 5),
`REDDIT_CACHE_TTL_MS`. The `debug.source` field on `/api/search` responses shows which path answered.

## Instagram · Threads · Bluesky toggles

The platforms tab has three more toggle buttons: **Instagram**, **Threads** and **Bluesky** (on by default, like the rest;
an older saved selection keeps its choices and just gets the new ones switched on). They return entries in the same
layout, with the time range / Ignore filters, "Search on …" links and click-to-expand.

- Bluesky: public API first; if it returns nothing or fails, falls back to Google discovery (`site:bsky.app`).
  Clicking a Bluesky result reads the full post, like/reply/repost counts and replies from the public API.
- Instagram / Threads: light public viewers first, then Google discovery (needs `SERPER_API_KEY`).

The platforms tab label now lists all nine platforms, with a **Platforms ▾** dropdown beside it (desktop and mobile).
It holds a checkbox per platform, kept in sync with the toggle buttons, plus All / None; picking one switches to the platforms tab.
