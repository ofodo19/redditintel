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
scraper.js redlib.js proxy.js keys.js   Reddit side (unchanged)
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
