'use strict';
// Session store: one JSON file per session plus a message index, so a Discord
// reply can be traced back to the session (and turn) it belongs to.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'; // no 0/o/1/i/l; no "-" (it nests systemd slices)
const ID_RE = /^[a-z][2-9a-hjkmnp-z]{5}$/;
const newId = prefix => prefix + Array.from({ length: 5 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const MAX_INDEX = 20000;

class SessionStore {
  constructor(dir) {
    this.dir = dir;
    this.items = new Map();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json') || !ID_RE.test(f.slice(0, -5))) continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        // A run cannot survive a bot restart.
        for (const x of [s, ...s.turns]) if (x.status === 'running' || x.status === 'queued') x.status = 'interrupted';
        this.items.set(s.id, s);
      } catch { /* a corrupt session must not keep the bot down */ }
    }
    this.indexFile = path.join(dir, 'messages.index');
    try { this.index = new Map(JSON.parse(fs.readFileSync(this.indexFile, 'utf8'))); } catch { this.index = new Map(); }
  }

  // ownerId: whose session it is. Sessions without one are older than guests and
  // belong to the owner of the bots.
  create({ bot, ownerId = null, group = null, sandboxId = null, channelId = null, title = '', overrides = {} }) {
    let id;
    do id = newId('s'); while (this.items.has(id));
    const now = new Date().toISOString();
    const s = { id, bot, ownerId, group, shared: false, sandboxId, channelId, title, status: 'idle', sdkSessionId: null, createdAt: now, updatedAt: now, overrides, turns: [], cards: {} };
    this.items.set(id, s);
    this.save(s);
    return s;
  }

  get(id) { return this.items.get(id) || null; }

  // filter: s => bool, e.g. whose sessions
  list({ bot, limit = 25, filter = () => true } = {}) {
    return [...this.items.values()].filter(s => (!bot || s.bot === bot) && filter(s))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
  }

  save(s) {
    if (!this.items.has(s.id)) return; // deleted while a run was finishing
    s.updatedAt = new Date().toISOString();
    writeJson(path.join(this.dir, `${s.id}.json`), s);
  }

  remove(id) {
    if (!this.items.delete(id)) return false;
    for (const [m, ref] of this.index) if (ref[0] === id) this.index.delete(m);
    this._saveIndex();
    fs.rmSync(path.join(this.dir, `${id}.json`), { force: true });
    return true;
  }

  link(messageId, sessionId, turn) {
    this.index.set(messageId, [sessionId, turn]);
    while (this.index.size > MAX_INDEX) this.index.delete(this._stalest());
    this._saveIndex();
  }

  // Oldest link, those of guests first: they must not push out the owner's.
  _stalest() {
    for (const [m, [id]] of this.index) { const g = this.items.get(id)?.group; if (g && g !== 'owner') return m; }
    return this.index.keys().next().value;
  }

  byMessage(messageId) {
    const ref = this.index.get(messageId);
    const session = ref && this.get(ref[0]);
    return session ? { session, turn: ref[1] } : null;
  }

  _saveIndex() { writeJson(this.indexFile, [...this.index]); }
}

module.exports = { SessionStore, writeJson, newId, ID_RE };
