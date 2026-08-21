# Signal Log — private research search tool

A self-hosted search tool for finding survey/study/focus-group recruitment
posts (or anything else) across Reddit, Craigslist, the general web, and
public discovery snippets from X/LinkedIn/Facebook — packaged as a
private Android APK (via web2apk) and usable on desktop too.

## Architecture

- **`server/`** — Node/Express backend, deployed on Render. Does the
  actual searching/scraping.
- **`webapp/`** — a single static `index.html`, no build step, no
  frameworks. This is what gets zipped for web2apk, or just opened
  directly in a desktop browser (see `webapp/README-desktop.md`).

## Setup

1. Push `server/` to a GitHub repo, deploy it on Render (Node web
   service, `npm install` as build command, `node server.js` as start
   command).
2. Set environment variables on Render (see below).
3. Zip `webapp/`'s contents and upload to web2apk's HTML build tool to get
   an APK, or just open `webapp/index.html` directly for desktop use.
4. In the app's ⚙ settings, enter your Render server address and API key.

## Environment variables

**Server access** — accepts multiple keys, rotated/accepted round-robin:
```
API_KEY=your-key
```
or `API_KEY_1`, `API_KEY_2`, ... for multiple devices/keys.

**Web search — set up at least one:**

*Serper (serper.dev)* — supports multiple keys, rotated with automatic
failover (one bad/exhausted key doesn't take down the rest):
```
SERPER_API_KEY_1=key-one
SERPER_API_KEY_2=key-two
```

*Google Custom Search JSON API* — used as a fallback if Serper fails, or
as your only provider:
```
GOOGLE_API_KEY=your-key
GOOGLE_CSE_ID=your-search-engine-id
```
Set up at [Google Cloud Console](https://console.cloud.google.com/)
(enable "Custom Search API," create a key) and
[Programmable Search Engine](https://programmablesearchengine.google.com/)
(create one set to "search the entire web," copy its ID as `GOOGLE_CSE_ID`).

**Reddit and Craigslist need no keys to search** — Reddit is scraped
directly from `old.reddit.com`; Craigslist search is routed through the
same Serper/Google mechanism as Web search (see "How Craigslist search
works" below). Reddit fetches and individual Craigslist post expansions
can optionally go through a ScraperAPI-style proxy — see "Optional proxy"
below.

*(A second, different proxy mechanism — a raw rotating SOCKS5/HTTP proxy
pool fetched from a JSON/text list — was also tried and then removed. It
added real complexity without being reliably helpful in practice, mostly
due to free proxy lists having a high dead/slow rate. The ScraperAPI-style
option below is the one that's still active.)*

## Optional proxy (Reddit + Craigslist-post-expand)

Not required — without it, requests just go out directly. Worth adding if
Render's IP starts getting blocked/rate-limited by Reddit or Craigslist
(a real possibility, since it's a shared cloud IP range).

```
PROXY_API_KEY=your-scraperapi-key
```
or multiple, rotated round-robin with automatic failover (one bad/
exhausted key doesn't take down the rest):
```
PROXY_API_KEY_1=key-one
PROXY_API_KEY_2=key-two
```

Works with ScraperAPI by default. To use scrape.do or a similar provider
instead (different query-param name for the key):
```
PROXY_BASE=https://api.scrape.do/
PROXY_KEY_PARAM=token
PROXY_API_KEY=your-scrapedo-token
PROXY_EXTRA_PARAMS=render=true   # optional: force JS rendering
```

**Important, still true regardless of provider**: this only helps with IP
blocking/anti-bot challenges (Reddit and Craigslist's problem). It does
not and cannot get around X/LinkedIn/Facebook's login requirement — that's
a different kind of wall, and no proxy/scraping service changes it without
feeding it your own session cookies, which nothing in this project does.

## Modes

- **Reddit Search** — searches Reddit directly (via `old.reddit.com`,
  no API key needed). Sort: new/relevance/top/most comments. Time range.
  Tap a result to expand its full thread inline.
- **Craigslist** — search-backed (see below), not a direct Craigslist
  request. Sort by new/relevance, time range, city + extra-keyword
  fields. Tap a result to try expanding the full listing.
- **Web** — general web search with scope presets (deep research sites,
  `.edu` only, Craigslist, SurveyCircle, CallForParticipants, custom
  domain). Sort by new/relevance, time range. Tap a result to expand its
  actual page content inline.
- **All Sources** — one query searched across Reddit + Craigslist + Web +
  optional X/LinkedIn/Facebook discovery at once, grouped by source. Sort
  by new/relevance and time range apply to Craigslist/Web/discovery;
  Reddit's portion always comes back newest-first (no reliable
  relevance-sort mechanism for Reddit via this search route).

Every mode has an **Advanced Filters** panel — Must include (AND), Any of
these (OR), Ignore (exclude) — compiled into real search syntax (Reddit's
own operators for Reddit Search; Google/Serper's for everything else, sent
as separate fanned-out queries rather than one compound query, since some
Serper accounts reject compound `(a OR b)` patterns).

A **Country/region** selector scopes Web/Craigslist/discovery results and
swaps in that country's Craigslist cities (Reddit search has no reliable
country filter, so it's unaffected).

**Launcher buttons** (X, LinkedIn, Facebook, Discord) open each platform's
own real search page in your browser with your current query — these
aren't fetched into the app.

## How Craigslist search works

Craigslist blocks/drops connections from cloud-server IPs (same issue
Reddit originally had) — so bulk search is routed through Serper/Google
(`site:cityname.craigslist.org your query`) instead of hitting
craigslist.org directly. Individual listings are still fetched directly
when you tap to expand one — a single targeted request is a much lighter
footprint than bulk scraping, though it can still occasionally fail (shows
a clear error when it does; "View on Craigslist ↗" always works as a
fallback).

## What's deliberately NOT built

X, LinkedIn, and Facebook are **discovery + launcher only** — public
search snippets (via the same Serper/Google mechanism as Web search, not
a direct platform request) plus a button to open the platform's real
search page. Full post content isn't fetched for these three: most
content on them requires a logged-in session to view, and fetching that
would mean automating an authenticated session against each platform's
ToS — a meaningfully bigger step than Reddit/Craigslist's public pages,
and one this project avoids throughout. Discord has no public full-text
search at all, so its launcher opens Discord's public server-directory
search instead.

## Desktop use

`webapp/index.html` is the exact same app as the APK, no phone-specific
code. See `webapp/README-desktop.md` for the two ways to run it on a
computer.

## Persistence

Every field (query text, filters, sort, time range, mode, checkboxes,
country, entry count) and the last set of results are saved to local
device storage as you go, and restored exactly as they were after a
refresh — no automatic re-fetch on reload (so refreshing doesn't quietly
spend search-API quota); tap Fetch entries again for fresh results.

## Notes on data volume

- Reddit search paginates automatically (follows Old Reddit's own "next
  page" link) to satisfy entry counts above what a single page holds
  (~25) — a 100-entry request will take noticeably longer than a
  15-entry one since it's doing several sequential fetches.
- The "deep research" web scope and multi-city Craigslist search fan out
  into several simple parallel queries rather than one compound query —
  spends more search-API quota per fetch than a single-site search, worth
  keeping an eye on your Serper/Google usage dashboards.
