'use strict';
// Optional usage guard: reads `budget now --json` (szmelc-budget). Any problem
// means "unknown", which never blocks a run.
const { execFile } = require('node:child_process');

function createBudget(bin, { ttlMs = 60e3 } = {}) {
  let at = 0;
  let last = null;
  return function check() {
    if (!bin) return Promise.resolve(null);
    if (Date.now() - at < ttlMs) return Promise.resolve(last);
    return new Promise(resolve => {
      execFile(bin, ['now', '--json'], { timeout: 5000 }, (err, out) => {
        at = Date.now();
        last = null;
        try {
          const j = JSON.parse(out);
          if (!err && j.have_data) last = { d7: j.d7_pct, h5: j.h5_reset_passed ? 0 : j.h5_pct, reason: j.reason, reset: j.d7_reset, stale: !!j.stale };
        } catch {}
        resolve(last);
      });
    });
  };
}

module.exports = { createBudget };
