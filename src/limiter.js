'use strict';
// "At most max per window for each key", in memory. Keeps spam from turning
// into work, replies or Discord rate limits.
class Limiter {
  constructor(max, windowMs, now = Date.now) {
    Object.assign(this, { max, windowMs, now });
    this.hits = new Map(); // key -> times, oldest first
  }

  allow(key = '') {
    const t = this.now();
    const list = (this.hits.get(key) || []).filter(x => x > t - this.windowMs);
    const ok = list.length < this.max;
    if (ok) list.push(t);
    this.hits.set(key, list);
    if (this.hits.size > 1000) for (const [k, l] of this.hits) if (!(l.at(-1) > t - this.windowMs)) this.hits.delete(k);
    return ok;
  }
}

module.exports = { Limiter };
