# Changes (2026-12-06)

Copy these files over the same paths in the repo (folder structure is preserved in this zip).

- platforms/providers/scraperapi-multi.js — also reads PROXY_API_KEY and PROXY_API_KEY_1..10 (only when PROXY_BASE is unset or ScraperAPI); dedupes keys; adds fetch timeout (30s / 45s with render).
- platforms/providers/scrapedo-multi.js — no longer borrows SCRAPERAPI_API_KEY as a Scrape.do token; timeout 8s -> 15s (30s for render/super); no key retry on timeout; new `timeoutMs` option.
- platforms/providers/instagram-light.js — proxied fetch uses super=true and a 25s timeout.
- platforms/providers/craigslist-scrape.js — throws when all RSS requests fail so routes.js falls back to Serper; stops after the first 403/429 and remembers the block for 10 min; optional CRAIGSLIST_PROXY_RSS_MAX env (default 0) caps Scrape.do credits per search.

No new dependencies. No env changes required.
- platforms/routes.js — /expand called fetchChain.fetch(), which doesn't exist (module exports fetchPage). Now calls fetchChain.fetchPage(url, country). Fixes "Could not load content: fetchChain.fetch is not a function".

## Empty-results fixes (2026-12-06, round 2)
- platforms/config.js — Threads Google domain is now `threads.com|threads.net` (Meta moved Threads to threads.com in Apr 2025; `site:threads.net` returned 0).
- platforms/providers/serper-multi.js — new query ladder: if Google returns nothing, retry without the "-ignore" operators (the Ignore list is still applied locally), then simpler query variants (University: 4 variants), then one retry with the next wider time range (1h->1d->1w->1m). `platformDiscovery` accepts "a|b" multi-domain. Ladder notes are returned on `results.note`.
- platforms/routes.js — shows ladder notes in Search details; Bluesky now asks the API for the selected time window (limit 30); Threads launcher/source use threads.com.
- platforms/providers/bluesky-light.js — `sort=latest` + `since=<time range>` so the API returns only posts inside the window (was 15 returned / 1 kept).
- platforms/providers/threads-light.js — threads.net -> threads.com.
- platforms/providers/breaker.js (NEW) + x/facebook/linkedin/threads/instagram-light.js — a light scraper that returns nothing is skipped for LIGHT_SKIP_MINUTES (default 20; 0 = off) instead of burning seconds/credits on every search. Google discovery still runs.
- Cost note: an empty Google search can now use up to 2 (platforms) or 5 (University) Serper credits instead of 1.
