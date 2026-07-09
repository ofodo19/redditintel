// Collects "families" of env vars like API_KEY, API_KEY_1, API_KEY_2, ...
// or SERPER_API_KEY, SERPER_API_KEY_1, SERPER_API_KEY_2, ...
// Returns a flat array of whatever values are set (empty array if none).
export function collectKeys(prefix) {
  const keys = [];
  if (process.env[prefix]) keys.push(process.env[prefix]);
  let i = 1;
  while (process.env[`${prefix}_${i}`]) {
    keys.push(process.env[`${prefix}_${i}`]);
    i++;
  }
  return keys;
}

// Simple round-robin picker across a key list. Call next() each time you
// need a key — spreads load/quota across all configured keys.
export function makeRotator(keys) {
  let idx = 0;
  return function next() {
    if (!keys.length) return null;
    const k = keys[idx % keys.length];
    idx++;
    return k;
  };
}
