// Boolean query parser shared logic.
// Supports: AND, OR, parentheses, +must / MUST INCLUDE(word), -ignore / IGNORE(word)
// Implicit AND between adjacent bare words (e.g. "focus group" -> focus AND group)

function extractMustIgnore(raw) {
  let text = raw || '';
  const must = [];
  const ignore = [];

  text = text.replace(/must\s+include\s*\(([^)]+)\)/gi, (m, g) => { must.push(g.trim().toLowerCase()); return ' '; });
  text = text.replace(/ignore\s*\(([^)]+)\)/gi, (m, g) => { ignore.push(g.trim().toLowerCase()); return ' '; });
  text = text.replace(/(^|\s)\+([a-zA-Z0-9_-]+)/g, (m, pre, g) => { must.push(g.trim().toLowerCase()); return ' '; });
  text = text.replace(/(^|\s)-([a-zA-Z0-9_-]+)/g, (m, pre, g) => { ignore.push(g.trim().toLowerCase()); return ' '; });

  return { core: text.trim(), must, ignore };
}

function tokenize(str) {
  const tokens = [];
  let i = 0;
  while (i < str.length) {
    const c = str[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '(' || c === ')') { tokens.push(c); i++; continue; }
    let j = i;
    while (j < str.length && !/\s|\(|\)/.test(str[j])) j++;
    tokens.push(str.slice(i, j));
    i = j;
  }
  return tokens;
}

function parseExpr(tokens, pos) {
  let [left, p1] = parseTerm(tokens, pos);
  pos = p1;
  while (pos < tokens.length && tokens[pos] && tokens[pos].toUpperCase() === 'OR') {
    pos++;
    let [right, p2] = parseTerm(tokens, pos);
    left = { op: 'OR', left, right };
    pos = p2;
  }
  return [left, pos];
}

function parseTerm(tokens, pos) {
  let [left, p1] = parseFactor(tokens, pos);
  pos = p1;
  while (pos < tokens.length && tokens[pos] !== ')' && tokens[pos].toUpperCase() !== 'OR') {
    if (tokens[pos].toUpperCase() === 'AND') pos++;
    if (pos >= tokens.length || tokens[pos] === ')') break;
    let [right, p2] = parseFactor(tokens, pos);
    left = { op: 'AND', left, right };
    pos = p2;
  }
  return [left, pos];
}

function parseFactor(tokens, pos) {
  if (tokens[pos] === '(') {
    let [e, p1] = parseExpr(tokens, pos + 1);
    if (tokens[p1] === ')') p1++;
    return [e, p1];
  }
  const val = (tokens[pos] || '').toLowerCase();
  return [{ op: 'WORD', value: val }, pos + 1];
}

function parseCore(coreStr) {
  if (!coreStr.trim()) return null;
  const tokens = tokenize(coreStr);
  if (tokens.length === 0) return null;
  const [tree] = parseExpr(tokens, 0);
  return tree;
}

// Strips whitespace/hyphens/underscores entirely, so "gift-card", "gift card", and "giftcard"
// all normalize to the same thing for phrase matching. Used only as a second-chance check after
// the literal substring match fails — real listings are inconsistent about hyphenating compound
// words, and users shouldn't have to guess which spelling a given post used.
function stripSeparators(s) {
  return (s || '').replace(/[\s\-_]+/g, '');
}

function evalNode(node, textLower) {
  if (!node) return true;
  if (node.op === 'WORD') return node.value ? textLower.includes(node.value) : true;
  if (node.op === 'PHRASE') {
    if (!node.value) return true;
    if (textLower.includes(node.value)) return true;
    return stripSeparators(textLower).includes(stripSeparators(node.value));
  }
  if (node.op === 'AND') return evalNode(node.left, textLower) && evalNode(node.right, textLower);
  if (node.op === 'OR') return evalNode(node.left, textLower) || evalNode(node.right, textLower);
  return true;
}

function collectWords(node, arr) {
  if (!node) return arr;
  if (node.op === 'WORD' || node.op === 'PHRASE') { if (node.value) arr.push(node.value); return arr; }
  collectWords(node.left, arr);
  collectWords(node.right, arr);
  return arr;
}

// Full parse: returns {tree, must, ignore, positiveWords}
// exactPhrase=true is a genuinely different mode, not a hybrid: the ENTIRE raw input is treated
// as one literal phrase, with no AND/OR/+/-/parentheses parsing applied at all — typing "paid
// study" then means "contains the phrase 'paid study'", not "contains paid AND contains study"
// scattered anywhere in the text. This exists because the implicit-AND-between-bare-words
// default silently changed what people meant to search for; letting them pick the mode instead
// of guessing avoids that.
function parseQuery(raw, { exactPhrase = false } = {}) {
  if (exactPhrase) {
    const phrase = (raw || '').trim();
    const tree = phrase ? { op: 'PHRASE', value: phrase.toLowerCase() } : null;
    return {
      tree, must: [], ignore: [],
      coreWords: phrase ? [phrase.toLowerCase()] : [],
      positiveWords: phrase ? [phrase.toLowerCase()] : [],
      exactPhrase: true, rawPhrase: phrase,
    };
  }
  const { core, must, ignore } = extractMustIgnore(raw);
  let tree = null;
  try { tree = parseCore(core); } catch (e) { tree = null; }
  const coreWords = [...new Set(collectWords(tree, []))];
  const positiveWords = [...new Set([...coreWords, ...must])];
  return { tree, must, ignore, coreWords, positiveWords, exactPhrase: false };
}

// Does a piece of text satisfy the full parsed query (core AND/OR tree, must terms, ignore terms)?
function matchesQuery(parsed, text) {
  const t = (text || '').toLowerCase();
  const mustOk = parsed.must.every(m => t.includes(m));
  const ignoreOk = parsed.ignore.every(g => !t.includes(g));
  const coreOk = parsed.tree ? evalNode(parsed.tree, t) : true;
  return mustOk && ignoreOk && coreOk;
}

// Build a best-effort search string for external platforms / Google-style queries
function toSearchString(parsed) {
  if (parsed.exactPhrase) {
    // Quoted so Google/Serper (and Reddit/Craigslist's own search) treat it as one phrase
    // rather than a bag of words, matching what the user actually asked for.
    return parsed.rawPhrase ? `"${parsed.rawPhrase}"` : '';
  }
  const parts = [];
  function walk(node) {
    if (!node) return;
    if (node.op === 'WORD') { if (node.value) parts.push(node.value); return; }
    walk(node.left); walk(node.right);
  }
  walk(parsed.tree);
  parsed.must.forEach(m => parts.push(`"${m}"`));
  parsed.ignore.forEach(g => parts.push(`-${g}`));
  return parts.join(' ');
}


// ---- Advanced-filter query (what the UI sends) -------------------------------------------------
// The UI sends the Reddit-style fields as separate lists instead of a syntax string:
//   query  = plain words ("gift card"); "quoted text" inside it is kept as a phrase
//   must   = comma list, every term required (AND)
//   any    = comma list, at least one required (OR)
//   ignore = comma list, none may appear
// Multi-word terms are treated as phrases, so "Focus Group" and "Chance to win" work as typed.
function splitList(str) {
  return (str || '').split(',').map(s => s.trim().replace(/"/g, '')).filter(Boolean);
}

function splitBase(str) {
  const out = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(str || ''))) {
    const t = (m[1] || m[2] || '').replace(/"/g, '').trim();
    if (t) out.push(t);
  }
  return out;
}

const nodeFor = t => {
  const v = t.toLowerCase();
  return v.includes(' ') ? { op: 'PHRASE', value: v } : { op: 'WORD', value: v };
};
const chain = (nodes, op) => nodes.reduce((acc, n) => (acc ? { op, left: acc, right: n } : n), null);
const quote = t => (t.includes(' ') ? `"${t}"` : t);

function parseFilters({ query = '', must = '', any = '', ignore = '' } = {}) {
  const baseTerms = splitBase(query);
  const mustTerms = splitList(must);
  const anyTerms = splitList(any);
  const ignoreTerms = splitList(ignore);

  const baseTree = chain(baseTerms.map(nodeFor), 'AND');
  const anyTree = chain(anyTerms.map(nodeFor), 'OR');
  const tree = baseTree && anyTree ? { op: 'AND', left: baseTree, right: anyTree } : (baseTree || anyTree);

  const mustLower = mustTerms.map(t => t.toLowerCase());
  const ignoreLower = ignoreTerms.map(t => t.toLowerCase());
  const coreWords = [...new Set(collectWords(tree, []))];

  // Google-style string (Serper): base words, (a OR "b c"), "must", -"ignore"
  const g = [];
  baseTerms.forEach(t => g.push(quote(t)));
  if (anyTerms.length === 1) g.push(quote(anyTerms[0]));
  else if (anyTerms.length > 1) g.push('(' + anyTerms.map(quote).join(' OR ') + ')');
  mustTerms.forEach(t => g.push(`"${t}"`));
  ignoreTerms.forEach(t => g.push(`-${quote(t)}`));

  // Craigslist's own search: | is OR, - excludes, quotes make phrases
  const c = [];
  baseTerms.forEach(t => c.push(quote(t)));
  if (anyTerms.length === 1) c.push(quote(anyTerms[0]));
  else if (anyTerms.length > 1) c.push('(' + anyTerms.map(quote).join('|') + ')');
  mustTerms.forEach(t => c.push(`"${t}"`));
  ignoreTerms.forEach(t => c.push(`-${quote(t)}`));

  return {
    tree, must: mustLower, ignore: ignoreLower,
    coreWords, positiveWords: [...new Set([...coreWords, ...mustLower])],
    exactPhrase: false,
    searchString: g.join(' ').trim(),
    craigslistString: c.join(' ').trim(),
    isEmpty: !baseTerms.length && !mustTerms.length && !anyTerms.length,
  };
}

module.exports = { parseQuery, parseFilters, matchesQuery, toSearchString, evalNode, collectWords };
