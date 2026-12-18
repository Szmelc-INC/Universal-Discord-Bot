'use strict';
// Offline docs search over docs/generated/index.json (built from installed
// packages by scripts/gen-docs.js; built lazily on first use if missing).
const fs = require('node:fs');
const { DOCS_INDEX } = require('./paths');

let cache = null;

function build() {
  cache = null;
  // Required lazily so the bot never loads the generator unless needed.
  return require('../scripts/gen-docs').build();
}

function load() {
  if (cache) return cache;
  if (!fs.existsSync(DOCS_INDEX)) build();
  cache = JSON.parse(fs.readFileSync(DOCS_INDEX, 'utf8'));
  return cache;
}

const KIND_BONUS = { class: 3, route: 3, typedef: 2, event: 2, method: 1 };

function search(query, { limit = 8, kind } = {}) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const e of load().entries) {
    if (kind && e.kind !== kind) continue;
    const name = e.name.toLowerCase();
    const last = name.split(/[#.]/).pop();
    const eps = (e.endpoints || []).map(x => `${x.method} ${x.path}`.toLowerCase()).join(' ');
    const desc = (e.desc || '').toLowerCase();
    let score = name === q ? 100 : 0;
    let all = true;
    for (const t of tokens) {
      let s = 0;
      if (last === t) s += 30;
      else if (name.includes(t)) s += 12;
      if (eps.includes(t)) s += 10;
      if (desc.includes(t)) s += 3;
      if (!s) { all = false; break; }
      score += s;
    }
    if (!all) continue;
    score += KIND_BONUS[e.kind] || 0;
    if (e.deprecated) score -= 5;
    scored.push({ score, e });
  }
  scored.sort((a, b) => b.score - a.score || a.e.name.length - b.e.name.length);
  return scored.slice(0, limit).map(x => x.e);
}

function render(e, { examples = true } = {}) {
  const sig = e.kind === 'method' || e.kind === 'route' || e.kind === 'function'
    ? `(${(e.params || []).map(p => p.name).join(', ')})` : '';
  const lines = [`[${e.kind}] ${e.name}${sig}${e.deprecated ? '  (deprecated)' : ''}  <${e.src} ${e.file}>`];
  if (e.endpoints?.length) lines.push(...e.endpoints.map(x => `  ${x.method.padEnd(6)} ${x.path}`));
  if (e.desc) lines.push(`  ${e.desc.split('\n').join('\n  ')}`);
  if (e.signature) lines.push(`  sig: ${e.signature}`);
  if (e.extends) lines.push(`  extends: ${e.extends}`);
  for (const p of e.kind === 'route' ? [] : e.params || []) lines.push(`  param ${p.name}${p.type ? `: ${p.type}` : ''}${p.desc ? ` - ${p.desc}` : ''}`);
  if (e.returns) lines.push(`  returns ${e.returns}`);
  if (e.props?.length) lines.push(...e.props.slice(0, 12).map(p => `  prop ${p}`));
  if (examples && e.examples?.length) lines.push(`  example:\n    ${e.examples[0].split('\n').join('\n    ')}`);
  return lines.join('\n');
}

module.exports = { search, render, load, build };
