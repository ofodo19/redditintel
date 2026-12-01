// Turns a fetched page (raw HTML or Firecrawl markdown) into a clean, readable "post":
//   { title, author, date, siteName, text, links:[{url,label}], emails:[], walled, source }
//
// `text` is light-markdown the UI knows how to render: blank-line separated paragraphs,
// "## " headings, "• " bullets and "> " quotes. Nothing is truncated to a snippet any more —
// the whole post body is returned (capped at MAX_TEXT as a safety limit).
//
// Social sites (Facebook / X / LinkedIn) rarely hand back a readable <article>, so for those
// we also mine the page's embedded data: Open Graph tags, JSON-LD and Facebook's inline
// "message":{"text":…} JSON — which is where the full public post text actually lives.
const cheerio = require('cheerio');

const MAX_TEXT = 60000;
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'svg', 'iframe', 'form', 'button', 'select',
  'input', 'textarea', 'nav', 'footer', 'aside', 'template', 'canvas', 'video', 'audio', 'head']);
const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'main', 'ul', 'ol', 'table', 'tr', 'figure',
  'figcaption', 'dl', 'dd', 'dt', 'header', 'details', 'summary', 'address']);

// ---------------------------------------------------------------- tiny utilities
const URL_RE = /https?:\/\/[^\s<>"'`]+|\bwww\.[^\s<>"'`]+\.[a-z]{2,}[^\s<>"'`]*/gi;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,}/g;

function findUrls(text) {
  const seen = new Set(); const out = [];
  (String(text || '').match(URL_RE) || []).forEach(u => {
    u = u.replace(/[.,;:!?)\]}>'"]+$/, '');
    if (/^www\./i.test(u)) u = 'https://' + u;
    if (u.length < 10 || seen.has(u)) return;
    seen.add(u); out.push(u);
  });
  return out;
}

function findEmails(text) {
  // also catches the common "name [at] domain [dot] com" obfuscation
  const t = String(text || '')
    .replace(/\s*[\[(]\s*at\s*[\])]\s*/gi, '@')
    .replace(/\s*[\[(]\s*dot\s*[\])]\s*/gi, '.');
  const seen = new Set(); const out = [];
  (t.match(EMAIL_RE) || []).forEach(e => {
    e = e.replace(/[.,;:!?]+$/, '');
    const l = e.toLowerCase();
    if (seen.has(l) || /\.(png|jpe?g|gif|webp|svg|css|js|woff2?)$/i.test(l)) return;
    if (/^(?:[a-f0-9]{16,})@/.test(l) || /@(?:sentry|example)\./.test(l)) return;
    seen.add(l); out.push(e);
  });
  return out;
}

// Facebook / Google wrap outbound links in redirectors — unwrap to the real destination.
function unwrapRedirect(u) {
  try {
    const p = new URL(u);
    if (/(^|\.)facebook\.com$/.test(p.hostname) && p.pathname.startsWith('/l.php')) return p.searchParams.get('u') || u;
    if (/(^|\.)google\.[a-z.]+$/.test(p.hostname) && p.pathname === '/url') return p.searchParams.get('q') || p.searchParams.get('url') || u;
    if (/(^|\.)linkedin\.com$/.test(p.hostname) && p.pathname.startsWith('/redir/redirect')) return p.searchParams.get('url') || u;
    if (p.hostname === 't.co') return u; // can't resolve without a request; keep as-is
  } catch (e) { /* ignore */ }
  return u;
}

const SOCIAL_HOST = /(^|\.)(facebook\.com|fb\.com|fb\.me|messenger\.com|instagram\.com|x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|linkedin\.com|threads\.net|bsky\.app)$/i;

function cleanBlankLines(s) {
  return s
    .replace(/[ \t\u00a0]+\n/g, '\n')
    .replace(/\n[ \t\u00a0]+/g, '\n')
    .replace(/[ \t\u00a0]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------- DOM -> structured text
function renderNode(node) {
  if (!node) return '';
  if (node.type === 'text') return (node.data || '').replace(/\s+/g, ' ');
  if (node.type !== 'tag') return '';
  const name = (node.name || '').toLowerCase();
  if (SKIP_TAGS.has(name)) return '';
  if (name === 'br') return '\n';
  if (name === 'hr') return '\n\n';
  const inner = (node.children || []).map(renderNode).join('');
  if (/^h[1-6]$/.test(name)) { const t = inner.trim(); return t ? `\n\n## ${t}\n\n` : ''; }
  if (name === 'li') { const t = inner.trim(); return t ? `\n• ${t}` : ''; }
  if (name === 'blockquote') {
    const t = cleanBlankLines(inner);
    return t ? '\n\n' + t.split('\n').map(l => '> ' + l).join('\n') + '\n\n' : '';
  }
  if (name === 'pre') return '\n\n' + (node.children || []).map(c => c.data || (c.children || []).map(x => x.data || '').join('')).join('') + '\n\n';
  if (name === 'p' || name === 'td' || name === 'th') return `\n\n${inner}\n\n`;
  if (BLOCK_TAGS.has(name)) return `\n${inner}\n`;
  return inner;
}

function elementToText($, el) {
  let out = '';
  $(el).each((_, n) => { out += renderNode(n); });
  // a bulleted list directly after a paragraph should sit tight under it
  return cleanBlankLines(out.replace(/\n{2,}(?=•)/g, '\n'));
}

function collectLinks($, scope, baseUrl, dropSameSocial) {
  const seen = new Set(); const out = [];
  $(scope).find('a[href]').each((_, a) => {
    let href = ($(a).attr('href') || '').trim();
    if (!href || href.startsWith('#') || /^javascript:/i.test(href) || /^tel:/i.test(href)) return;
    if (/^mailto:/i.test(href)) return; // handled by emails
    try { href = new URL(href, baseUrl).toString(); } catch (e) { return; }
    href = unwrapRedirect(href);
    let host = '';
    try { host = new URL(href).hostname; } catch (e) { return; }
    if (dropSameSocial && SOCIAL_HOST.test(host)) return;
    if (seen.has(href)) return;
    seen.add(href);
    const label = $(a).text().replace(/\s+/g, ' ').trim().slice(0, 90);
    out.push({ url: href, label: label && label !== href ? label : '' });
  });
  return out;
}

function mailtoEmails($, scope) {
  const out = [];
  $(scope).find('a[href^="mailto:"]').each((_, a) => {
    const e = ($(a).attr('href') || '').replace(/^mailto:/i, '').split('?')[0].trim();
    if (e) out.push(decodeURIComponent(e));
  });
  return out;
}

// ---------------------------------------------------------------- embedded data
function jsonLdBlocks($) {
  const out = [];
  $('script[type="application/ld+json"]').each((_, s) => {
    try {
      const j = JSON.parse($(s).contents().text());
      const walk = (x) => {
        if (Array.isArray(x)) return x.forEach(walk);
        if (x && typeof x === 'object') { out.push(x); if (x['@graph']) walk(x['@graph']); }
      };
      walk(j);
    } catch (e) { /* ignore bad JSON-LD */ }
  });
  return out;
}

// Decode a JSON-string fragment that may contain escapes.
function decodeJsonString(raw) {
  try { return JSON.parse('"' + raw + '"'); } catch (e) { return null; }
}

// ---- Facebook deep mining ----
// Public FB pages (especially mbasic / m.) embed the post body in several shapes:
//   "message":{"text":"…"}
//   "story_message":{"text":"…"}
//   "comet_sections" … "message" … "text"
//   "content":{"text":"…"}
//   legacy  "message":"plain text"
// We take the longest non-trivial candidate.
function facebookMessageText(html) {
  const best = { text: '' };
  const consider = (t) => {
    if (typeof t !== 'string') return;
    t = t.replace(/\\n/g, '\n').replace(/\s+/g, ' ').trim();
    if (t.length > best.text.length && t.length >= 20) best.text = t;
  };

  // Shape A: "key":{"text":"…"}  (message / story_message / body / content / title)
  const reObj = /"(?:message|story_message|body|content|title|message_text)"\s*:\s*\{[^}]{0,80}?"text"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = reObj.exec(html))) {
    const t = decodeJsonString(m[1]);
    if (t) consider(t);
  }

  // Shape B: plain "message":"…" (older mobile / mbasic)
  const rePlain = /"(?:message|story_message|body_text|post_text)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  while ((m = rePlain.exec(html))) {
    const t = decodeJsonString(m[1]);
    if (t) consider(t);
  }

  // Shape C: "text":"…" that sits near a post-like typename (broader sweep, still length-gated)
  const reTextNear = /"__typename"\s*:\s*"(?:TextWithEntities|Message|Story|Post|Feedback)"[^]{0,400}?"text"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  while ((m = reTextNear.exec(html))) {
    const t = decodeJsonString(m[1]);
    if (t) consider(t);
  }

  // Shape D: og:description is often the full public post on mbasic — handled upstream via meta,
  // but also grab data-ft / aria descriptions that sometimes carry the body.
  const reAria = /(?:aria-label|data-ft)=["']([^"']{40,2000})["']/g;
  while ((m = reAria.exec(html))) {
    const t = m[1].replace(/\s+/g, ' ').trim();
    if (t.length > best.text.length && !/log in|sign up|cookie/i.test(t)) consider(t);
  }

  return best.text;
}

// ---- LinkedIn deep mining ----
// LinkedIn public posts embed text in:
//   "commentary" / "commentaryText" / "text" inside activity / update payloads
//   "headline" + "articleBody" for pulse/articles
//   JSON-LD BlogPosting / SocialMediaPosting
//   <meta name="description">
function linkedInPostText(html) {
  const best = { text: '' };
  const consider = (t) => {
    if (typeof t !== 'string') return;
    t = t.replace(/\\n/g, '\n').replace(/\s+/g, ' ').trim();
    // Skip pure navigation chrome
    if (/sign in|join now|agree.*terms|linkedin copyright/i.test(t) && t.length < 120) return;
    if (t.length > best.text.length && t.length >= 30) best.text = t;
  };

  // "commentary":{"text":"…"}  or  "commentaryText":"…"
  const reComm = /"(?:commentary|commentaryText|commentary_text|shareCommentary)"\s*:\s*(?:\{\s*"text"\s*:\s*)?"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = reComm.exec(html))) {
    const t = decodeJsonString(m[1]);
    if (t) consider(t);
  }

  // Generic long "text":"…" near update/activity types
  const reText = /"(?:text|message|description|articleBody|headline)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  while ((m = reText.exec(html))) {
    const t = decodeJsonString(m[1]);
    if (t && t.length >= 60) consider(t);
  }

  // data-section / span with dir="ltr" often holds the visible post body on public pages
  const reLtr = /dir=["']ltr["'][^>]*>([^<]{40,3000})</g;
  while ((m = reLtr.exec(html))) {
    consider(m[1]);
  }

  return best.text;
}

// ---- Generic social / embedded script JSON sweep ----
// Walks <script> tags that look like application state and pulls the longest string
// values under keys that usually mean "post body".
function embeddedScriptText(html, hostHint) {
  const best = { text: '' };
  const interestingKey = /^(?:text|message|body|description|articleBody|content|caption|full_text|story)$/i;
  const scriptRe = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  let sm;
  while ((sm = scriptRe.exec(html))) {
    const body = sm[1];
    if (body.length < 80 || body.length > 800000) continue;
    // Quick reject of pure analytics / webpack
    if (/webpackJsonp|gtag\(|_gaq|fbq\(/i.test(body.slice(0, 200))) continue;

    // Pull "key":"value" pairs where key looks post-like and value is long
    const pairRe = /"([a-zA-Z_][a-zA-Z0-9_]*)"\s*:\s*"((?:[^"\\]|\\.){40,})"/g;
    let pm;
    while ((pm = pairRe.exec(body))) {
      if (!interestingKey.test(pm[1])) continue;
      const t = decodeJsonString(pm[2]);
      if (typeof t === 'string' && t.length > best.text.length) {
        // Host-specific noise filters
        if (hostHint === 'linkedin' && /sign in to linkedin|join linkedin/i.test(t)) continue;
        if (hostHint === 'facebook' && /log into facebook|create new account/i.test(t)) continue;
        best.text = t;
      }
    }
  }
  return best.text;
}

const WALL_RE = /(log\s?in|sign\s?in|create new account|join facebook|sign up|see more on facebook|you must log in|enable javascript|verify you are human|access denied|captcha|just a moment|unusual traffic|join linkedin|sign in to linkedin|agree to the terms)/i;

function looksWalled(text, title) {
  const t = String(text || '');
  if (!t.trim()) return true;
  if (t.length < 700 && WALL_RE.test(t)) return true;
  if (/^(log in|facebook|sign in|linkedin|x)\b/i.test(String(title || '').trim()) && t.length < 400) return true;
  return false;
}

// ---------------------------------------------------------------- main: HTML
function fromHtml(html, baseUrl) {
  html = String(html || '');
  const $ = cheerio.load(html);
  const meta = (n) => ($(`meta[property="${n}"]`).attr('content') || $(`meta[name="${n}"]`).attr('content') || '').trim();

  const ogTitle = meta('og:title') || meta('twitter:title') || $('title').first().text().trim();
  const ogDesc = meta('og:description') || meta('twitter:description') || meta('description');
  const siteName = meta('og:site_name');
  let author = meta('author') || meta('article:author') || meta('twitter:creator');
  let date = meta('article:published_time') || meta('og:updated_time') || meta('date') || $('time[datetime]').first().attr('datetime') || '';

  let host = ''; try { host = new URL(baseUrl).hostname; } catch (e) { /* ignore */ }
  const social = SOCIAL_HOST.test(host);

  // JSON-LD (articles, social posts, job postings, scholarly pages …)
  let ldText = '', ldTitle = '';
  jsonLdBlocks($).forEach(b => {
    const cand = b.articleBody || b.text || b.description || '';
    if (typeof cand === 'string' && cand.length > ldText.length) ldText = cand;
    if (!ldTitle && typeof b.headline === 'string') ldTitle = b.headline;
    if (!author && b.author) author = typeof b.author === 'string' ? b.author : (b.author.name || '');
    if (!date && (b.datePublished || b.dateCreated)) date = b.datePublished || b.dateCreated;
  });

  const isFb = /facebook\.com|fb\.com|fb\.me/.test(host);
  const isLi = /linkedin\.com/.test(host);
  const fbText = isFb ? facebookMessageText(html) : '';
  const liText = isLi ? linkedInPostText(html) : '';
  const embedText = (isFb || isLi || social)
    ? embeddedScriptText(html, isFb ? 'facebook' : isLi ? 'linkedin' : 'social')
    : '';

  // Whole-document pass: everything but the obvious page chrome.
  // Keep a copy of the raw HTML for the miners above before we strip scripts.
  $('script,style,noscript,svg,iframe,form,nav,footer,aside,template,[role=navigation],[role=banner],[role=contentinfo],[aria-hidden=true]').remove();
  $('body > header').remove();
  const containers = ['article', '[role=main]', 'main', '#content', '.post-content', '.entry-content',
    '.article-body', '.article__body', '.story-body', '.post-body', '#main',
    // LinkedIn / Facebook public containers that sometimes survive
    '.feed-shared-update-v2', '.update-components-text', '.userContent', '[data-ad-preview="message"]'];
  let scope = null, bodyText = '';
  for (const sel of containers) {
    const el = $(sel).first();
    if (!el.length) continue;
    const t = elementToText($, el);
    if (t.length >= 120) { scope = el; bodyText = t; break; }
  }
  if (!scope) { scope = $('body').first(); bodyText = elementToText($, scope); }

  // Pick the best source for the post text.
  const cands = [];
  if (fbText) cands.push({ source: 'facebook-json', text: fbText });
  if (liText) cands.push({ source: 'linkedin-json', text: liText });
  if (embedText && embedText.length > 60) cands.push({ source: 'embedded-script', text: embedText });
  if (ldText && ldText.length > 80) cands.push({ source: 'json-ld', text: ldText });
  if (ogDesc && ogDesc.length > 60) cands.push({ source: 'og', text: ogDesc });
  cands.push({ source: social ? 'page' : 'body', text: bodyText });

  let pick = cands[0];
  if (social) {
    // For social sites the body is mostly chrome — trust embedded data first, body last.
    // Prefer the longest non-walled candidate among the structured sources.
    const structured = cands.filter(c => c.source !== 'page' && !looksWalled(c.text, ogTitle));
    if (structured.length) {
      pick = structured.sort((a, b) => b.text.length - a.text.length)[0];
    } else {
      pick = cands[cands.length - 1];
    }
  } else {
    // For normal pages the real article body wins unless it is clearly thinner than the metadata.
    const rich = cands.slice().sort((a, b) => b.text.length - a.text.length)[0];
    pick = (bodyText.length >= 200 || rich.text.length < bodyText.length * 1.5) ? { source: 'body', text: bodyText } : rich;
  }

  let text = cleanBlankLines(pick.text.replace(/\r/g, ''));
  if (social) {
    text = text.replace(/\bSee more\b|\bSee translation\b|\bShow more\b/gi, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  }
  const walled = looksWalled(text, ogTitle);

  const links = collectLinks($, scope.length ? scope : $('body'), baseUrl, social);
  const mails = mailtoEmails($, $('body'));

  return {
    title: (ldTitle || ogTitle || '').replace(/\s+/g, ' ').trim(),
    author: String(author || '').replace(/^@/, '').trim(),
    date: String(date || '').trim(),
    siteName,
    text: text.slice(0, MAX_TEXT),
    links,
    emails: mails,
    walled,
    source: pick.source,
  };
}

// ---------------------------------------------------------------- main: Firecrawl markdown
function fromMarkdown(md, baseUrl, title) {
  md = String(md || '');
  const links = []; const seen = new Set();
  md.replace(/(?<!!)\[([^\]]*)\]\((https?:[^)\s]+)[^)]*\)/g, (_, label, url) => {
    url = unwrapRedirect(url);
    if (!seen.has(url)) { seen.add(url); links.push({ url, label: label.replace(/\s+/g, ' ').trim().slice(0, 90) }); }
    return _;
  });
  const emails = [];
  md.replace(/\[[^\]]*\]\(mailto:([^)\s?]+)[^)]*\)/gi, (_, e) => { emails.push(e); return _; });

  let text = md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')                 // images
    .replace(/\[([^\]]*)\]\(mailto:([^)\s?]+)[^)]*\)/gi, '$2')
    .replace(/\[([^\]]*)\]\((https?:[^)\s]+)[^)]*\)/g, (_, label, url) => {
      label = label.replace(/\s+/g, ' ').trim();
      return !label || label === url ? url : label;        // link text only; URLs go in the Links panel
    })
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '## ')                         // normalise headings
    .replace(/^[ \t]*[-*+][ \t]+/gm, '• ')                        // bullets
    .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1')
    .replace(/\\([_*#.\-!()\[\]])/g, '$1')
    .replace(/\bSee more\b|\bSee translation\b/gi, ' ');
  text = cleanBlankLines(text);

  let host = ''; try { host = new URL(baseUrl).hostname; } catch (e) { /* ignore */ }
  const dropSocial = SOCIAL_HOST.test(host);
  return {
    title: title || '', author: '', date: '', siteName: '',
    text: text.slice(0, MAX_TEXT),
    links: dropSocial ? links.filter(l => { try { return !SOCIAL_HOST.test(new URL(l.url).hostname); } catch (e) { return false; } }) : links,
    emails,
    walled: looksWalled(text, title),
    source: 'markdown',
  };
}

module.exports = { fromHtml, fromMarkdown, elementToText, collectLinks, mailtoEmails, findUrls, findEmails, looksWalled, SOCIAL_HOST };
