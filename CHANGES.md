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

## Phases 3 + 4: Bluesky upgrade, Mastodon, Lemmy, X pipeline (2026-12-06, round 3)
No new npm dependencies and no required env vars.

NEW files
- platforms/providers/social-util.js — shared helpers (JSON fetch with timeout, time parsing, HTML stripping, query-word matching).
- platforms/providers/mastodon-light.js — searches 5 big instances in parallel (mastodon.social, mastodon.online, mstdn.social, fosstodon.org, hachyderm.io) via public hashtag timelines, filtered locally against your words. Optional env: MASTODON_INSTANCES (comma list), MASTODON_TOKENS ("host=token,host=token") for real full-text search on instances where you have a free account token.
- platforms/providers/lemmy-light.js — post search on lemmy.world, lemmy.ml, sh.itjust.works, programming.dev, lemmy.ca; handles both /api/v3 and /api/v4. Optional env: LEMMY_INSTANCES.
- platforms/providers/fxtwitter.js — fills in X posts found by Google: full text, real timestamp, likes/reposts/replies/views, links, quoted tweet. Single-tweet lookups only (FxTwitter cannot search). Backs off 5 min on 403/429; 30-min cache.
- platforms/providers/social-expand.js — "Open full post" via real APIs for X (FxTwitter), Bluesky (thread + replies + author's recent posts), Mastodon (status + replies), Lemmy (post + top comments). Falls back to the normal fetch chain for anything else.

CHANGED files
- platforms/providers/bluesky-light.js — paging through results (up to ~3 pages), looser-query fallback when the full query finds nothing, facets (short link text expanded to the real URL; links, #hashtags, link-card embeds returned), engagement counts, author display name, getAuthorFeed(), getPostThread().
- platforms/providers/x-light.js — Nitter mirror pool: tests mirrors live in parallel batches (first to answer wins), remembers good/bad mirrors, tries known-good first, refreshes the candidate list from a community status tracker (best effort). Replaces the old fixed list of dead mirrors. Optional env: NITTER_INSTANCES, NITTER_STATUS_URL.
- platforms/routes.js — X flow is now Google -> FxTwitter enrichment -> Nitter only if fewer than X_MIN_RESULTS_BEFORE_NITTER (default 3) posts; Mastodon + Lemmy search branches; Bluesky uses the new fields; expand uses social-expand first; new routes GET /api/platforms/health (self-test of every open-API source; add ?nitter=1 to probe mirrors live) and GET /api/platforms/author?handle=... (Bluesky author feed).
- platforms/config.js — mastodon and lemmy platforms.
- index.html — Mastodon + Lemmy toggles (switched on for existing users); the expand request now also sends the result's platform.

After deploying, open  /api/platforms/health?nitter=1  (with your API key as for the other routes) to see which sources answer from your server.

## "View source" opens a copy-friendly reader (2026-12-06, round 4)
- index.html — clicking "View source ↗" on a platform result now opens a full-screen in-app reader instead of leaving for the original site. Everything inside is selectable (CSS forces user-select:text and touch-callout), links are real <a> elements (long-press -> copy link address), the page address is shown as plain selectable text, and the top bar has Close, "Open original ↗", Copy full text and Copy all links. Ctrl/Cmd/Shift-click (or middle-click) on "View source" still opens the original site in a new tab. Reuses the existing /expand route and its cache; if the page cannot be loaded it shows the reason, the saved snippet and the original address.
