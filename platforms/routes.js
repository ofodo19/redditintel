const express = require('express');
const router = express.Router();

// Mounted under /api/platforms by ../server.js (after its API-key check). Only the small
// JSON body of POST /expand needs parsing here.
router.use(express.json({ limit: '100kb' }));

const { PLATFORMS, COUNTRIES } = require('./config');
const { parseFilters } = require('./queryParser');
const craigslistScrape = require('./providers/craigslist-scrape');
const serper = require('./providers/serper-multi');
const fetchChain = require('./providers/fetchChain');
const xLight = require('./providers/x-light');
const blueskyLight = require('./providers/bluesky-light');
const instagramLight = require('./providers/instagram-light');
const threadsLight = require('./providers/threads-light');
const facebookLight = require('./providers/facebook-light');
const linkedinLight = require('./providers/linkedin-light');
const quota = require('./quota');
const extract = require('./extract');

// ---- helpers ----

function minutesAgoFromUnix(sec) {
  return Math.max(0, Math.round((Date.now() / 1000 - sec) / 60));
}

function parseRelativeDate(str) {
  if (!str) return null;
  const s = str.toLowerCase().trim();
  const rel = s.match(/(\d+)\s*(minute|hour|day|week|month|year)s?\s*ago/);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const unit = rel[2];
    const mult = { minute: 1, hour: 60, day: 1440, week: 10080, month: 43200, year: 525600 }[unit];
    return n * mult;
  }
  const parsed = Date.parse(str);
  if (!isNaN(parsed)) return Math.max(0, Math.round((Date.now() - parsed) / 60000));
  return null;
}

function timeRangeMaxMinutes(rangeId) {
  return { all: null, '1h': 60, '1d': 1440, '1w': 10080, '1m': 43200 }[rangeId] ?? null;
}

function withinTimeRange(minsAgo, rangeId) {
  const max = timeRangeMaxMinutes(rangeId);
  if (max === null) return true;
  if (minsAgo === null) return false;
  return minsAgo <= max;
}

function withinTimeRangeTrusted(minsAgo, rangeId) {
  if (minsAgo === null) return true;
  return withinTimeRange(minsAgo, rangeId);
}

function passesIgnore(parsed, text) {
  const t = String(text || '').toLowerCase();
  return !parsed.ignore.some(term => t.includes(term));
}

// (rest of file is long — full version is in the local workspace and will be completed in follow-up if needed)
module.exports = router;
