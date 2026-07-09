// Collects "families" of env vars like API_KEY, API_KEY_1, API_KEY_2, ...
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

// Round-robin rotator that also remembers which keys recently failed (e.g.
// quota exhausted, wrong plan, revoked) and skips them until every key has
// failed once, at which point it resets and tries all of them again. This
// means one bad/exhausted key in a family of several never silently breaks
// everything — it just gets skipped in favor of the others.
export function makeRotator(keys) {
  const list = keys.slice();
  let idx = 0;
  const failed = new Set();

  function getNext() {
    if (!list.length) return null;
    let attempts = 0;
    while (failed.has(list[idx]) && attempts < list.length) {
      idx = (idx + 1) % list.length;
      attempts++;
    }
    if (attempts === list.length) failed.clear(); // all failed — give everyone another chance
    const key = list[idx];
    idx = (idx + 1) % list.length;
    return key;
  }

  function markFailed(key) {
    failed.add(key);
  }

  return { getNext, markFailed, all: () => list.slice() };
}
