'use strict';
// Per-sandbox egress proxy. A sandbox has its own network namespace with only
// a loopback device; the single way out is this HTTP proxy on a unix socket.
// It resolves names itself, refuses private addresses (host loopback, LAN,
// link-local, CGNAT) and connects to the address it checked, so DNS rebinding
// does not help. Whether a public host is allowed is up to `decide`.
const dns = require('node:dns/promises');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const PORTS = new Set([80, 443]);
const blocked = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(a, p, 'ipv4');
const publicV6 = new net.BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6'); // global unicast only: drops ::1, fc00::/7, fe80::/10, ::ffff:0:0/96, 64:ff9b::/96
const tunnelV6 = new net.BlockList();    // ranges that embed an IPv4 address
tunnelV6.addSubnet('2002::', 16, 'ipv6');
tunnelV6.addSubnet('2001::', 32, 'ipv6');

function isPublicIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return !blocked.check(ip, 'ipv4');
  if (v === 6) return publicV6.check(ip, 'ipv6') && !tunnelV6.check(ip, 'ipv6');
  return false;
}

// Host names that must never leave the machine, whatever DNS says.
function isLocalName(host) {
  return !host.includes('.') || /(^|\.)(localhost|local|lan|home|internal|intranet|arpa|onion)$/.test(host);
}

function matchesDomain(list, host) {
  return list.some(p => (p.startsWith('*.') ? host.endsWith(p.slice(1)) : host === p));
}

// Syntax-only check: nothing is looked up yet.
function cleanHost(host) {
  const h = host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (net.isIP(h)) {
    if (!isPublicIp(h)) throw new Error('private address');
  } else if (!/^[a-z0-9._-]{1,253}$/.test(h) || isLocalName(h)) throw new Error('local or invalid host name');
  return h;
}

async function resolvePublic(host, lookup = dns.lookup) {
  const h = cleanHost(host);
  if (net.isIP(h)) return { host: h, ip: h };
  const addrs = await lookup(h, { all: true });
  const ok = addrs.map(a => a.address).filter(isPublicIp);
  if (!ok.length) throw new Error('resolves to a private address');
  return { host: h, ip: ok.find(a => net.isIPv4(a)) || ok[0] };
}

// decide(host, port) => Promise<boolean>; record({host, port, ok, why}) logs it.
function createProxy({ decide, record = () => {}, lookup, connect = net.connect }) {
  async function admit(host, port) {
    if (!PORTS.has(port)) throw new Error(`port ${port} is not allowed`);
    // Decide before resolving: a DNS query for a made-up name would already
    // carry data out of the sandbox.
    if (!(await decide(cleanHost(host), port))) throw new Error('denied by policy');
    return resolvePublic(host, lookup);
  }
  const refuse = (host, port, e) => {
    record({ host, port, ok: false, why: e.message });
    return `agentbot egress: ${host}:${port} blocked (${e.message})\n`;
  };

  const server = http.createServer(async (req, res) => {
    let u;
    try { u = new URL(req.url); if (u.protocol !== 'http:') throw new Error(); }
    catch { res.writeHead(400).end('absolute http:// URL required\n'); return; }
    const port = Number(u.port || 80);
    try {
      const r = await admit(u.hostname, port);
      record({ host: r.host, port, ok: true });
      const headers = { ...req.headers, host: u.host };
      delete headers['proxy-connection'];
      delete headers['proxy-authorization'];
      const up = http.request({ host: r.ip, port, method: req.method, path: u.pathname + u.search, headers, setHost: false }, ur => {
        res.writeHead(ur.statusCode, ur.headers);
        ur.pipe(res);
      });
      up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end('upstream error\n')));
      res.on('close', () => up.destroy());
      req.pipe(up);
    } catch (e) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end(refuse(u.hostname, port, e));
    }
  });

  server.on('connect', async (req, sock, head) => {
    sock.on('error', () => sock.destroy());
    const m = /^(\[[0-9a-f:.]+\]|[^:]+):(\d{1,5})$/i.exec(req.url);
    if (!m) return sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    const port = Number(m[2]);
    try {
      const r = await admit(m[1], port);
      if (sock.destroyed) return;
      const up = connect(port, r.ip);
      up.once('connect', () => {
        record({ host: r.host, port, ok: true });
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) up.write(head);
        up.pipe(sock);
        sock.pipe(up);
      });
      up.on('error', () => (up.connecting === false && sock.bytesWritten ? sock.destroy() : sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')));
      up.on('close', () => sock.destroy());
      sock.on('close', () => up.destroy());
    } catch (e) {
      const body = refuse(m[1], port, e);
      sock.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    }
    return undefined;
  });
  server.on('clientError', (e, sock) => sock.destroy());
  return server;
}

function listen(server, socketPath) {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  fs.rmSync(socketPath, { force: true });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { fs.chmodSync(socketPath, 0o600); resolve(server); });
  });
}

module.exports = { createProxy, listen, cleanHost, resolvePublic, isPublicIp, isLocalName, matchesDomain };
