## Fix round (2026-12-07): View source, copy, and empty Lemmy / Mastodon / Threads
Apply on top of the previous zip. Four files, same paths.

- index.html — "View source ↗" now goes straight to the original post (new tab) instead of opening the in-app overlay. Result titles are no longer links (a link blocks long-press text selection on phones); tapping the title still opens the full post inline, and title/snippet/footer text can be long-pressed and copied.
- platforms/providers/lemmy-light.js — Lemmy search needs every word to match, so a long query found nothing. It now retries with shorter versions of the query (3 longest words, 2, then 1) and the Search details note says which one matched and how many posts each instance returned before filtering (kept/found).
- platforms/routes.js — Mastodon and Lemmy fall back to Google discovery (site: search) when the direct search finds nothing. Threads now also tries ScrapeCreators when the light viewer THROWS (before, only when it returned an empty list).
- platforms/config.js — search domains for Mastodon and Lemmy (used only for that Google fallback).

Mastodon note: without an account token Mastodon only allows hashtag timelines, so most queries return little. For real full-text search create a token (your instance -> Preferences -> Development -> New application, scope read) and set MASTODON_TOKENS="mastodon.social=YOURTOKEN".
