'use strict';
const { TMP } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const ipc = require('../src/ipc');

const sock = path.join(TMP, 'ipc', 'a.sock');

test('socket protocol: request/response, errors, perms, abort, stale socket', async t => {
  let aborted = false;
  const server = await ipc.createServer(sock, async (op, args, { signal }) => {
    if (op === 'echo') return args;
    if (op === 'boom') throw Object.assign(new Error('kaput'), { code: 'EKAPUT' });
    if (op === 'hang') return new Promise(res => signal.addEventListener('abort', () => { aborted = true; res(null); }));
    throw new Error(`unknown op "${op}"`);
  });
  t.after(() => server.close());

  assert.equal(fs.statSync(sock).mode & 0o777, 0o600, 'socket is 0600');
  assert.equal(fs.statSync(path.dirname(sock)).mode & 0o077, 0, 'socket dir is private');

  assert.deepEqual(await ipc.request(sock, 'echo', { a: 1, s: 'zażółć' }), { a: 1, s: 'zażółć' });
  await assert.rejects(ipc.request(sock, 'boom'), e => e.message === 'kaput' && e.code === 'EKAPUT');
  await assert.rejects(ipc.request(sock, 'nope'), /unknown op/);

  // Raw: several requests on one connection + invalid JSON line.
  const lines = await new Promise((resolve, reject) => {
    const c = net.connect(sock);
    let buf = '';
    c.setEncoding('utf8');
    c.on('data', d => { buf += d; const l = buf.split('\n').filter(Boolean); if (l.length === 3) { c.destroy(); resolve(l.map(x => JSON.parse(x))); } });
    c.on('error', reject);
    c.write('{"id":1,"op":"echo","args":{"x":1}}\nnot json\n{"id":3,"op":"echo","args":{"x":3}}\n');
  });
  assert.equal(lines.find(l => l.id === 1).result.x, 1);
  assert.equal(lines.find(l => l.id === 3).result.x, 3);
  assert.ok(lines.find(l => l.id === null && l.error === 'invalid JSON'));

  // Client timeout closes the connection -> server-side abort signal fires.
  await assert.rejects(ipc.request(sock, 'hang', {}, { timeoutMs: 150 }), /timeout/);
  await new Promise(r => setTimeout(r, 50));
  assert.ok(aborted, 'handler saw abort on client disconnect');

  // A second server on a live socket must refuse (no stealing).
  await assert.rejects(ipc.createServer(sock, () => 1), /another instance/);
});

test('stale socket file is replaced; missing bot reports ENOTRUNNING', async () => {
  const stale = path.join(TMP, 'ipc', 'stale.sock');
  // A leftover file at the socket path with nobody listening (crashed process).
  fs.writeFileSync(stale, '');
  await assert.rejects(ipc.request(stale, 'x'), e => e.code === 'ENOTRUNNING');
  const srv = await ipc.createServer(stale, () => 'ok');
  assert.equal(await ipc.request(stale, 'x'), 'ok');
  await srv.close();
  await assert.rejects(ipc.request(path.join(TMP, 'nope.sock'), 'x'), e => e.code === 'ENOTRUNNING');
});
