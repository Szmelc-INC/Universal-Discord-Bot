'use strict';
// Real isolation tests: bubblewrap + the systemd user manager. Skipped where
// those are missing (CI containers).
const { TMP, OWNER } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { SandboxManager } = require('../src/sandbox');
const { Settings } = require('../src/settings');
const { normalize } = require('../src/config');
const egress = require('../src/egress');

test('egress: only public addresses, on 80 and 443', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.20.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '2002:7f00:1::', '64:ff9b::7f00:1']) assert.equal(egress.isPublicIp(ip), false, ip);
  for (const ip of ['1.1.1.1', '2606:4700::1111']) assert.equal(egress.isPublicIp(ip), true, ip);
  const to = a => async () => a.map(address => ({ address }));
  await assert.rejects(egress.resolvePublic('evil.example.com', to(['192.168.1.1'])), /private/);
  assert.equal((await egress.resolvePublic('Ok.Example.com.', to(['10.0.0.1', '1.2.3.4']))).ip, '1.2.3.4');
  for (const h of ['localhost', 'router', 'nas.local', 'a.internal', 'x y.com']) await assert.rejects(egress.resolvePublic(h, to(['1.1.1.1'])), /local or invalid/, h);
  assert.ok(egress.matchesDomain(['*.b.com', 'a.com'], 'x.b.com'));
  assert.ok(!egress.matchesDomain(['*.b.com', 'a.com'], 'b.com.evil.com'));
  assert.ok(!egress.matchesDomain(['*.b.com'], 'evilb.com'));

  const sock = path.join(TMP, 'proxy.sock');
  const asked = [];
  let lookups = 0;
  const srv = await egress.listen(egress.createProxy({ decide: async h => { asked.push(h); return h === 'rebind.example.com'; }, lookup: async h => { lookups++; return to(['192.168.1.1'])(h); } }), sock);
  const connect = target => new Promise(res => { const c = net.connect(sock, () => c.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`)); let b = ''; c.on('data', d => { b += d; }); c.on('close', () => res(b)); });
  assert.match(await connect('example.com:443'), /^HTTP\/1\.1 403[\s\S]*denied by policy/);
  assert.equal(lookups, 0, 'no DNS query for a denied name');
  assert.match(await connect('rebind.example.com:443'), /private address/);
  assert.match(await connect('example.com:22'), /port 22/);
  assert.match(await connect('127.0.0.1:443'), /private address/);
  assert.deepEqual(asked, ['example.com', 'rebind.example.com'], 'the owner is never asked about private or odd targets');
  srv.close();
});

const usable = fs.existsSync('/usr/bin/bwrap') && fs.existsSync('/usr/bin/socat')
  && spawnSync('/usr/bin/systemd-run', ['--user', '--quiet', '--wait', '--collect', '/usr/bin/true']).status === 0;

test('sandbox isolation, limits, jobs and files', { skip: !usable && 'needs bwrap, socat and a systemd user session' }, async t => {
  // Sockets need a short path; the bot itself uses $XDG_RUNTIME_DIR/agentbot.
  const runRoot = path.join(process.env.XDG_RUNTIME_DIR, `agentbot-test-${process.pid}`);
  const secret = path.join(TMP, 'secret.txt');
  fs.writeFileSync(secret, 'TOPSECRET');
  const settings = new Settings({ file: path.join(TMP, 'sbx-settings.json'), config: normalize({ ownerId: OWNER, settings: { memoryMb: 256, tasksMax: 64, netAllow: [] } }) });
  const m = new SandboxManager({ root: path.join(TMP, 'sbx'), runRoot, settings });
  const { id } = m.create({ name: 'test' });
  t.after(async () => { if (m.has(id)) await m.remove(id); m.close(); fs.rmSync(runRoot, { recursive: true, force: true }); });
  const sh = (command, o) => m.exec(id, { command, ...o });

  let r = await sh(`cat ${secret}; ls -A /home /root /run /etc/shadow 2>&1; cat /proc/1/cmdline | head -c 5; exit 3`);
  assert.equal(r.code, 3);
  assert.doesNotMatch(r.output, /TOPSECRET|\.ssh|shadow:/);
  r = await sh('x=5; echo "${x} $x $$" $HOME');
  assert.match(r.output, /^5 5 \d+ \//, 'variables belong to bash, not to systemd');
  r = await sh('env');
  assert.doesNotMatch(r.output, /DISCORD|TOKEN|DBUS|WAYLAND|XDG_RUNTIME/);
  r = await sh('unshare -U true; touch /usr/x /etc/x; mount -t tmpfs x /mnt; echo done');
  assert.match(r.output, /unshare failed[\s\S]*Read-only file system[\s\S]*done/);

  // host loopback is unreachable, directly and through the proxy
  const host = http.createServer((q, s) => s.end('HOST')).listen(0, '127.0.0.1');
  await new Promise(res => host.once('listening', res));
  const port = host.address().port;
  r = await sh(`curl -sS -m 3 http://127.0.0.1:${port}/; curl -sS -m 3 --noproxy '' -x http://127.0.0.1:3128 http://127.0.0.1:${port}/; curl -sS -m 3 --noproxy '*' https://1.1.1.1/`);
  assert.doesNotMatch(r.output, /HOST/);
  host.close();

  // unknown domain: ask; the answer is remembered for this sandbox
  const asked = [];
  m.onAsk = async (meta, h) => { asked.push(h); return 'deny'; };
  r = await sh('curl -sS -m 5 https://example.com; curl -sS -m 5 https://example.com');
  assert.match(r.output, /403/);
  if (asked.length) assert.deepEqual(asked, ['example.com'], 'asked once, not per request'); // offline machines never get here
  m.patch(id, { netMode: 'off' });
  assert.equal(await m.decide(id, 'pypi.org'), false);

  // symlinks planted by sandboxed code do not lead the bot to host files
  await sh(`ln -s ${secret} link; mkdir -p d; ln -s ${TMP} d/up; mkfifo pipe`);
  await assert.rejects(m.readFile(id, 'link'), /No such file/);
  await assert.rejects(m.readFile(id, `d/up/secret.txt`), /No such file/);
  await assert.rejects(m.readFile(id, 'pipe'), /not a regular file/);
  await m.writeFile(id, 'link', 'x').catch(() => {});
  assert.equal(fs.readFileSync(secret, 'utf8'), 'TOPSECRET');
  await m.writeFile(id, 'a/b/ż.txt', 'zażółć\n');
  assert.equal((await m.readFile(id, 'a/b/ż.txt')).data.toString(), 'zażółć\n');
  assert.ok((await m.listDir(id)).some(e => e.dir && e.name === 'a'));
  const inbox = m.addInbox(id, '../../../evil.sh', 'data');
  assert.equal(path.dirname(inbox), m.inbox(id));
  r = await sh(`cat ${inbox}; echo x > ${inbox}`);
  assert.match(r.output, /data[\s\S]*Read-only/);

  // limits
  r = await sh(`python3 -c "x=b'x'*(1024**3); print('ALLOCATED')"; echo after`);
  assert.doesNotMatch(r.output, /^ALLOCATED$/m);
  assert.match(r.output, /after/, 'only the hungry process dies');
  r = await sh('sleep 60', { timeoutSec: 1 });
  assert.equal(r.timedOut, true);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  assert.equal((await sh('sleep 60', { signal: ac.signal })).aborted, true);

  // jobs, shared loopback between commands, published port
  const job = await m.startJob(id, { name: 'web', command: 'cd a/b && exec python3 -u -m http.server 8765 --bind 127.0.0.1', port: 8765 });
  await sh('for i in $(seq 40); do curl -sf http://127.0.0.1:8765/ >/dev/null && break; sleep 0.1; done');
  assert.match(await (await fetch(`http://127.0.0.1:${job.port}/`)).text(), /%C5%BC\.txt|ż\.txt/);
  assert.match(await m.jobLogs(id, 'web'), /GET \//);
  assert.equal((await m.jobs(id))[0].active, true);
  await m.stopJob(id, 'web');
  assert.equal((await m.jobs(id))[0].active, false);

  await m.remove(id);
  assert.equal(m.has(id), false);
  assert.throws(() => m.dir('../x'), /bad sandbox id/);
});

test('recover() stops leftovers of its own instance only', { skip: !usable && 'needs bwrap, socat and a systemd user session' }, async t => {
  const make = n => new SandboxManager({ root: path.join(TMP, n), runRoot: path.join(TMP, `${n}-run`), settings: new Settings({ file: path.join(TMP, `${n}.json`), config: normalize({ ownerId: OWNER }) }) });
  const [a, b] = [make('inst-a'), make('inst-b')];
  const { id } = a.create({ name: 'mine' });
  t.after(async () => { await a.remove(id).catch(() => {}); a.close(); b.close(); });
  await a.start(id);
  await b.recover();
  assert.ok(await a._holderPid(id), 'another instance left it alone');
  const meta = a.meta(id);
  fs.rmSync(path.join(a.dir(id), 'meta.json')); // deleted while its bot was away
  await a.recover();
  assert.equal(await a._holderPid(id), null);
  a.save(meta);
});
