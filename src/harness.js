'use strict';
// The agent harness: turns owner messages into runs, runs into live cards, and
// button clicks back into answers. Discord-agnostic: it only knows "surfaces"
// ({ bot, channelId, post(payload, {replyTo, ping}) => id, edit(id, payload) }).
const path = require('node:path');
const ui = require('./ui');
const cards = require('./cards');
const { newId } = require('./store');
const { systemPrompt } = require('./agent');
const { engineOf } = require('./models');
const { tilde } = require('./hostpath');

const { clip, oneLine, code, plain, lang } = ui;
const ASK_MS = 30 * 60e3;
const NET_ASK_MS = 10 * 60e3;
const MAX_ATTACHMENT = 25 << 20;
const CDN = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

async function download(att) {
  const u = new URL(att.url);
  if (u.protocol !== 'https:' || !CDN.has(u.hostname)) throw new Error('not a Discord attachment');
  if (att.size > MAX_ATTACHMENT) throw new Error('larger than 25 MB');
  const r = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(60e3) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

// Short summary of earlier turns, newest first until the budget is used up.
// Built without a model call, so a continued session costs a few thousand
// tokens instead of re-caching the whole transcript.
function handoff(s, { maxChars, tree = [], recall = true }) {
  const past = s.turns.filter(t => t.status !== 'queued' && t.status !== 'running');
  if (!past.length) return '';
  const cut = (x, n) => { x = String(x || '').trim(); return x.length <= n ? x : `${x.slice(0, n * 0.6)}\n[...]\n${x.slice(-n * 0.4)}`; };
  const files = tree.length ? `Files in the sandbox:\n${tree.join('\n')}` : 'The sandbox is empty.';
  let left = maxChars - Math.min(files.length, maxChars / 4);
  const out = [];
  for (let i = past.length - 1; i >= 0 && left > 200; i--) {
    const t = past[i];
    const newest = i === past.length - 1;
    const block = `## Turn ${t.n}\nOwner: ${cut(t.user, Math.min(left / 3, newest ? 2000 : 600))}\nYou (${t.status}): ${cut(t.answer || t.error, Math.min(left * 0.6, newest ? 4000 : 1200))}`;
    left -= block.length;
    out.unshift(block);
  }
  const skipped = past.length - out.length;
  return `<handoff>\nYou are continuing session ${s.id}. Your context was cleared on purpose to save tokens; this is a shortened record.${skipped ? ` ${skipped} older turn(s) are left out.` : ''}${recall ? ' The history tool returns the full text of any turn.' : ''}\n\n${out.join('\n\n')}\n\n${clip(files, maxChars / 4)}\n</handoff>\n\n`;
}

class Harness {
  // engines: { claude(run), wrapi(run) }, same contract (see agent.js)
  constructor({ settings, sessions, sandboxes, engines, models, hostPaths, budget = async () => null, log = () => {}, tickMs = 500 }) {
    Object.assign(this, { settings, sessions, sandboxes, engines, models, hostPaths, budget, log, tickMs });
    this.queue = [];
    this.running = new Map(); // session id -> run
    this.pending = new Map(); // pid -> waiting question/approval
    this.surfaceFor = async () => { throw new Error('no Discord connection'); }; // (bot, channelId|null) => surface
    sandboxes.onAsk = (meta, host) => this._askNetwork(meta, host);
  }

  L(bot) { return lang(this.settings.get('locale', { bot })); }
  opt(key, s) { return this.settings.get(key, { bot: s.bot, overrides: s.overrides }); }
  look(s) {
    const g = k => this.settings.get(k, { bot: s.bot });
    return { L: this.L(s.bot), color: g('accentColor'), danger: g('dangerColor'), muted: g('mutedColor'), maxCards: g('maxCards'), showActivity: g('showActivity') };
  }

  // ---- entry points -------------------------------------------------------

  // Starts a session, or a new turn when sessionId is given. Resolves as soon
  // as the live card is up; run.done resolves with the finished turn.
  async submit({ surface, prompt, files = [], sessionId, turnRef, sandboxId, quoted, replyTo, overrides = {}, notes = [], hostPath, hostAccess }) {
    prompt = String(prompt || '').trim();
    if (!prompt && !files.length) throw new Error('empty prompt');
    if (!prompt) prompt = 'Look at the attached files.';
    let s = null;
    if (sessionId) {
      s = this.sessions.get(sessionId);
      if (!s) throw new Error(`no session ${sessionId}`);
      Object.assign(s.overrides, overrides);
      if (!this.sandboxes.has(s.sandboxId)) s.sandboxId = this.sandboxes.create({ bot: s.bot, name: clip(s.title, 48) }).id;
    } else {
      if (sandboxId) this.sandboxes.meta(sandboxId);
      const box = sandboxId || this.sandboxes.create({ bot: surface.bot, name: clip(oneLine(prompt), 48), host: this._where(surface.bot, hostPath, hostAccess) }).id;
      s = this.sessions.create({ bot: surface.bot, sandboxId: box, channelId: surface.channelId, title: clip(oneLine(prompt), 80), overrides });
    }

    notes = [...notes];
    for (const f of files.slice(0, 10)) {
      try { notes.push(`- ${this.sandboxes.addInbox(s.sandboxId, f.name, f.data || await download(f))}`); }
      catch (e) { notes.push(`- ${f.name}: could not be fetched (${e.message})`); }
    }
    const turn = {
      n: s.turns.length + 1, user: prompt, status: 'queued', at: new Date().toISOString(), answer: '', error: null, ms: 0, tools: 0, usage: null, mode: 'new', model: null,
      ...(quoted && { quoted: clip(quoted, 3000) }), ...(turnRef && turnRef < s.turns.length && { turnRef }), ...(notes.length && { files: notes }),
    };
    s.turns.push(turn);
    s.status = 'queued';
    this.sessions.save(s);

    const run = {
      s, turn, surface, replyTo, ctl: new AbortController(), dirty: false, waiting: 0,
      model: this.opt('model', s), effort: this.opt('effort', s),
      live: { phase: 'queued', at: Date.now(), text: '', tools: [], model: null },
    };
    run.done = new Promise(r => { run.finish = r; });
    run.msgId = await surface.post(cards.live(run, this.look(s)), { replyTo });
    this.link(run, run.msgId);
    if (replyTo) this.link(run, replyTo);
    this.queue.push(run);
    this._pump();
    return run;
  }

  // Host directory for a new session: asked for, else the setting, else none.
  // "-" means "a sandbox of its own" even when the setting names a directory.
  _where(bot, asked, access) {
    const dir = asked || this.settings.get('hostPath', { bot });
    if (!dir || dir === '-') return null;
    return { path: this.hostPaths.resolve(dir), ro: (access || this.settings.get('hostAccess', { bot })) === 'read-only' };
  }

  link(run, id) { if (id) this.sessions.link(id, run.s.id, run.turn.n); }

  retry(sessionId, surface, replyTo) {
    const s = this.sessions.get(sessionId);
    const last = s?.turns.at(-1);
    if (!last) throw new Error('nothing to retry');
    return this.submit({ surface, sessionId, prompt: last.user, quoted: last.quoted, notes: last.files, replyTo });
  }

  stop(sessionId) {
    let n = 0;
    for (const run of [...this.queue, ...this.running.values()]) {
      if (sessionId && run.s.id !== sessionId) continue;
      n++;
      run.live.phase = 'stopping';
      run.dirty = true;
      run.ctl.abort();
      if (this.queue.includes(run)) {
        this.queue.splice(this.queue.indexOf(run), 1);
        this._finish(run, { ok: false, error: 'aborted', text: '' });
      }
    }
    return n;
  }

  async remove(sessionId, { sandbox = false } = {}) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`no session ${sessionId}`);
    const run = this.running.get(sessionId);
    this.stop(sessionId);
    await run?.done;
    this.sessions.remove(sessionId);
    if (sandbox && this.sandboxes.has(s.sandboxId) && !this.sessions.list({ limit: Infinity }).some(o => o.sandboxId === s.sandboxId)) await this.sandboxes.remove(s.sandboxId);
  }

  transcript(s) {
    return [`# ${s.title}`, `Session ${s.id} · bot ${s.bot} · sandbox ${s.sandboxId} · ${s.createdAt}`,
      ...s.turns.map(t => `\n## ${t.n}. ${t.at}\n\n**Owner:**\n\n${t.user}\n\n**${s.bot}** (${t.status}${t.model ? `, ${t.model}` : ''}):\n\n${t.answer || t.error || ''}`)].join('\n');
  }

  history(s, n) {
    if (!n) return s.turns.map(t => `${t.n}. [${t.status}] ${clip(oneLine(t.user), 100)}`).join('\n') || '(no turns)';
    const t = s.turns[n - 1];
    if (!t) throw new Error(`no turn ${n}`);
    return `Owner:\n${t.user}\n\nYou (${t.status}):\n${t.answer || t.error || ''}`;
  }

  // ---- running --------------------------------------------------------------

  _pump() {
    while (!this.closing && this.running.size < this.settings.get('maxConcurrent')) {
      const i = this.queue.findIndex(r => !this.running.has(r.s.id));
      if (i < 0) return;
      const [run] = this.queue.splice(i, 1);
      this.running.set(run.s.id, run);
      this._execute(run).catch(e => { this.log(`[harness] ${run.s.id}: ${e.stack}`); return { ok: false, error: e.message, text: '' }; })
        .then(res => this._finish(run, res));
    }
  }

  _mode(s) {
    const prev = s.turns.at(-2);
    if (!prev) return 'new';
    const mode = this.opt('continueMode', s);
    // Only a Claude transcript that includes the previous turn can be resumed.
    if (mode === 'clear' || !s.sdkSessionId || prev.engine !== 'claude' || engineOf(this.opt('model', s)) !== 'claude') return 'clear';
    if (mode === 'resume') return 'resume';
    const warm = Date.now() - Date.parse(s.lastRunAt || 0) < this.opt('resumeWindowMin', s) * 60e3;
    return warm && prev.modelSetting === this.opt('model', s) ? 'resume' : 'clear';
  }

  async _execute(run) {
    const { s, turn } = run;
    const L = this.L(s.bot);
    const engine = engineOf(run.model);
    turn.engine = engine;
    const host = this.sandboxes.host(s.sandboxId);
    if (engine === 'wrapi' && host && !run.model.startsWith('wrapi:chain/') && !this.sandboxes.meta(s.sandboxId).webOk) {
      const go = await this._approve(run, L('Send this directory to web AIs?', 'Wysyłać ten katalog do webowych AI?'),
        `${code(tilde(host.path), 200)}\n${L('WRAPI models run on other companies\' sites (ChatGPT, Google, DeepAI, …). They will see whatever files they read. Files that look like secrets are left out.', 'Modele WRAPI działają na stronach innych firm (ChatGPT, Google, DeepAI, …). Zobaczą każdy plik, który przeczytają. Pliki wyglądające na sekrety są pomijane.')}`, L('Allow for this directory', 'Pozwól dla tego katalogu'));
      if (!go) return { ok: false, error: 'aborted', text: '' };
      this.sandboxes.patch(s.sandboxId, { webOk: true });
    }
    const usage = engine === 'claude' ? await this.budget() : null;
    const limit = this.settings.get('budgetStopPct');
    if (usage && limit < 100 && Math.max(usage.d7, usage.h5) >= limit) {
      const go = await this._approve(run, L('Claude usage is high', 'Wysokie zużycie Claude'), `7d **${Math.round(usage.d7)}%** · 5h **${Math.round(usage.h5)}%**`, L('Run anyway', 'Odpal mimo to'));
      if (!go) return { ok: false, error: 'aborted', text: '' };
    }

    s.status = turn.status = 'running';
    turn.modelSetting = run.model;
    run.live.phase = 'running';
    run.live.at = Date.now();
    this.sessions.save(s);
    let deadline = Date.now() + this.opt('runTimeoutMin', s) * 60e3;
    let lastEdit = 0;
    let editing = false;
    const tick = setInterval(async () => {
      if (run.waiting) deadline += this.tickMs; // time spent waiting for the owner is free
      else if (Date.now() > deadline && !run.timedOut) { run.timedOut = true; run.ctl.abort(); }
      if (!run.dirty || editing || Date.now() - lastEdit < this.settings.get('liveEditMs')) return;
      run.dirty = false;
      editing = true;
      lastEdit = Date.now();
      run.edit = run.surface.edit(run.msgId, cards.live(run, this.look(s))).catch(e => this.log(`[harness] live edit: ${e.message}`)).finally(() => { editing = false; });
    }, this.tickMs);
    run.dirty = true;

    const attempt = async mode => {
      turn.mode = mode;
      const tree = mode === 'clear' ? await this.sandboxes.tree(s.sandboxId).catch(() => []) : [];
      const prompt = [
        mode === 'clear' && handoff(s, { maxChars: engine === 'wrapi' ? Math.min(3000, this.opt('handoffChars', s)) : this.opt('handoffChars', s), tree, recall: engine === 'claude' }),
        turn.turnRef && `(The owner is replying to turn ${turn.turnRef}, not to the latest one.)\n\n`,
        turn.quoted && `The owner is replying to this earlier message:\n<quoted>\n${turn.quoted}\n</quoted>\n\n`,
        turn.files && `Attached files (read-only):\n${turn.files.join('\n')}\n\n`,
        turn.user,
      ].filter(Boolean).join('');
      if (run.ctl.signal.aborted) return { ok: false, error: 'aborted', text: '' }; // stopped while preparing
      const persona = this.opt('persona', s);
      const locale = this.settings.get('locale', { bot: s.bot });
      return this.engines[engine]({
        work: this.sandboxes.work(s.sandboxId), inbox: this.sandboxes.inbox(s.sandboxId), files: !!turn.files, readOnly: !!host?.ro, timeoutMin: this.opt('runTimeoutMin', s), persona, locale,
        id: s.sandboxId, box: this.sandboxes, cwd: this.sandboxes.dir(s.sandboxId), prompt, resume: mode === 'resume' ? s.sdkSessionId : null,
        model: run.model, effort: this.models.effort(run.model, run.effort), maxTurns: this.opt('maxTurns', s), signal: run.ctl.signal,
        system: systemPrompt({
          label: this.label?.(s.bot) || s.bot, persona, host, work: this.sandboxes.work(s.sandboxId), inbox: this.sandboxes.inbox(s.sandboxId),
          netMode: this.sandboxes.netMode(s.sandboxId), locale,
        }),
        policy: tool => this._policy(s, tool),
        approve: (tool, input) => this._approve(run, `${L('Allow', 'Pozwolić na')} ${plain(tool.replace(/^mcp__\w+?__/, ''))}?`, ui.fence(clip(input.command || input.url || input.query || JSON.stringify(input, null, 2), 1500))),
        ask: qs => this._ask(run, qs),
        out: { card: c => this._card(run, c), file: f => this._file(run, f) },
        history: n => this.history(s, n),
        onEvent: e => this._event(run, e),
      });
    };
    try {
      const mode = this._mode(s);
      let res = await attempt(mode);
      // The transcript may be gone (cleaned up, other machine): fall back once.
      if (!res.ok && mode === 'resume' && !run.ctl.signal.aborted && !run.live.tools.length && /conversation|session/i.test(res.error || '')) res = await attempt('clear');
      return res;
    } finally {
      clearInterval(tick);
      await run.edit;
    }
  }

  _policy(s, tool) {
    if (tool === 'WebSearch') return this.opt('toolWebSearch', s);
    if (tool === 'WebFetch') return this.opt('toolWebFetch', s);
    if (tool === 'mcp__box__exec') return this.opt('toolExec', s);
    return 'allow'; // files in the sandbox, history, cards
  }

  _event(run, e) {
    const v = run.live;
    if (e.type === 'init') v.model = e.model;
    else if (e.type === 'text_start') v.text = '';
    else if (e.type === 'text') v.text += e.delta;
    else if (e.type === 'tool') v.tools.push({ id: e.id, name: e.name, arg: e.arg, done: false });
    else if (e.type === 'tool_end') { const t = v.tools.find(x => x.id === e.id); if (t) Object.assign(t, { done: true, error: e.error }); }
    else return;
    run.dirty = true;
  }

  async _finish(run, res) {
    const { s, turn } = run;
    turn.ms = Date.now() - run.live.at;
    turn.status = res.ok ? 'done' : run.timedOut ? 'failed' : res.error === 'aborted' ? 'stopped' : 'failed';
    turn.error = res.ok ? null : run.timedOut ? 'timeout' : res.error;
    turn.answer = res.text || run.live.text || '';
    turn.tools = run.live.tools.length;
    turn.log = run.live.tools.slice(-60).map(t => `${t.done && !t.error ? '+' : '!'} ${t.name} ${t.arg}`);
    Object.assign(turn, { usage: res.usage || null, cost: res.cost || 0, model: res.model || run.model });
    if (res.sdkSessionId) s.sdkSessionId = res.sdkSessionId;
    s.lastRunAt = new Date().toISOString();
    s.status = this.queue.some(r => r.s === s) ? 'queued' : turn.status;
    this.sessions.save(s);
    for (const [pid, p] of this.pending) if (p.run === run) this._settle(pid, null);
    try {
      const look = this.look(s);
      const payloads = cards.answer(run, look);
      let first = 0;
      if (turn.ms < this.opt('notifyAfterSec', s) * 1000) { await run.surface.edit(run.msgId, payloads[0]); first = 1; }
      else await run.surface.edit(run.msgId, cards.done(run, look)).catch(() => {});
      for (const p of payloads.slice(first)) this.link(run, await run.surface.post(p, { replyTo: run.replyTo, ping: first === 0 }));
    } catch (e) { this.log(`[harness] ${s.id}: could not deliver the answer: ${e.message}`); }
    if (this.running.get(s.id) === run) this.running.delete(s.id);
    run.finish(turn);
    this._pump();
  }

  // ---- owner in the loop ------------------------------------------------------

  // Posts an interactive card and waits. Resolves with the raw value, or null.
  async request({ surface, run = null, build, timeoutMs = ASK_MS }) {
    const pid = newId('p');
    const entry = { run, build: d => build(pid, d), surface };
    const answer = new Promise(resolve => { entry.resolve = resolve; });
    entry.timer = setTimeout(() => this._settle(pid, null), timeoutMs);
    entry.timer.unref();
    this.pending.set(pid, entry);
    if (run) { run.waiting++; run.live.phase = 'waiting'; run.dirty = true; }
    try {
      entry.msgId = await surface.post(entry.build(undefined));
      if (run) this.link(run, entry.msgId);
      return await answer;
    } catch (e) { this._settle(pid, null); throw e; }
    finally {
      if (run && --run.waiting === 0 && run.live.phase === 'waiting') { run.live.phase = 'running'; run.dirty = true; }
    }
  }

  _settle(pid, value, shown = value) {
    const p = this.pending.get(pid);
    if (!p) return false;
    this.pending.delete(pid);
    clearTimeout(p.timer);
    p.resolve(value);
    if (p.msgId) p.surface.edit(p.msgId, p.build(shown)).catch(() => {});
    return true;
  }

  // Click / select / free text for a pending card. False = expired.
  answer(pid, { value, text }) {
    const p = this.pending.get(pid);
    if (!p) return false;
    if (text !== undefined) return p.freeText ? this._settle(pid, { text }, text) : false;
    const shown = p.labels ? [].concat(value).map(v => p.labels[v]).filter(Boolean).join(', ') : value;
    return this._settle(pid, { value }, shown);
  }

  pendingByMessage(id) { for (const [pid, p] of this.pending) if (p.msgId === id && p.freeText) return pid; return null; }

  async _choose(opts, choices, extra = {}) {
    const labels = Object.fromEntries(choices.map(c => [c.value, c.label]));
    const p = this.request({ ...opts, build: (pid, decided) => { const e = this.pending.get(pid); if (e) e.labels = labels; return cards.approval({ ...extra, choices, pid, decided, color: this.look({ bot: opts.surface.bot }).color, L: this.L(opts.surface.bot) }); } });
    return (await p)?.value ?? null;
  }

  async _approve(run, title, detail, yes) {
    const L = this.L(run.s.bot);
    return (await this._choose({ surface: run.surface, run }, [
      { label: yes || L('Allow', 'Pozwól'), value: 'yes', style: 'success' }, { label: L('Deny', 'Odmów'), value: 'no', style: 'danger' },
    ], { title, detail })) === 'yes';
  }

  async _askNetwork(meta, host) {
    const run = [...this.running.values()].find(r => r.s.sandboxId === meta.id) || null;
    const surface = run?.surface || await this.surfaceFor(meta.bot, null);
    const L = this.L(surface.bot);
    return this._choose({ surface, run, timeoutMs: NET_ASK_MS }, [
      { label: L('Allow here', 'Pozwól tutaj'), value: 'sandbox', style: 'success' },
      { label: L('Always allow', 'Zawsze pozwalaj'), value: 'global' },
      { label: L('Deny', 'Odmów'), value: 'deny', style: 'danger' },
    ], { title: L('Network access', 'Dostęp do sieci'), detail: `${L('Sandbox', 'Sandbox')} ${code(meta.id)} → **${plain(host)}**` });
  }

  async _ask(run, questions) {
    const answers = {};
    for (const [i, q] of questions.entries()) {
      const r = await this.request({
        surface: run.surface, run,
        build: (pid, decided) => {
          const e = this.pending.get(pid);
          if (e) { e.freeText = true; e.labels = q.options.map(o => o.label); }
          return cards.question({ q, pid, decided, ...this.look(run.s), step: questions.length > 1 ? `${i + 1}/${questions.length}` : '' });
        },
      });
      if (!r) return null;
      answers[q.question] = r.text ?? [].concat(r.value).map(v => q.options[v].label).join(', ');
    }
    return answers;
  }

  async _card(run, c) {
    const { s } = run;
    const files = [];
    for (const [i, p] of (c.images || []).entries()) {
      const f = await this.sandboxes.readFile(s.sandboxId, p);
      if (f.truncated) throw new Error(`${p}: larger than 8 MB`);
      files.push({ name: `${i}-${path.basename(p).replace(/[^\w.-]/g, '_')}`, attachment: f.data });
    }
    const cid = newId('c');
    const card = { title: c.title, body: c.body, buttons: c.buttons || [] };
    if (card.buttons.length) {
      s.cards[cid] = card;
      const keys = Object.keys(s.cards);
      for (const k of keys.slice(0, -30)) delete s.cards[k];
      this.sessions.save(s);
    }
    this.link(run, await run.surface.post(cards.agentCard({ ...card, images: files.map(f => f.name), files, sid: s.id, cid, color: this.look(s).color })));
  }

  async _file(run, { path: p, caption }) {
    const f = await this.sandboxes.readFile(run.s.sandboxId, p, { max: 10 << 20 });
    if (f.truncated) throw new Error('larger than 10 MB');
    const name = path.basename(p).replace(/[^\w.-]/g, '_') || 'file';
    this.link(run, await run.surface.post(ui.card([caption && ui.text(caption), ui.file(name)], { color: this.look(run.s).color, files: [{ name, attachment: f.data }] })));
  }

  async close() {
    this.closing = true;
    const runs = [...this.running.values()];
    this.stop();
    await Promise.race([Promise.all(runs.map(r => r.done)), new Promise(r => setTimeout(r, 8000).unref())]);
  }
}

module.exports = { Harness, handoff, download };
