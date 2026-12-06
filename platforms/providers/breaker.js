// Tiny circuit breaker for the "light" scrapers (X mirrors, Facebook/LinkedIn/Threads/Instagram
// public pages). These are best-effort: when one returns nothing, the same attempt a minute later
// almost always returns nothing too, and each attempt costs seconds (and Scrape.do credits when
// proxied). After an empty run the scraper is skipped for LIGHT_SKIP_MINUTES (default 20), then
// probed again. Google discovery (Serper) still runs for every platform, so nothing is lost.
const SKIP_MS = (parseInt(process.env.LIGHT_SKIP_MINUTES || '20', 10) || 0) * 60 * 1000;
const openUntil = new Map();

function wrap(name, fn) {
  return async function wrapped(...args) {
    if (SKIP_MS > 0 && Date.now() < (openUntil.get(name) || 0)) {
      console.log(`[${name}] skipped (returned nothing recently; re-probing in ${Math.ceil((openUntil.get(name) - Date.now()) / 60000)} min)`);
      return [];
    }
    const out = await fn(...args);
    if (SKIP_MS > 0) {
      if (!out || out.length === 0) openUntil.set(name, Date.now() + SKIP_MS);
      else openUntil.delete(name);
    }
    return out;
  };
}

module.exports = { wrap };
