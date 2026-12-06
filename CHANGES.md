# Changes (2026-12-06)

Copy these files over the same paths in the repo (folder structure is preserved in this zip).

- platforms/providers/scraperapi-multi.js — also reads PROXY_API_KEY and PROXY_API_KEY_1..10 (only when PROXY_BASE is unset or ScraperAPI); dedupes keys; adds fetch timeout (30s / 45s with render).
- platforms/providers/scrapedo-multi.js — no longer borrows SCRAPERAPI_API_KEY as a Scrape.do token; timeout 8s -> 15s (30s for render/super); no key retry on timeout; new `timeoutMs` option.
- platforms/providers/instagram-light.js — proxied fetch uses super=true and a 25s timeout.
- platforms/providers/craigslist-scrape.js — throws when all RSS requests fail so routes.js falls back to Serper; stops after the first 403/429 and remembers the block for 10 min; optional CRAIGSLIST_PROXY_RSS_MAX env (default 0) caps Scrape.do credits per search.

No new dependencies. No env changes required.
- platforms/routes.js — /expand called fetchChain.fetch(), which doesn't exist (module exports fetchPage). Now calls fetchChain.fetchPage(url, country). Fixes "Could not load content: fetchChain.fetch is not a function".
