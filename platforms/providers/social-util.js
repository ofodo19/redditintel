// Small shared helpers for the open-API social providers (Bluesky, Mastodon, Lemmy, FxTwitter).
const cheerio = require('cheerio');

const UA = 'SignalLog/1.0 (personal research tool; public data only)';

async function getJson(url, { headers = {}, timeout = 10000, signal } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  }
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': UA, ...headers },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } catch (e) {
    if (e.name === 'AbortError') {
      const err = new Error('timeout');
      err.timeout = true;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ISO string -> minutes ago. Treats timestamps with no timezone (Lemmy v3) as UTC.
function minsSince(iso) {
  if (!iso) return null;
  let s = String(iso);
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(s)) s += 'Z';
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
}

function stripHtml(html) {
  const s = String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<\/p>/gi, '\n\n');
  return cheerio.load(`<div>${s}</div>`)('div').first().text().replace(/\n{3,}/g, '\n\n').trim();
}

function queryWords(q) {
  return String(q || '')
    .toLowerCase()
    .replace(/["()]/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}#]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((w) => w.length >= 2);
}

// Keep a post when it contains at least half of the query words (rounded up).
function matchCount(text, words) {
  const t = String(text || '').toLowerCase();
  return words.filter((w) => t.includes(w)).length;
}
function matchesQuery(text, words) {
  if (!words.length) return true;
  return matchCount(text, words) >= Math.ceil(words.length / 2);
}

function unique(arr) {
  return [...new Set((arr || []).filter(Boolean))];
}

function findUrls(text) {
  return unique(String(text || '').match(/https?:\/\/[^\s<>"')\]]+/g) || []).map((u) => u.replace(/[.,;:!?]+$/, ''));
}

module.exports = { UA, getJson, minsSince, stripHtml, queryWords, matchCount, matchesQuery, unique, findUrls };
