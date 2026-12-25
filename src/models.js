'use strict';
// Every model a session can use. Claude models come from the installed CLI
// (so new ones show up by themselves), web AIs from the local WRAPI server.
// Ids: "claude-opus-5-6", "opus", ... or "wrapi:<driver>", "wrapi:auto[:tag]".
const { writeJson } = require('./store');
const fs = require('node:fs');

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const FALLBACK = [
  ['claude-opus-5-6', 'Opus 5.6'], ['opus', 'Opus'], ['claude-sonnet-5-6', 'Sonnet 5.6'], ['sonnet', 'Sonnet'], ['fable', 'Fable'], ['haiku', 'Haiku'],
].map(([id, label]) => ({ id, label, about: '', engine: 'claude', efforts: EFFORTS }));
const AUTO = [
  ['auto', 'WRAPI auto', 'picks the site by measured quality and limits', 'sam wybiera stronę wg zmierzonej jakości i limitów'],
  ['auto:code', 'WRAPI auto · code', 'best sites for code', 'najlepsze do kodu'],
  ['auto:reasoning', 'WRAPI auto · reasoning', 'best sites for hard questions', 'najlepsze do trudnych pytań'],
  ['auto:long', 'WRAPI auto · long', 'long inputs', 'długie teksty'],
  ['auto:search', 'WRAPI auto · search', 'fresh facts from the web', 'świeże informacje z sieci'],
  ['auto:fast', 'WRAPI auto · fast', 'quickest answer', 'najszybsza odpowiedź'],
].map(([id, label, en, pl]) => ({ id: `wrapi:${id}`, label, about: en, aboutPl: pl, engine: 'wrapi', efforts: [] }));
// WRAPI chains several AIs work on together; offered like models.
const CREWS = {
  council: ['several AIs answer, one merges and notes disagreement', 'kilka AI odpowiada, jedna scala i wskazuje różnice'],
  debate: ['for, against, verdict', 'za, przeciw, werdykt'],
  research: ['splits the question, searches the web, writes a report', 'dzieli pytanie, szuka w sieci, pisze raport'],
  verify: ['checks the claims of a text on the web', 'sprawdza w sieci twierdzenia z tekstu'],
  refine: ['writes, reviews and improves', 'pisze, recenzuje i poprawia'],
  critique: ['names the weaknesses of a text', 'wskazuje słabości tekstu'],
  plan: ['breaks a goal into steps', 'rozbija cel na kroki'],
  draft: ['writes from a task', 'pisze na zadany temat'],
  summarize: ['shortens a text', 'streszcza tekst'],
  translate: ['translates a text', 'tłumaczy tekst'],
};
// What guests may name (Models.forGuests). Only chains that take a question and
// give an answer: others work on a directory, never end, or are the owner's own.
const GUEST_CHAINS = new Set(['council', 'debate', 'research', 'critique', 'refine', 'verify', 'summarize', 'translate', 'plan', 'draft'].map(c => `wrapi:chain/${c}`));
const HIDDEN = new Set(['meta-ai']); // a personal WhatsApp account, not a worker

const engineOf = id => (String(id).startsWith('wrapi:') ? 'wrapi' : 'claude');

// Asks the installed CLI; no prompt is sent. The full list comes from the
// service, which this variable would switch off (leaving four aliases).
async function claudeModels(bin, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: _, ...env }) {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30e3);
  const q = sdk.query({
    prompt: (async function* idle() { await new Promise(r => ctl.signal.addEventListener('abort', r)); })(),
    options: { abortController: ctl, pathToClaudeCodeExecutable: bin, settingSources: [], tools: [], skills: [], strictMcpConfig: true, persistSession: false, env },
  });
  try {
    return (await q.supportedModels()).filter(m => m.value !== 'default').map(m => ({
      id: m.value, label: m.displayName, engine: 'claude',
      about: m.resolvedModel && m.resolvedModel !== m.value ? `${m.description} · ${m.resolvedModel}` : m.description,
      efforts: m.supportsEffort ? m.supportedEffortLevels || EFFORTS : [],
    }));
  } finally { clearTimeout(timer); ctl.abort(); q.close?.(); }
}

async function wrapiSites(url) {
  const r = await fetch(`${url}/v1/models`, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const list = (await r.json()).data.filter(m => !HIDDEN.has(m.id) && !/^(auto|pool)/.test(m.id)).map(m => {
    const w = m.wrapi || {};
    const chain = /^chain\//.test(m.id);
    return {
      id: `wrapi:${m.id}`, label: chain ? `Crew: ${m.id.slice(6)}` : w.label || m.id, engine: 'wrapi', efforts: [], status: chain ? '' : w.status || '',
      login: !(w.login_url === '' && w.login_hint === ''), // works through an account of the owner; also when the server does not say
      about: chain ? CREWS[m.id.slice(6)]?.[0] || w.about || 'WRAPI chain' : [w.status, w.avg_ms && `~${Math.round(w.avg_ms / 1000)} s`].filter(Boolean).join(' · '),
      ...(chain && CREWS[m.id.slice(6)] && { aboutPl: CREWS[m.id.slice(6)][1] }),
    };
  });
  // Crews first: menus show 25 options, and single weak sites matter least.
  return [...list.filter(m => m.id.startsWith('wrapi:chain/')), ...list.filter(m => !m.id.startsWith('wrapi:chain/'))];
}

class Models {
  constructor({ file, claude, wrapi, log = () => {} }) {
    Object.assign(this, { file, load: { claude, wrapi }, log });
    this.at = { claude: 0, wrapi: 0 };
    this.claude = FALLBACK;
    this.sites = [];
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j.claude?.length) this.claude = j.claude; if (j.sites) this.sites = j.sites; } catch { /* first start */ }
  }

  // Stale lists are refreshed in the background; panels never wait for it.
  async refresh(force = false) {
    const due = (k, ms) => force || Date.now() - this.at[k] > ms;
    const jobs = [];
    if (due('claude', 12 * 3600e3)) { this.at.claude = Date.now(); jobs.push(this.load.claude().then(l => { if (l.length) this.claude = l; })); }
    if (due('wrapi', 60e3)) { this.at.wrapi = Date.now(); jobs.push(this.load.wrapi().then(l => { this.sites = l; })); }
    for (const r of await Promise.allSettled(jobs)) if (r.status === 'rejected') this.log(`[models] ${r.reason.message}`);
    if (jobs.length) writeJson(this.file, { claude: this.claude, sites: this.sites });
  }

  list(engine) { this.refresh().catch(() => {}); return [...this.claude, ...AUTO, ...this.sites].filter(m => !engine || m.engine === engine); }
  get(id) { return [...this.claude, ...AUTO, ...this.sites].find(m => m.id === id) || { id, label: id, about: '', engine: engineOf(id), efforts: engineOf(id) === 'claude' ? EFFORTS : [] }; }
  // Allowlist, on top of capabilities: automatic choice, the chains above, and
  // sites the catalog knows to need no login. Without a catalog only automatic.
  forGuests(id) {
    if (AUTO.some(m => m.id === id)) return true;
    const known = this.sites.find(m => m.id === id);
    return !!known && (id.startsWith('wrapi:chain/') ? GUEST_CHAINS.has(id) : known.login === false);
  }

  search(q, limit = 25) {
    q = q.toLowerCase();
    return this.list().filter(m => `${m.id} ${m.label} ${m.about}`.toLowerCase().includes(q)).slice(0, limit);
  }

  // Closest effort the model knows, or undefined when it has none.
  effort(id, wanted) {
    const have = this.get(id).efforts;
    if (!have.length || have.includes(wanted)) return have.length ? wanted : undefined;
    return [...EFFORTS.slice(0, EFFORTS.indexOf(wanted))].reverse().find(e => have.includes(e)) || have[0];
  }
}

module.exports = { Models, claudeModels, wrapiSites, engineOf, AUTO, EFFORTS, GUEST_CHAINS };
