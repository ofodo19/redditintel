require('dotenv').config();

const PLATFORMS = {
  web: {
    name: 'General Web',
    mode: 'search',         // Serper (Google SERP)
  },
  university: {
    name: 'University Research',
    mode: 'search',         // Serper with site:edu bias
  },
  craigslist: {
    name: 'Craigslist',
    mode: 'search+fetch',   // Serper for discovery, Firecrawl/ScraperAPI only on explicit expand
    searchDomain: 'craigslist.org',
  },
  x: {
    name: 'X / Twitter',
    mode: 'launcher+search', // launcher always; Serper snippet as a bonus if available
    searchDomain: 'x.com',
  },
  linkedin: {
    name: 'LinkedIn',
    mode: 'launcher+search',
    searchDomain: 'linkedin.com',
  },
  facebook: {
    name: 'Facebook',
    mode: 'launcher+search',
    searchDomain: 'facebook.com',
  },
  bluesky: {
    name: 'Bluesky',
    mode: 'search+fetch',   // public AppView API — real posts, no key required
    searchDomain: 'bsky.app',
  },
  mastodon: {
    name: 'Mastodon',
    mode: 'search+fetch',   // public hashtag timelines on several instances (+ optional token for full-text)
    searchDomain: 'mastodon.social|mastodon.online|fosstodon.org|hachyderm.io|mstdn.social', // Google fallback only
  },
  lemmy: {
    name: 'Lemmy',
    mode: 'search+fetch',   // public post search on several instances
    searchDomain: 'lemmy.world|lemmy.ml|sh.itjust.works|programming.dev|lemmy.ca', // Google fallback only
  },
  instagram: {
    name: 'Instagram',
    mode: 'launcher+search', // light public viewers first, then Serper discovery
    searchDomain: 'instagram.com',
  },
  threads: {
    name: 'Threads',
    mode: 'launcher+search', // light public search first, then Serper discovery
    searchDomain: 'threads.com|threads.net', // Meta moved Threads to threads.com (Apr 2025); Google now indexes .com
  },
};

const COUNTRIES = {
  us: {
    name: 'United States',
    flag: '🇺🇸',
    // Broader coverage of major metros where research / survey / focus-group ads commonly appear
    craigslistCities: [
      'newyork', 'losangeles', 'chicago', 'sfbay', 'seattle', 'boston',
      'austin', 'denver', 'atlanta', 'dallas', 'houston', 'phoenix',
      'portland', 'miami', 'minneapolis', 'sandiego', 'philadelphia',
    ],
    gl: 'us',
  },
  uk: { name: 'United Kingdom', flag: '🇬🇧', craigslistCities: ['london'], gl: 'uk' },
  ca: { name: 'Canada', flag: '🇨🇦', craigslistCities: ['toronto', 'vancouver', 'montreal', 'calgary'], gl: 'ca' },
  au: { name: 'Australia', flag: '🇦🇺', craigslistCities: ['sydney', 'melbourne', 'brisbane', 'perth'], gl: 'au' },
};

// Monthly soft-budget targets for providers that burn paid/limited requests.
// These are targets for the quota tracker to warn against, not hard platform limits.
const PROVIDER_BUDGETS = {
  serper: parseInt(process.env.SERPER_MONTHLY_BUDGET || '1500', 10),
  firecrawl: parseInt(process.env.FIRECRAWL_MONTHLY_BUDGET || '600', 10),
  scraperapi: parseInt(process.env.SCRAPERAPI_MONTHLY_BUDGET || '400', 10),
  scrapedo: parseInt(process.env.SCRAPEDO_MONTHLY_BUDGET || '400', 10), // was sharing the scraperapi bucket; split out now that both providers are active
  proxyscrape: parseInt(process.env.PROXYSCRAPE_MONTHLY_BUDGET || '0', 10), // off by default
  hasdata: parseInt(process.env.HASDATA_MONTHLY_BUDGET || '1000', 10),          // counted in estimated credits, not requests (see hasdata-multi.js)
  scrapecreators: parseInt(process.env.SCRAPECREATORS_MONTHLY_BUDGET || '100', 10), // 1 credit per request; raise to match your trial/plan
  brightdata: parseInt(process.env.BRIGHTDATA_MONTHLY_BUDGET || '0', 10),   // off by default
  scrapingbot: parseInt(process.env.SCRAPINGBOT_MONTHLY_BUDGET || '0', 10), // off by default
};

const KEYS = {
  serper: process.env.SERPER_API_KEY || '',
  firecrawl: process.env.FIRECRAWL_API_KEY || '',
  scraperapi: process.env.SCRAPERAPI_API_KEY || '',
  proxyscrape: process.env.PROXYSCRAPE_API_KEY || '',
  brightdata: process.env.BRIGHTDATA_API_KEY || '',
  scrapingbot: {
    user: process.env.SCRAPINGBOT_USER || '',
    key: process.env.SCRAPINGBOT_API_KEY || '',
  },
};

// Explicit on/off switches per risky provider — default OFF even if a key is present,
// so nothing hits a higher-risk pathway without a deliberate opt-in in .env.
const ENABLE = {
  proxyscrape: process.env.ENABLE_PROXYSCRAPE === 'true',
  brightdata: process.env.ENABLE_BRIGHTDATA === 'true',
  craigslistFetch: process.env.ENABLE_CRAIGSLIST_FETCH !== 'false', // on-demand fetch, default true
};

module.exports = { PLATFORMS, COUNTRIES, PROVIDER_BUDGETS, KEYS, ENABLE };
