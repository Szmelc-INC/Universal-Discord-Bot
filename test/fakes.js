'use strict';
const path = require('node:path');
const { SandboxManager } = require('../src/sandbox');
const { newId } = require('../src/store');

// Boxes over the real host manager and guest boxes that only exist in memory.
function makeBoxes({ root, runRoot, settings }) {
  const host = new SandboxManager({ root, runRoot, settings });
  const items = new Map();
  const calls = [];
  const need = id => items.get(id) || (() => { throw new Error(`no sandbox ${id} in ${root}`); })();
  const guest = {
    meta: id => structuredClone(need(id)), has: id => items.has(id), host: () => null, work: id => `${root}/${id}/work`, dir: id => `${root}/${id}`, inbox: id => `${root}/${id}/inbox`,
    inside: () => ({ work: '/work', inbox: '/inbox' }), runner: id => ['/usr/bin/agentbot', 'guest-exec', id],
    async configure(id, profile) { need(id).profile = profile; calls.push(['configure', id, profile]); },
    addInbox: (id, name) => `${root}/${id}/inbox/${path.basename(String(name)).replace(/[^\w.-]/g, '_')}`,
    exec: async (id, o) => { calls.push(['exec', id, o]); return { code: 0, output: 'out', ms: 1 }; },
    tree: async () => [], size: async () => 0, jobs: async () => [{ name: 'web', command: 'x', active: true }], jobLogs: async () => 'log', stopJob: async id => { calls.push(['stopJob', id]); },
    listDir: async () => [{ dir: false, size: 3, name: 'a.txt' }], readFile: async () => ({ data: Buffer.from('abc'), size: 3, truncated: false }),
    stop: async id => { calls.push(['stop', id]); }, remove: async id => { items.delete(id); }, patch() { throw new Error('not for guests'); },
  };
  const boxes = {
    calls, live: host.live, root,
    set onAsk(fn) { host.onAsk = fn; },
    create: o => host.create(o), scratch: () => host.scratch(), sweep: async () => {}, recover: async () => {}, close: () => host.close(), netMode: id => host.netMode(id),
    createGuest({ name, bot, owner, profile }) {
      const now = new Date().toISOString();
      const m = { id: newId('g'), name, bot, owner, profile, createdAt: now, lastUsedAt: now };
      items.set(m.id, m);
      return m;
    },
    list: ({ owner } = {}) => [...(owner ? [] : host.list()), ...[...items.values()].filter(b => !owner || b.owner === owner).map(b => ({ ...b, running: true }))],
  };
  for (const [k, fn] of Object.entries(guest)) {
    const own = { inside: id => ({ work: host.work(id), inbox: host.inbox(id) }), runner: () => null, configure() { throw new Error('host sandboxes have no profile'); } }[k];
    boxes[k] = (id, ...a) => (String(id).startsWith('g') ? fn(id, ...a) : own ? own(id) : host[k](id, ...a));
  }
  return boxes;
}

module.exports = { makeBoxes };
