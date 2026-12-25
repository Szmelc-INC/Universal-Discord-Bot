'use strict';
// .env reader. Values are returned to the caller and NEVER put on process.env,
// so child processes (claude, bwrap, sz) cannot inherit bot tokens.
const fs = require('node:fs');

function parseEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    const q = /^(["'])(.*)\1$/.exec(v);
    if (q) v = q[2];
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

function loadEnv(file) {
  let st;
  try { st = fs.statSync(file); } catch { return {}; }
  // Tokens live here: tighten a too-open file instead of just complaining.
  if (st.mode & 0o077) fs.chmodSync(file, 0o600);
  return parseEnv(fs.readFileSync(file, 'utf8'));
}

module.exports = { parseEnv, loadEnv };
