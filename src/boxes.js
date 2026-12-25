'use strict';
// Both kinds of sandboxes behind one door; the first letter of the id decides:
// b… = the owner's on the host (sandbox.js), g… = a guest's (guestbox.js).
// Unknown and malformed ids throw, except in has().
const fs = require('node:fs');
const path = require('node:path');
const { SandboxManager } = require('./sandbox');
const { GuestBoxes, ID } = require('./guestbox');
const paths = require('./paths');

const MAX_RAW = 8 << 20; // output of guest-exec: converted documents are longer than what a model reads
const HOST_ID = /^b[2-9a-hjkmnp-z]{5}$/;

class Boxes {
  // Options of SandboxManager. Guests live in <root>/_guests unless guestRoot is
  // given; socketPath is the control socket guest-exec talks to.
  constructor({ guestRoot, socketPath, runscRoot, lookup, connect, ...o }) {
    this.hosts = new SandboxManager(o);
    this.guests = new GuestBoxes({ root: guestRoot || path.join(o.root, '_guests'), runRoot: path.join(o.runRoot, 'g'), settings: o.settings, log: o.log, socketPath, runscRoot, lookup, connect });
    this.log = o.log || (() => {});
    this.spool = path.join(path.dirname(socketPath || paths.socketPath()), 'stdin'); // see bin/guest-exec
    this.live = { get: id => this._kind(id)?.live.get(id), has: id => !!this._kind(id)?.live.has(id) };
  }

  _kind(id) { return HOST_ID.test(id) ? this.hosts : ID.test(id) ? this.guests : null; }
  side(id) {
    const s = this._kind(id);
    if (!s) throw new Error(`bad sandbox id ${JSON.stringify(id)}`);
    if (!s.has(id)) throw new Error(`no sandbox ${id}`);
    return s;
  }
  isGuest(id) { return this.side(id) === this.guests; }
  _host(id, what) {
    if (this.isGuest(id)) throw new Error(`${what}: not for guest boxes`);
    return this.hosts;
  }

  get root() { return this.hosts.root; }
  get onAsk() { return this.hosts.onAsk; }
  set onAsk(fn) { this.hosts.onAsk = fn; } // guests never cause a question

  has(id) { return !!this._kind(id)?.has(id); }
  create(o) { return this.hosts.create(o); }
  createGuest(o) { return this.guests.createGuest(o); }
  scratch() { return this.hosts.scratch(); }
  async configure(id, profile) {
    if (!this.isGuest(id)) throw new Error('configure: only guest boxes have a profile');
    return this.guests.configure(id, profile);
  }
  list({ owner } = {}) {
    if (owner !== undefined) return this.guests.list({ owner });
    return [...this.hosts.list(), ...this.guests.list()].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }
  save(meta) { return this.side(meta.id).save(meta); }

  inside(id) { return this.isGuest(id) ? this.guests.inside(id) : { work: this.hosts.work(id), inbox: this.hosts.inbox(id) }; }
  runner(id) { return this.isGuest(id) ? this.guests.runner(id) : null; }
  async shellArgv(id) { return this._host(id, 'shell').shellArgv(id); }
  async start(id) { return this._host(id, 'start').start(id); }
  async publish(id, ...a) { return this._host(id, 'publish').publish(id, ...a); }

  // One side failing must not keep the other from working.
  async _both(what, ...a) {
    for (const s of [this.hosts, this.guests]) {
      try { await s[what](...a); } catch (e) { this.log(`[boxes] ${what} ${s === this.guests ? 'guests' : 'sandboxes'}: ${e.message}`); }
    }
  }
  recover() { return this._both('recover'); }
  async sweep(now = Date.now()) {
    await this._both('sweep', now);
    for (const f of fs.existsSync(this.spool) ? fs.readdirSync(this.spool) : []) { // callers that were killed
      const file = path.join(this.spool, f);
      if (now - (fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? now) > 3600e3) fs.rmSync(file, { force: true });
    }
  }
  close() { try { this.hosts.close(); } finally { this.guests.close(); } }
  // Server side of bin/guest-exec. args.stdin: name of a file in the spool.
  async guestExec({ id, argv, stdin }, { signal } = {}) {
    if (!this.isGuest(id)) throw new Error(`${id} is not a guest box`);
    if (!Array.isArray(argv) || !argv.length || !argv.every(a => typeof a === 'string')) throw new Error('argv: a list of strings');
    let stdinFd;
    if (stdin) {
      if (!/^[0-9a-f]{32}$/.test(stdin)) throw new Error('bad stdin file');
      const file = path.join(this.spool, stdin);
      stdinFd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      fs.unlinkSync(file);
    }
    try {
      const r = await this.guests.exec(id, { argv, stdinFd, signal, raw: true, maxOutput: MAX_RAW });
      return { ...r, output: r.output.toString('base64') };
    } finally { if (stdinFd !== undefined) fs.closeSync(stdinFd); }
  }
  guestStatus() { return this.guests.status(); }
}

for (const m of ['dir', 'work', 'home', 'inbox', 'runDir', 'host', 'meta', 'patch', 'netMode']) {
  Boxes.prototype[m] = function (id, ...a) { return this.side(id)[m](id, ...a); };
}
for (const m of ['size', 'exec', 'hostUnit', 'startJob', 'jobs', 'jobLogs', 'stopJob', 'stat', 'readFile', 'writeFile', 'listDir', 'tree', 'decide', 'stop', 'remove']) {
  Boxes.prototype[m] = async function (id, ...a) { return this.side(id)[m](id, ...a); };
}
Boxes.prototype.addInbox = function (id, ...a) { return this.side(id).addInbox(id, ...a); };

module.exports = { Boxes };
