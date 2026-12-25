'use strict';
// Inbound log: every accepted message/command is appended as one JSON line to
// inbox.jsonl (tail-able by any agent) and kept in an in-memory ring buffer so
// wait-reply can check the backlog before blocking (no send/reply race).
const fs = require('node:fs');
const path = require('node:path');

const newer = (a, b) => (b ? BigInt(a) > BigInt(b) : true); // snowflake compare

function matches(entry, f) {
  if (f.after && !newer(entry.id, f.after)) return false;
  if (f.channelId && entry.channelId !== f.channelId) return false;
  if (f.bot && entry.bot && entry.bot !== f.bot) return false;
  if (f.authorIds && !f.authorIds.includes(entry.author?.id)) return false;
  if (f.kinds && !f.kinds.includes(entry.kind)) return false;
  return true;
}

class Inbox {
  constructor(file, { backlog = 500 } = {}) {
    this.file = file;
    this.max = backlog;
    this.ring = [];
    this.waiters = new Set();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this._loadTail();
  }

  _loadTail() {
    let text;
    try { text = fs.readFileSync(this.file, 'utf8'); } catch { return; }
    const lines = text.split('\n').filter(Boolean).slice(-this.max);
    for (const l of lines) {
      try { this.ring.push(JSON.parse(l)); } catch {}
    }
  }

  append(entry) {
    const e = { ts: new Date().toISOString(), ...entry };
    fs.appendFileSync(this.file, JSON.stringify(e) + '\n', { mode: 0o600 });
    this.ring.push(e);
    if (this.ring.length > this.max) this.ring.splice(0, this.ring.length - this.max);
    // Tells the core that a host-side `wait-reply` took this message, so it is
    // an answer to that agent and must not start a session of its own.
    let taken = false;
    for (const w of [...this.waiters]) {
      if (matches(e, w.filter)) { taken = true; w.resolve(e); }
    }
    this.lastTaken = taken ? e.id : null;
    return e;
  }

  recent(filter = {}, limit = 50) {
    return this.ring.filter(e => matches(e, filter)).slice(-limit);
  }

  // Resolves with the first matching entry (backlog first), or null on
  // timeout / abort.
  waitFor(filter = {}, { timeoutMs = 300000, signal } = {}) {
    const hit = this.ring.find(e => matches(e, filter));
    if (hit) return Promise.resolve(hit);
    return new Promise(resolve => {
      const w = { filter, resolve: null };
      const finish = val => {
        clearTimeout(timer);
        this.waiters.delete(w);
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onAbort = () => finish(null);
      w.resolve = finish;
      const timer = setTimeout(() => finish(null), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.add(w);
    });
  }
}

module.exports = { Inbox, matches };
