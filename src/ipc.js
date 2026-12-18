'use strict';
// Local control protocol: newline-delimited JSON over a unix socket.
//   request : {"v":1,"id":<n>,"op":"<name>","args":{...}}\n
//   response: {"id":<n>,"ok":true,"result":...}\n | {"id":<n>,"ok":false,"error":"..."}\n
// A connection may carry several requests; they are handled concurrently.
// If the client disconnects, the AbortSignal passed to the handler fires
// (long-polls like wait-reply use it to clean up).
// Access control = filesystem permissions: dir 0700, socket 0600.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const MAX_LINE = 1 << 20; // 1 MiB per request line
const PROTOCOL_VERSION = 1;

function probe(socketPath) {
  return new Promise(resolve => {
    const s = net.connect(socketPath);
    s.once('connect', () => { s.destroy(); resolve('alive'); });
    s.once('error', e => resolve(e.code));
  });
}

function listenOnce(server, socketPath) {
  return new Promise((resolve, reject) => {
    const onErr = e => { server.off('listening', onOk); reject(e); };
    const onOk = () => { server.off('error', onErr); resolve(); };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(socketPath);
  });
}

// handler(op, args, { signal }) => result (may be async). Throw to reply ok:false.
async function createServer(socketPath, handler, { log = () => {} } = {}) {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const sockets = new Set();

  const server = net.createServer(conn => {
    sockets.add(conn);
    const ac = new AbortController();
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('close', () => { sockets.delete(conn); ac.abort(); });
    conn.on('error', () => {});
    conn.on('data', chunk => {
      buf += chunk;
      if (buf.length > MAX_LINE && !buf.includes('\n')) {
        write(conn, { id: null, ok: false, error: 'request too large' });
        conn.destroy();
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) handleLine(conn, line, ac.signal);
      }
    });
  });

  async function handleLine(conn, line, signal) {
    let req;
    try { req = JSON.parse(line); } catch { return write(conn, { id: null, ok: false, error: 'invalid JSON' }); }
    const id = req.id ?? null;
    if (typeof req.op !== 'string') return write(conn, { id, ok: false, error: 'missing op' });
    try {
      const result = await handler(req.op, req.args && typeof req.args === 'object' ? req.args : {}, { signal });
      write(conn, { id, ok: true, result: result === undefined ? null : result });
    } catch (e) {
      log(`[ipc] ${req.op} failed: ${e.message}`);
      write(conn, { id, ok: false, error: e.message || String(e), code: e.code });
    }
  }

  try {
    await listenOnce(server, socketPath);
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    const state = await probe(socketPath);
    if (state === 'alive') throw new Error(`another instance is listening on ${socketPath}`);
    // Stale socket file left by a dead process: only then unlink.
    if (state === 'ECONNREFUSED' || state === 'ENOENT') {
      try { fs.unlinkSync(socketPath); } catch {}
      await listenOnce(server, socketPath);
    } else {
      throw e;
    }
  }
  fs.chmodSync(socketPath, 0o600);

  return {
    server,
    path: socketPath,
    close() {
      return new Promise(resolve => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      });
    },
  };
}

function write(conn, obj) {
  if (!conn.destroyed) conn.write(JSON.stringify(obj) + '\n');
}

// One request -> one response. timeoutMs = 0 disables the client timeout.
function request(socketPath, op, args = {}, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(socketPath);
    let buf = '';
    let timer = null;
    const done = (err, val) => {
      clearTimeout(timer);
      conn.destroy();
      err ? reject(err) : resolve(val);
    };
    if (timeoutMs > 0) timer = setTimeout(() => done(Object.assign(new Error(`timeout waiting for ${op}`), { code: 'ETIMEDOUT' })), timeoutMs);
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(JSON.stringify({ v: PROTOCOL_VERSION, id: 1, op, args }) + '\n'));
    conn.on('error', e => {
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') {
        done(Object.assign(new Error(`bot is not running (no socket at ${socketPath})`), { code: 'ENOTRUNNING' }));
      } else done(e);
    });
    conn.on('data', chunk => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      let res;
      try { res = JSON.parse(buf.slice(0, nl)); } catch (e) { return done(new Error('invalid response from bot')); }
      if (res.ok) done(null, res.result);
      else done(Object.assign(new Error(res.error || 'request failed'), { code: res.code }));
    });
    conn.on('end', () => done(new Error('connection closed before a response')));
  });
}

module.exports = { createServer, request, probe, PROTOCOL_VERSION, MAX_LINE };
