'use strict';
// Guest boxes with real containers: podman + gVisor + the systemd user manager.
// Skipped where guest/setup.sh has not been run.
// Never call recover() of the facade here: SandboxManager.recover() stops every
// host sandbox it does not know, also those of a bot that runs on this machine.
const { TMP, OWNER } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Boxes } = require('../src/boxes');
const { CEILING } = require('../src/guestbox');
const { Settings } = require('../src/settings');
const { normalize } = require('../src/config');
const { App } = require('../src/app');
const ipc = require('../src/ipc');

const PROFILE = { write: true, net: false, jobs: false, memoryMb: 256, cpuPct: 200, tasksMax: 64, diskMb: 32, execTimeoutSec: 30 };
const runRoot = path.join(process.env.XDG_RUNTIME_DIR || TMP, `agentbot-gtest-${process.pid}`); // sockets need a short path
const socketPath = path.join(runRoot, 'bot.sock');
const settings = new Settings({ file: path.join(TMP, 'g-settings.json'), config: normalize({ ownerId: OWNER, settings: { netAllow: ['ok.example.com'], guestNetAllow: ['ok.example.com'] } }) });
const web = http.createServer((q, s) => s.end(`HELLO ${q.headers.host}`)).listen(0, '127.0.0.1');
const log = [];
const make = (o = {}) => new Boxes({
  root: path.join(TMP, 'boxes'), runRoot, settings, mounts: [], socketPath, log: x => log.push(x),
  lookup: async () => [{ address: '1.2.3.4' }], connect: () => net.connect(web.address().port, '127.0.0.1'), ...o,
});
const b = make();
b.onAsk = async () => assert.fail('a guest caused a question to the owner');
const guest = (profile, owner = '1') => b.createGuest({ name: 't', bot: 'agents', owner, profile: { ...PROFILE, ...profile } }).id;
const sh = (id, command, o) => b.exec(id, { command, ...o });
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Proof that something is dead: a file it keeps writing to stops growing.
const BEAT = 'while :; do echo x >> /work/beat; sleep 0.1; done';
const beat = id => { try { return fs.statSync(path.join(b.work(id), 'beat')).size; } catch { return 0; } };
async function stopped(id) {
  await sleep(400);
  const n = beat(id);
  assert.ok(n > 0, 'it did run');
  await sleep(700);
  assert.equal(beat(id), n, 'it is dead');
}

test.after(async () => {
  for (const m of b.guests.list()) await b.remove(m.id);
  b.close();
  web.close();
  fs.rmSync(runRoot, { recursive: true, force: true });
});

test('boxes: forwarding by id, profiles, failing closed', async () => {
  const h = b.create({ name: 'host' }).id;
  const g = guest({ keepDays: 2 });
  assert.match(h, /^b/);
  assert.match(g, /^g/);
  assert.equal(b.host(g), null);
  assert.deepEqual(b.inside(g), { work: '/work', inbox: '/inbox' });
  assert.equal(b.inside(h).work, b.work(h));
  assert.equal(b.runner(h), null);
  assert.deepEqual(b.runner(g).slice(-3), ['--socket', path.join(b.runDir(g), 'exec', 'sock'), g], 'not the control socket of the bot');
  assert.deepEqual(b.list({ owner: '1' }).map(m => m.id), [g]);
  assert.deepEqual(b.list({ owner: '2' }), []);
  assert.equal(b.list().length, 2);
  for (const id of ['gzzzzz', 'bzzzzz', '../x', '', null, 'g', 'xabcde']) {
    assert.equal(b.has(id), false);
    assert.throws(() => b.meta(id), /no sandbox|bad sandbox id/);
    await assert.rejects(b.exec(id, { command: 'id' }), /no sandbox|bad sandbox id/);
    await assert.rejects(b.remove(id), /no sandbox|bad sandbox id/);
  }
  await assert.rejects(b.shellArgv(g), /not for guest/);
  await assert.rejects(b.publish(g, 80), /not for guest/);
  await assert.rejects(b.configure(h, PROFILE), /only guest/);
  assert.throws(() => b.createGuest({ profile: PROFILE }), /owner/);
  for (const bad of [undefined, {}, { ...PROFILE, memoryMb: 1e6 }, { ...PROFILE, diskMb: '32' }, { ...PROFILE, tasksMax: undefined }]) {
    assert.throws(() => b.createGuest({ owner: '1', profile: bad }), /profile/);
  }
  assert.equal(b.netMode(g), 'off');
  await b.configure(g, { ...PROFILE, net: true });
  assert.equal(b.netMode(g), 'allowlist');
  assert.equal(b.meta(g).profile.keepDays, 2);
  assert.equal(await b.decide(g, 'ok.example.com'), true);
  assert.equal(await b.decide(g, 'other.example.com'), false);
  await b.configure(g, PROFILE);
  assert.equal(await b.decide(g, 'ok.example.com'), false);

  const off = make({ guestRoot: path.join(TMP, 'off'), share: path.join(TMP, 'none') });
  const id = off.createGuest({ owner: '1', profile: PROFILE }).id;
  await assert.rejects(off.exec(id, { command: 'id' }), /gVisor .* not installed; run guest\/setup\.sh/);
  // one side failing does not keep the other from recovering
  let ok = 0;
  off.hosts.recover = async () => { throw new Error('broken'); };
  off.guests.recover = async () => { ok++; };
  await off.recover();
  assert.equal(ok, 1);
  assert.ok(log.some(x => /recover sandboxes: broken/.test(x)));
  off.close();

  // unused boxes disappear, and only those
  await b.guests.sweep(Date.now() + 1.5 * 86400e3);
  assert.ok(b.has(g));
  await b.guests.sweep(Date.now() + 2.5 * 86400e3);
  assert.ok(!b.has(g));
  await b.remove(h);
});

test('guest: network allowlist is its own, narrower than the owner\'s', () => {
  // A fresh facade on default settings: the owner's netAllow keeps github etc.,
  // guests get guestNetAllow, which must not include the general-purpose,
  // upload-capable hosts and must not be widened by the owner's own list.
  const s = new Settings({ file: path.join(TMP, 'gn-settings.json'), config: normalize({ ownerId: OWNER }) });
  const gb = make({ settings: s, guestRoot: path.join(TMP, 'gn-boxes') });
  const g = gb.createGuest({ name: 'n', bot: 'agents', owner: '1', profile: { ...PROFILE, net: true } }).id;
  const d = host => gb.decide(g, host);
  return (async () => {
    assert.equal(await d('registry.npmjs.org'), true, 'package registries stay allowed for guests');
    assert.equal(await d('pypi.org'), true);
    assert.equal(await d('github.com'), false, 'guests may not reach github.com (data upload channel)');
    assert.equal(await d('raw.githubusercontent.com'), false);
    // The owner widening their own sandbox allowlist must not touch guests.
    s.set('netAllow', ['evil.example.com', 'github.com', 'registry.npmjs.org'], 'global');
    assert.equal(await d('evil.example.com'), false, 'owner netAllow does not leak to guests');
    assert.equal(await d('github.com'), false);
    // The guest list, and only it, controls guests.
    s.set('guestNetAllow', ['evil.example.com'], 'global');
    assert.equal(await d('evil.example.com'), true);
    assert.equal(await d('registry.npmjs.org'), false, 'guestNetAllow replaces, it is the whole list');
    await gb.remove(g);
  })();
});

const { pins } = b.guests;
const share = path.join(os.homedir(), '.local/share/agentbot');
const usable = fs.existsSync(path.join(share, 'runsc', pins.version, 'runsc')) && fs.existsSync(path.join(share, 'rootfs', pins.image))
  && spawnSync('/usr/bin/systemd-run', ['--user', '--quiet', '--wait', '--collect', '/usr/bin/true']).status === 0;
const skip = !usable && 'needs guest/setup.sh and a systemd user session';

test('guest: commands', { skip }, async () => {
  const id = guest();
  let r = await sh(id, 'x=5; echo "${x} $x" $HOME; id -u; cat; exit 3', { stdin: 'piped' });
  assert.equal(r.code, 3);
  assert.equal(r.output, '5 5 /work/.home\n1000\npiped');
  assert.equal((await b.exec(id, { argv: ['printf', '%s|', 'a b', '$HOME', '${HOME}', ''] })).output, 'a b|$HOME|${HOME}||');
  await sh(id, 'echo data > file');
  assert.equal(fs.statSync(path.join(b.work(id), 'file')).uid, process.getuid());
  r = await sh(id, 'head -c 2000000 /dev/zero | tr "\\0" a; echo END');
  assert.equal(r.truncated, true);
  assert.ok(r.output.length < 400e3 && r.output.endsWith('END\n'));

  assert.equal((await sh(id, `(setsid bash -c '${BEAT}' &) ; sleep 60`, { timeoutSec: 1 })).timedOut, true);
  await stopped(id);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 1200);
  assert.equal((await sh(id, BEAT, { signal: ac.signal })).aborted, true);
  await stopped(id);
  assert.equal((await sh(id, 'true')).code, 0);

  await b.configure(id, { ...PROFILE, write: false });
  r = await sh(id, 'touch /work/new; echo x >> /work/file; cat /work/file; touch /inbox/x; touch /etc/x');
  assert.match(r.output, /new.*Read-only[\s\S]*file: Read-only[\s\S]*data[\s\S]*Read-only[\s\S]*Permission denied/);
  await assert.rejects(b.writeFile(id, 'x', 'y'), /read-only/);
  assert.equal(b.list().find(m => m.id === id).running, false);
});

test('guest: nothing of the host is visible', { skip }, async () => {
  const id = guest();
  const other = guest({}, '2');
  await b.writeFile(other, 'secret.txt', 'OTHERBOX');
  let r = await sh(id, 'cat /proc/self/mountinfo /etc/hosts /etc/hostname /etc/passwd /proc/cmdline /proc/mounts /proc/self/cgroup /etc/resolv.conf 2>&1; hostname; env; '
    + 'cat /sys/class/dmi/id/* /sys/devices/virtual/dmi/id/* 2>&1; ls -laR /run /home /work /inbox /tmp /dev/shm; ps auxe');
  for (const s of [os.userInfo().username, os.homedir(), TMP, runRoot, 'agentbot', id, other]) assert.ok(!r.output.includes(s), `${s} is visible`);
  assert.doesNotMatch(r.output, new RegExp(`\\b${os.hostname()}\\b`));
  assert.match(r.output, /dmi\/id\/\*.*No such file/);
  r = await sh(id, 'dmesg | head -1; uname -r; grep -E "Cap(Prm|Eff|Bnd)|NoNewPrivs" /proc/self/status; ls /home /root 2>&1; find / -name secret.txt 2>/dev/null; echo end');
  assert.match(r.output, /gVisor/);
  assert.notEqual(r.output.split('\n')[1], os.release());
  assert.equal(r.output.match(/Cap\w+:\s+0+\n/g).length, 3);
  assert.match(r.output, /NoNewPrivs:\s+1/);
  assert.doesNotMatch(r.output, /secret/);
  r = await sh(id, 'mount -t tmpfs x /mnt; echo 1 > /proc/sys/kernel/hostname; ls /sys/class/net; curl -sS -m 3 --noproxy "*" https://1.1.1.1/; curl -sS -m 3 https://ok.example.com/; echo code $?');
  assert.doesNotMatch(r.output, /HELLO/);
  assert.match(r.output, /(denied|not permitted|must be superuser)[\s\S]*code [1-9]/i);
});

test('guest: host sockets', { skip }, async () => {
  const id = guest();
  // A listening host socket, right in a directory the box can see.
  const srv = net.createServer(c => c.end('HOSTSOCKET'));
  await new Promise(res => srv.listen(path.join(b.inbox(id), 'h.sock'), res));
  await b.writeFile(id, 'c.py', 'import socket\ns = socket.socket(socket.AF_UNIX)\ns.connect("/inbox/h.sock")\nprint(s.recv(99))\n');
  const r = await sh(id, 'ls /inbox; python3 c.py');
  assert.doesNotMatch(r.output, /HOSTSOCKET/);
  assert.match(r.output, /^h\.sock\n[\s\S]*(refused|denied|not permitted)/i);
  srv.close();
});

test('guest: symlinks do not lead the bot out', { skip }, async () => {
  const id = guest();
  const other = guest({}, '2');
  const secret = path.join(TMP, 'g-secret.txt');
  fs.writeFileSync(secret, 'TOPSECRET');
  await b.writeFile(other, 's.txt', 'OTHERBOX');
  await sh(id, `ln -s /etc/passwd p; ln -s ${secret} l; ln -s ${b.work(other)}/s.txt o; ln -s ${TMP} up; ln -s /usr/lib/os-release rel; ln -s ../meta.json m; ln -s d/in in; mkdir d; echo ok > d/in`);
  spawnSync('/usr/bin/mkfifo', [path.join(b.work(id), 'pipe')]);
  for (const f of ['p', 'l', 'o', 'up/g-secret.txt', 'rel', 'm', '../meta.json', '/etc/passwd', '/work/../etc/passwd']) await assert.rejects(b.readFile(id, f), /No such file/, f);
  await assert.rejects(b.readFile(id, 'pipe'), /not a regular file/);
  assert.equal((await b.readFile(id, 'in')).data.toString(), 'ok\n');
  assert.equal((await b.readFile(id, '/work/d/in')).data.toString(), 'ok\n');
  await b.writeFile(id, 'l', 'x').catch(() => {});
  assert.equal(fs.readFileSync(secret, 'utf8'), 'TOPSECRET');
  await b.writeFile(id, 'a/ż.txt', 'zażółć');
  assert.ok((await b.listDir(id)).some(e => e.dir && e.name === 'a'));
  assert.ok((await b.tree(id)).some(l => l.startsWith('a/ż.txt')));
  const inbox = b.addInbox(id, '../../evil.sh', 'data');
  assert.equal(inbox, '/inbox/evil.sh');
  assert.equal((await b.readFile(id, inbox)).data.toString(), 'data');
  assert.equal((await sh(id, `cat ${inbox}`)).output, 'data');
});

test('guest: limits bite', { skip }, async () => {
  const id = guest();
  let r = await sh(id, 'python3 -c "x=bytearray(1024**3); print(\'ALLOCATED\')"');
  assert.doesNotMatch(r.output, /^ALLOCATED/m);
  assert.equal(r.reason, 'memory');
  assert.notEqual(r.code, 0);
  r = await sh(id, ':(){ :|:& };:; sleep 2; echo survived', { timeoutSec: 10 });
  assert.match(r.output, /Resource temporarily unavailable/);
  const limit = (...p) => Number(fs.readFileSync(path.join(b.guests.cgroup, ...p), 'utf8'));
  assert.ok(limit(`agentbot-guests-${id}.slice`, `agentbot-guests-${id}-c.slice`, 'pids.peak') <= 128 + 3 * PROFILE.tasksMax);
  assert.equal(limit('memory.max'), CEILING.memoryMb * 1024 ** 2);
  assert.equal(limit('pids.max'), CEILING.tasksMax);

  // One file cannot outgrow the limit; many files make the watchdog act.
  r = await sh(id, 'yes > file; stat -c %s file; rm file');
  assert.match(r.output, new RegExp(`^${32 * 1024 ** 2}$`, 'm'));
  r = await sh(id, 'mkdir d; for i in $(seq 40); do head -c 4M /dev/zero > d/$i; sleep 0.02; done; sleep 9');
  assert.equal(r.reason, 'disk', 'many files');
  // Over the limit nothing can be written, but the guest can make room.
  r = await sh(id, 'echo more > x; rm -r d x; echo gone');
  assert.match(r.output, /File size limit exceeded|File too large/);
  assert.match(r.output, /gone[\s\S]*can only be deleted/);
  r = await sh(id, 'echo more > x; cat x; mkdir h; head -c 20M /dev/zero > h/a; head -c 20M /dev/zero > h/b; chmod 0 h; sleep 9');
  assert.match(r.output, /^more$/m);
  assert.equal(r.reason, 'disk', 'behind chmod 000');
  await sh(id, 'chmod 700 h; rm -r h');
  await b.writeFile(id, 'u.py', 'import os, time\nfor i in range(4):\n  f = os.open("u", os.O_RDWR | os.O_CREAT)\n  os.unlink("u")\n  os.write(f, b"x" * 15000000)\ntime.sleep(9)\n');
  assert.equal((await sh(id, 'python3 u.py')).reason, 'disk', 'deleted but still open');
  assert.equal((await sh(id, 'mkdir many; cd many; for i in $(seq 25); do touch $i-{1..200}; done; sleep 9')).reason, 'disk', 'inodes');
  assert.deepEqual(log.filter(x => /watchdog/.test(x)), []);
});

test('guest: network only through the allowlist', { skip }, async () => {
  const id = guest({ net: true });
  const port = web.address().port;
  const r = await sh(id, `curl -sS -m 5 -p http://ok.example.com:443/; echo; curl -sS -m 5 https://no.example.com/; curl -sS -m 5 --noproxy "*" http://1.1.1.1/; curl -sS -m 5 -p http://ok.example.com:22/; curl -sS -m 5 http://169.254.169.254/; curl -sS -m 5 --noproxy "" http://127.0.0.1:${port}/; curl -sS -m 5 --noproxy "*" http://127.0.0.1:${port}/`);
  assert.match(r.output, /^HELLO ok\.example\.com:443\n/);
  assert.equal(r.output.match(/HELLO/g).length, 1);
  assert.match(r.output, /403/);
  assert.match(r.output, /private address/);
  assert.deepEqual(b.live.get(id).netLog.filter(e => e.ok).map(e => e.host), ['ok.example.com']);
  await b.configure(id, PROFILE);
  assert.doesNotMatch((await sh(id, 'env; curl -sS -m 3 -p -x http://127.0.0.1:3128 http://ok.example.com:443/')).output, /HELLO|HTTP_PROXY/);
});

test('guest: jobs', { skip }, async () => {
  const id = guest({ jobs: true });
  const other = guest({ jobs: true }, '2');
  await assert.rejects(b.startJob(guest(), { name: 'web', command: 'sleep 9' }), /not allowed/);
  const job = await b.startJob(id, { name: 'web', command: 'echo started; exec python3 -u -m http.server 8765 --bind 127.0.0.1', port: 8765 });
  assert.equal(job.port, null, 'never a port on the host');
  const get = 'for i in $(seq 30); do curl -sf http://127.0.0.1:8765/ && exit; sleep 0.1; done; echo NOTHING';
  assert.match((await sh(id, get)).output, /Directory listing/);
  await assert.rejects(fetch('http://127.0.0.1:8765/'));
  await b.startJob(other, { name: 'x', command: 'sleep 60' });
  assert.match((await sh(other, get)).output, /NOTHING/, 'loopback belongs to one box');
  assert.match(await b.jobLogs(id, 'web'), /started[\s\S]*GET \//);
  // a command that hides from its own abort, and one that simply ends
  assert.equal((await sh(id, `env -i /usr/bin/setsid /bin/bash -c 'PATH=/usr/bin; ${BEAT}' & sleep 60`, { timeoutSec: 1 })).timedOut, true);
  await stopped(id);
  assert.equal((await sh(id, `setsid bash -c '${BEAT}' >/dev/null 2>&1 & sleep 0.5; exit 4`)).code, 4);
  await stopped(id);
  assert.equal((await b.jobs(id))[0].active, true, 'the job is still there');
  await b.stopJob(id, 'web');
  assert.equal((await b.jobs(id))[0].active, false);
  assert.equal(b.live.get(id).pid, null, 'the container ends with the last job');
  // taking the permission away ends jobs; so does a restart of the bot
  await b.startJob(id, { name: 'beat', command: BEAT });
  await sleep(500);
  await b.configure(id, PROFILE);
  await stopped(id);
  await make().guests.recover();
  assert.equal((await b.jobs(other))[0].active, false);
});

test('guest-exec: stdin, output, exit code, disconnect', { skip }, async t => {
  const id = guest();
  const server = await ipc.createServer(socketPath, (op, args, meta) => App.prototype.handle.call({ sandboxes: b }, op, args, meta));
  t.after(() => server.close());
  const [file, ...pre] = [process.execPath, path.join(__dirname, '../bin/guest-exec'), '--socket', socketPath, id];
  const go = (argv, input) => new Promise(resolve => {
    const c = spawn(file, [...pre, '--', ...argv], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    c.stdout.on('data', d => out.push(d));
    c.stderr.on('data', d => { err += d; });
    c.stdin.on('error', () => {});
    c.stdin.end(input);
    c.once('close', code => resolve({ code, out: Buffer.concat(out), err }));
  });
  const data = crypto.randomBytes(3 << 20);
  let r = await go(['cat'], data);
  assert.ok(r.out.equals(data), 'binary data passes unchanged');
  assert.deepEqual([r.code, r.err], [0, '']);
  const big = Buffer.alloc(32 << 20, 7);
  r = await go(['sha256sum'], big);
  assert.equal(r.out.toString().slice(0, 64), crypto.createHash('sha256').update(big).digest('hex'));
  assert.equal((await go(['cat'], Buffer.alloc((32 << 20) + 1))).code, 125);
  r = await go(['bash', '-c', 'echo out; echo err >&2; exit 7']);
  assert.deepEqual([r.code, r.out.toString().split('\n').sort().join(), r.err], [7, ',err,out', '']);
  const cli = (...a) => spawnSync(process.execPath, [path.join(__dirname, '../bin/agentbot'), 'guest-exec', ...a], { encoding: 'utf8', env: { ...process.env, AGENTBOT_SOCKET: path.join(TMP, 'nobody.sock') } });
  for (const a of [['bzzzzz', '--', 'id'], ['gzzzzz', '--', 'id'], [id, 'id']]) {
    r = cli(...a);
    assert.deepEqual([r.status, r.stdout], [125, '']);
    assert.match(r.stderr, /^guest-exec: /);
  }
  assert.equal(fs.readdirSync(b.spool).length, 0);
  assert.equal((await ipc.request(socketPath, 'guest-status')).ready, true);

  const c = spawn(file, [...pre, '--', 'bash', '-c', BEAT], { stdio: 'ignore' });
  for (let i = 0; i < 50 && !beat(id); i++) await sleep(100);
  c.kill('SIGKILL');
  await stopped(id);
});

test('guest: hostUnit runs our program in the slice of the box', { skip }, async () => {
  const id = guest();
  const lines = [];
  let units = '';
  const r = await b.hostUnit(id, ['/usr/bin/bash', '-c', 'cat; sleep 0.5; exit 2'], { stdin: 'hi\n', onLine: l => { lines.push(l); units = spawnSync('/usr/bin/systemctl', ['--user', 'show', '-p', 'ControlGroup', '--value', `agentbot-guests-${id}-w*`], { encoding: 'utf8' }).stdout; } });
  assert.equal(r.code, 2);
  assert.equal(lines[0], 'hi');
  assert.match(units, new RegExp(`agentbot-guests-${id}\\.slice/agentbot-guests-${id}-w`));

  // It sees this box, WRAPI and a socket for commands in this box; nothing else of ours.
  const other = guest({}, '2');
  const say = async (script, box = id) => { const out = []; const x = await b.hostUnit(box, ['/usr/bin/bash', '-c', script], { onLine: l => out.push(l) }); return `${out.join('\n')}\n${x.stderr}`; };
  const runner = b.runner(id).join(' ');
  const seen = await say(`ls -A ${os.homedir()} /run ${b.work(other)} 2>&1; echo x > ${b.work(id)}/w; ${runner} -- cat /work/w`);
  assert.doesNotMatch(seen, /\.ssh|\.config|\.bashrc|dbus|wayland/);
  assert.match(seen, /cannot access/, 'no other box');
  assert.deepEqual(fs.readdirSync(os.homedir()).filter(f => f !== path.relative(os.homedir(), __dirname).split('/')[0] && seen.split('\n').includes(f)), [], 'nothing in the home directory but the way to our code');
  assert.match(seen, /^x$/m, 'the runner reaches the box');
  const ask = `const s=require("net").connect("${path.join(b.runDir(id), 'exec', 'sock')}");s.write(JSON.stringify({v:1,id:1,op:"status",args:{}})+String.fromCharCode(10));s.on("data",d=>{console.log(String(d));process.exit()})`;
  const wrong = await say(`${runner.replace(new RegExp(`${id}$`), other)} -- id 2>&1; ${process.execPath} -e '${ask}'`);
  assert.equal(wrong.match(/not here/g)?.length, 2, wrong);
  await b.remove(other);
  await b.remove(id);
  assert.equal(b.has(id), false);
});

test('guest: a job cannot flood the journal, old attachments make room', { skip }, async () => {
  const gb = make();
  const { id } = gb.createGuest({ name: 'flood', bot: 'agents', owner: '1', profile: { ...PROFILE, write: true, jobs: true, diskMb: 2 } });
  try {
    await gb.startJob(id, { name: 'flood', command: 'echo first; l=$(head -c 40000 /dev/zero | tr "\\0" A); while :; do echo "$l"; done' });
    await new Promise(r => setTimeout(r, 4000));
    const bytes = () => Number(spawnSync('/usr/bin/bash', ['-c', `/usr/bin/journalctl --user -u agentbot-guests-${id}-jflood -o cat --no-pager _TRANSPORT=stdout | /usr/bin/wc -c`], { encoding: 'utf8' }).stdout);
    const n = bytes();
    assert.ok(n > 1000 && n < 5 * 2 ** 20, `${n} bytes`);
    assert.ok((await gb.jobs(id))[0].active, 'the job itself goes on');
    await gb.stopJob(id, 'flood');
    for (let i = 0; i < 5; i++) gb.addInbox(id, `a${i}.bin`, Buffer.alloc(700 * 1024));
    const left = fs.readdirSync(gb.inbox(id));
    assert.deepEqual(left.sort(), ['a3.bin', 'a4.bin']);
    assert.throws(() => gb.addInbox(id, 'big', Buffer.alloc(3 * 2 ** 20)), /larger than/);
  } finally { await gb.remove(id); }
});

// Stands in for a guest who broke out of gVisor: a shell in the place of podman, with
// more rights (root of the jail) than they would have. Looks and tries, harmlessly:
// should the jail ever fail, this must not hurt the machine the tests run on.
test('jail: nothing of the host behind gVisor', { skip }, async () => {
  const id = guest({ net: true });
  const other = guest({}, '2');
  await sh(id, 'true'); // the proxy socket exists
  const jail = script => {
    const r = spawnSync('/usr/bin/systemd-run', ['--user', '--quiet', '--pipe', '--wait', '--collect', '--expand-environment=no', '--', ...b.guests._jail(id, b.meta(id).profile, ['/usr/bin/bash', '-c', script])], { encoding: 'utf8', timeout: 20000 });
    return r.stdout + r.stderr;
  };
  const out = jail(`grep ^Groups /proc/self/status; ls -A / /home /root /run /tmp /box 2>&1; ls /dev; echo "procs $(ls -d /proc/[0-9]* | wc -l)"; cut -d: -f1 /proc/net/dev; env; cat /etc/passwd; cut -d' ' -f4,5 /proc/self/mountinfo`);
  assert.match(out, /^Groups:\s*$/m, 'none of our groups');
  assert.match(out, /cannot access '\/home'/);
  assert.doesNotMatch(out, /libvirt|docker|dbus|wayland|kvm|\bsd[a-z]\b|nvme/, out);
  assert.ok(Number(/^procs (\d+)$/m.exec(out)[1]) <= 8, out);
  assert.match(out, /^\s*lo$/m);
  assert.doesNotMatch(out, /^\s*(en|eth|wl|docker|virbr)\w*$/m);
  const tries = jail(`umount -l /box/work 2>&1; mkdir -p /run/x; mount --bind /proc/1/root /run/x 2>&1; ls /run/x/home 2>&1
mount -o remount,rw,bind /usr 2>&1; [[ -w /usr/bin/bash || -w /proc/sysrq-trigger || -w /proc/sys/kernel/core_pattern ]] && echo WRITABLE
mknod /run/disk b 8 0 2>&1; dmesg 2>&1 | head -1; (echo > /dev/tcp/127.0.0.1/8787) 2>&1; true`);
  assert.doesNotMatch(tries, /WRITABLE/);
  assert.match(tries, /cannot access '\/run\/x\/home'/, tries);
  assert.match(tries, /mknod: .*not permitted/);
  assert.match(tries, /8787: (Network is unreachable|Connection refused)/);
  assert.ok(fs.existsSync(b.work(id)) && fs.existsSync(b.work(other)));
});

test('guest: traffic and writes are counted, not only what stays', { skip }, async () => {
  const id = guest({ net: true });
  const get = 'curl -sS -m 5 -p http://ok.example.com:443/';
  await sh(id, get);
  const { net: n } = b.guests._state(id);
  assert.ok(n.done > 100, 'counted');
  n.done = 3 * 1024 ** 3;
  assert.match((await sh(id, get)).output, /403/);
  n.since -= 3700e3;
  assert.match((await sh(id, get)).output, /HELLO/, 'a new hour');
  fs.mkdirSync(path.join(os.homedir(), '.cache'), { recursive: true });
  const disk = fs.mkdtempSync(path.join(os.homedir(), '.cache', 'agentbot-gtest-')); // /tmp may be memory, where nothing is written
  const small = make({ guestRoot: disk, writtenMb: 100 });
  const { id: s } = small.createGuest({ name: 't', bot: 'agents', owner: '1', profile: PROFILE });
  try {
    const r = await small.exec(s, { command: 'for i in $(seq 30); do head -c 20M /dev/zero > same; sleep 0.3; done; echo survived' });
    assert.equal(r.reason, 'disk', r.output);
  } finally {
    await small.remove(s);
    small.close();
    fs.rmSync(disk, { recursive: true, force: true });
  }
});
