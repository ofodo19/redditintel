// "Open full post" for sources that have a real API, so no scraping proxy is needed:
// X (FxTwitter), Bluesky, Mastodon, Lemmy. Returns the same shape as fetchChain.fetchPage(),
// or null when the URL is not one of these (the caller then uses the normal fetch chain).
const fx = require('./fxtwitter');
const bluesky = require('./bluesky-light');
const mastodon = require('./mastodon-light');
const lemmy = require('./lemmy-light');
const { unique, findUrls } = require('./social-util');

function fmtStats(s) {
  if (!s) return null;
  const out = {};
  Object.entries(s).forEach(([k, v]) => { if (v !== null && v !== undefined) out[k] = String(v); });
  return Object.keys(out).length ? out : null;
}

function replyLines(items) {
  return items
    .map((r) => `${'  '.repeat(Math.max(0, (r.depth || 1) - 1))}${r.who}: ${String(r.text).replace(/\s+/g, ' ').slice(0, 400)}`)
    .join('\n');
}

async function expandX(url) {
  const p = fx.parseStatusUrl(url);
  if (!p) return null;
  const t = await fx.fetchStatus(p.handle, p.id, { timeout: 8000 });
  if (!t) return null;
  const text = t.text + (t.quoteText ? `\n\n↪ Quoted @${t.quoteAuthor}:\n${t.quoteText}` : '') + (t.mediaCount ? `\n\n[${t.mediaCount} media attachment(s)]` : '');
  return {
    provider: 'fxtwitter', source: 'fxtwitter', sourceUrl: url,
    title: t.title, author: `@${t.handle}`, date: t.date, siteName: 'X / Twitter',
    text, links: t.links.map((u) => ({ url: u, label: '' })), emails: [], walled: false,
    stats: fmtStats(t.stats),
  };
}

async function expandBluesky(url) {
  if (!/bsky\.app\/profile\//.test(url)) return null;
  const { post, replies } = await bluesky.getPostThread(url);
  let text = post.text;
  if (post.linkCard) text += `\n\n[Link card] ${post.linkCard.title || ''} ${post.linkCard.url}`.trimEnd();
  if (post.tags.length) text += `\n\nTags: ${post.tags.map((t) => '#' + t).join(' ')}`;

  // The author's recent posts give context on who this is.
  try {
    const feed = await bluesky.getAuthorFeed(post.author.handle, { limit: 6 });
    const others = feed.filter((f) => f.url !== post.url).slice(0, 5);
    if (others.length) {
      text += `\n\n— Recent posts by @${post.author.handle} —\n` +
        others.map((f) => `• ${String(f.text).replace(/\s+/g, ' ').slice(0, 200)}`).join('\n');
    }
  } catch (_) { /* optional */ }

  return {
    provider: 'bluesky', source: 'bluesky', sourceUrl: url,
    title: post.title, author: `@${post.author.handle}`, date: post.date, siteName: 'Bluesky',
    text,
    links: unique([...post.links, ...findUrls(text)]).map((u) => ({ url: u, label: '' })),
    emails: [], walled: false,
    stats: fmtStats(post.stats),
    commentsText: replies.length ? replyLines(replies.map((r) => ({ depth: r.depth, who: `@${r.post.author.handle}`, text: r.post.text }))) : null,
    commentsCount: replies.length || null,
  };
}

async function expandMastodon(url) {
  if (!mastodon.parseStatusUrl(url)) return null;
  const { post, replies } = await mastodon.getStatusThread(url);
  return {
    provider: 'mastodon', source: 'mastodon', sourceUrl: url,
    title: post.title, author: post.author.handle, date: post.date, siteName: `Mastodon (${post.source})`,
    text: post.text + (post.tags.length ? `\n\nTags: ${post.tags.map((t) => '#' + t).join(' ')}` : ''),
    links: unique([...post.links, ...findUrls(post.text)]).map((u) => ({ url: u, label: '' })),
    emails: [], walled: false,
    stats: fmtStats(post.stats),
    commentsText: replies.length ? replyLines(replies.map((r) => ({ depth: 1, who: r.author.handle, text: r.text }))) : null,
    commentsCount: replies.length || null,
  };
}

async function expandLemmy(url) {
  if (!lemmy.parsePostUrl(url)) return null;
  const { post, comments } = await lemmy.getPostThread(url);
  return {
    provider: 'lemmy', source: 'lemmy', sourceUrl: url,
    title: post.title, author: post.author.handle, date: post.date, siteName: `Lemmy (${post.host})${post.community ? ' c/' + post.community : ''}`,
    text: post.text,
    links: unique([...post.links, ...findUrls(post.text)]).map((u) => ({ url: u, label: '' })),
    emails: [], walled: false,
    stats: fmtStats(post.stats),
    commentsText: comments.length ? replyLines(comments.map((c) => ({ depth: 1, who: `${c.author}${c.score != null ? ` (${c.score})` : ''}`, text: c.text }))) : null,
    commentsCount: comments.length || null,
  };
}

async function expandSocial(url, platform) {
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return null; }
  if (/^(x|twitter)\.com$/.test(host)) return expandX(url);
  if (host === 'bsky.app') return expandBluesky(url);
  if (platform === 'lemmy' || lemmy.parsePostUrl(url)) { const r = await expandLemmy(url); if (r) return r; }
  if (platform === 'mastodon' || mastodon.parseStatusUrl(url)) return expandMastodon(url);
  return null;
}

module.exports = { expandSocial };
