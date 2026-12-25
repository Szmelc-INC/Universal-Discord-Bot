'use strict';
// Rootless sandboxes: bubblewrap for isolation, transient systemd user units
// for resource limits and host-side visibility.
//
//   <root>/<id>/work    read-write inside; the project files, plain files on the host
//                       (or meta.host.path: a real directory chosen by the owner)
//   <root>/<id>/home    $HOME inside: caches, tools, scratch files
//   <root>/<id>/inbox   read-only inside; attachments, written by the bot
//   <root>/<id>/meta.json  never visible inside
//
// systemd:  agentbot-<id>.slice           limits; stopping it kills everything
//             agentbot-<id>-net.service   holds the network namespace + proxy bridge
//             agentbot-<id>-x*.service    one per command
//             agentbot-<id>-j*.service    background jobs (output in the journal)
//             agentbot-<id>-p*.service    published ports
//
// Rule: the bot itself never opens a path inside work/. All file access runs
// inside the namespace, so a symlink planted there resolves to nothing.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { writeJson, newId, ID_RE } = require('./store');
const egress = require('./egress');
const { overlap, SECRETS, NOT_SECRET } = require('./hostpath');

const PROXY_PORT = 3128;
const MAX_OUTPUT = 256 * 1024;
const MIN_FREE = 3 * 1024 ** 3; // refuse to run with less than 3 GiB free
const JOB_RE = /^[a-z][a-z0-9]{0,19}$/;
const DENY_MS = 10 * 60e3;

function run(file, args, { timeout = 20000 } = {}) {
  return new Promise(resolve => {
    execFile(file, args, { timeout, maxBuffer: 4 << 20, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, killed: !!err?.killed, stdout, stderr }));
  });
}
const systemctl = (...a) => run('/usr/bin/systemctl', ['--user', ...a]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

class SandboxManager {
  constructor({ root, runRoot, settings, mounts = [], log = () => {} }) {
    Object.assign(this, { root, runRoot, settings, mounts, log });
    this.live = new Map();   // id -> { pid, proxy, active, netLog, denied, asks, listeners }
    this.onAsk = async () => 'deny'; // (meta, host) => 'sandbox' | 'global' | 'deny' | null (no answer)
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    this._writeEtc();
  }

  // ---- registry -----------------------------------------------------------

  dir(id) {
    if (!ID_RE.test(String(id))) throw new Error(`bad sandbox id ${JSON.stringify(id)}`);
    return path.join(this.root, id);
  }
  work(id) { return this.host(id)?.path || path.join(this.dir(id), 'work'); }
  home(id) { return path.join(this.dir(id), 'home'); }
  host(id) { return this.meta(id).host || null; }
  inbox(id) { return path.join(this.dir(id), 'inbox'); }
  runDir(id) { this.dir(id); return path.join(this.runRoot, id); }

  // host: { path, ro }, path already checked by src/hostpath.js. A directory
  // has one sandbox: asking for it again returns that one. Overlapping ones are
  // refused, because code in the outer could swap the inner for a symlink.
  create({ name = '', bot = null, host = null } = {}) {
    if (host) {
      const others = this.list().filter(b => b.host);
      const same = others.find(b => b.host.path === host.path);
      if (same) return this.patch(same.id, { host: { ...same.host, ro: !!host.ro } });
      const clash = others.find(b => overlap(b.host.path, host.path));
      if (clash) throw new Error(`${host.path} overlaps ${clash.host.path}, which sandbox ${clash.id} works in`);
      // Only a .git that was there before any sandboxed code ran can be trusted.
      host = { path: host.path, ro: !!host.ro, git: ['isDirectory', 'isFile'].some(f => fs.lstatSync(path.join(host.path, '.git'), { throwIfNoEntry: false })?.[f]()) };
    }
    let id;
    do id = newId('b'); while (fs.existsSync(this.dir(id)));
    for (const d of ['work', 'inbox', 'home']) fs.mkdirSync(path.join(this.dir(id), d), { recursive: true, mode: 0o700 });
    const now = new Date().toISOString();
    const meta = { id, name: String(name).slice(0, 60), bot, createdAt: now, lastUsedAt: now, netMode: null, netAllow: [], jobs: {}, ...(host && { host }) };
    this.save(meta);
    return meta;
  }

  meta(id) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir(id), 'meta.json'), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') throw new Error(`no sandbox ${id}`); throw e; }
  }
  has(id) { return ID_RE.test(String(id)) && fs.existsSync(path.join(this.root, id, 'meta.json')); }
  save(meta) { writeJson(path.join(this.dir(meta.id), 'meta.json'), meta); }
  patch(id, fields) { const m = { ...this.meta(id), ...fields }; this.save(m); return m; }

  list() {
    return fs.readdirSync(this.root).filter(d => this.has(d)).map(d => ({ ...this.meta(d), running: !!this.live.get(d)?.pid }))
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  // The shared scratch sandbox used by /run when none is named.
  scratch() { return this.list().find(s => s.name === 'scratch') || this.create({ name: 'scratch' }); }

  // Bytes on disk, or null when it takes too long (panels must answer in 3 s).
  async size(id, timeout = 1500) {
    if (this.host(id)) return null; // the owner's directory, not ours to count
    const r = await run('/usr/bin/du', ['-s', '--block-size=1K', '--', this.work(id)], { timeout });
    return r.code === 0 ? Number(r.stdout.split('\t')[0]) * 1024 : null;
  }

  opt(key, meta) { return this.settings.get(key, { bot: meta?.bot }); }

  // ---- namespace construction ----------------------------------------------

  _writeEtc() {
    this.etc = path.join(this.root, '_etc');
    fs.mkdirSync(this.etc, { recursive: true, mode: 0o700 });
    const uid = process.getuid();
    const gid = process.getgid();
    const files = {
      passwd: `sandbox:x:${uid}:${gid}:sandbox:/:/usr/bin/bash\nnobody:x:65534:65534:nobody:/:/usr/bin/nologin\n`,
      group: `sandbox:x:${gid}:\nnobody:x:65534:\n`,
      hosts: '127.0.0.1 localhost\n::1 localhost\n',
      empty: '', // stands in for masked files
      'nsswitch.conf': 'passwd: files\ngroup: files\nhosts: files\n',
    };
    for (const [n, text] of Object.entries(files)) fs.writeFileSync(path.join(this.etc, n), text, { mode: 0o644 });
  }

  async _bwrap(id, { network = false, interactive = false } = {}) {
    const { host } = this.meta(id);
    const work = this.work(id);
    const home = this.home(id);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 }); // sandboxes made before 0.3
    const proxy = `http://127.0.0.1:${PROXY_PORT}`;
    const env = {
      HOME: home, USER: 'sandbox', LOGNAME: 'sandbox', SHELL: '/usr/bin/bash', LANG: 'C.UTF-8', TERM: 'xterm-256color', TMPDIR: '/tmp',
      PATH: `${home}/.local/bin:${home}/go/bin:${home}/.cargo/bin:/usr/local/bin:/usr/bin`, SANDBOX_ID: id, INBOX: this.inbox(id),
      ...(network && {
        HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
        NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1',
      }),
    };
    const a = ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup', '--disable-userns',
      '--hostname', id, '--die-with-parent', '--cap-drop', 'ALL', '--clearenv'];
    if (!network) a.push('--unshare-net');
    if (!interactive) a.push('--new-session');
    for (const [k, v] of Object.entries(env)) a.push('--setenv', k, v);
    a.push('--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/bin', '/sbin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64');
    for (const f of ['passwd', 'group', 'hosts', 'nsswitch.conf']) a.push('--ro-bind', path.join(this.etc, f), `/etc/${f}`);
    for (const f of ['/etc/ssl', '/etc/ca-certificates', '/etc/ld.so.cache', '/etc/localtime', '/etc/fonts']) a.push('--ro-bind-try', f, f);
    a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
    for (const m of this.mounts) a.push('--ro-bind-try', m, m);
    if (host && fs.realpathSync(work) !== work) throw new Error(`${work} has moved`);
    a.push(host?.ro ? '--ro-bind' : '--bind', work, work);
    // Hooks and config in .git would run on the host at the owner's next git command.
    if (host?.git) a.push('--ro-bind', path.join(work, '.git'), path.join(work, '.git'));
    if (host) for (const f of await this._secrets(id, work)) a.push('--ro-bind', path.join(this.etc, 'empty'), f);
    a.push('--bind', home, home, '--ro-bind', this.inbox(id), this.inbox(id), '--chdir', work, '--');
    return a;
  }

  // Files in a host directory that probably hold secrets; they look empty inside.
  async _secrets(id, dir) {
    const l = this._state(id);
    if (!l.secrets || Date.now() - l.secrets.at > 20e3) {
      const any = names => names.flatMap((n, i) => (i ? ['-o', '-name', n] : ['-name', n]));
      const r = await run('/usr/bin/find', [dir, '-xdev', '-maxdepth', '7', '-type', 'd', '(', ...any(['node_modules', '.git', '.venv', 'target', '__pycache__']), ')', '-prune', '-o',
        '-type', 'f', '(', ...any(SECRETS), ')', '!', '(', ...any(NOT_SECRET), ')', '-print0'], { timeout: 10000 });
      if (r.killed) throw new Error(`${dir} is too large to check for secrets; choose a smaller directory`);
      const files = r.stdout.split('\0').filter(Boolean);
      if (files.length > 500) throw new Error(`${dir}: more than 500 files look like secrets; choose a smaller directory`);
      l.secrets = { at: Date.now(), files };
    }
    return l.secrets.files.filter(f => fs.lstatSync(f, { throwIfNoEntry: false })?.isFile());
  }

  _slice(id) { return `agentbot-${id}.slice`; }
  _unitArgs(id, unit, ...extra) {
    // Without --expand-environment=no systemd replaces ${x} in commands itself.
    return ['--user', '--quiet', '--collect', '--expand-environment=no', `--unit=${unit}`, `--description=agentbot sandbox ${id}`, `--slice=${this._slice(id)}`,
      '-p', 'NoNewPrivileges=yes', '-p', 'KillMode=control-group', '-p', 'TimeoutStopSec=3', '-p', 'LimitFSIZE=2G', '-p', 'LimitCORE=0', ...extra];
  }

  // ---- network namespace holder ---------------------------------------------

  _state(id) {
    let l = this.live.get(id);
    if (!l) this.live.set(id, l = { pid: null, proxy: null, active: 0, netLog: [], denied: new Map(), asks: new Map(), listeners: new Map(), starting: null });
    return l;
  }

  // Finds the bridge process and proves it is ours AND in a private network
  // namespace. Joining the wrong process would hand out the host network, so
  // every doubt is an error.
  async _holderPid(id) {
    const r = await systemctl('show', '-p', 'ControlGroup', '--value', `agentbot-${id}-net.service`);
    const cg = r.stdout.trim();
    if (!cg || !cg.includes(`/${this._slice(id)}/`)) return null;
    let pids;
    try { pids = fs.readFileSync(`/sys/fs/cgroup${cg}/cgroup.procs`, 'utf8').split('\n').filter(Boolean); } catch { return null; }
    const hostNet = fs.readlinkSync('/proc/self/ns/net');
    for (const pid of pids) {
      try {
        if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'socat') continue;
        if (fs.readlinkSync(`/proc/${pid}/ns/net`) === hostNet) continue;
        if (!/ 0100007F:0C38 \S+ 0A /.test(fs.readFileSync(`/proc/${pid}/net/tcp`, 'utf8'))) continue; // :3128 LISTEN
        return Number(pid);
      } catch (e) {
        if (e.code === 'EACCES' || e.code === 'EPERM') throw new Error('cannot inspect the sandbox namespace: the bot runs in its own user namespace (remove PrivateTmp/PrivateUsers from agentbot.service)');
        // anything else: raced with exit
      }
    }
    return null;
  }

  async _openProxy(id) {
    const l = this._state(id);
    if (l.proxy) return;
    const server = egress.createProxy({
      decide: host => this.decide(id, host),
      record: e => { l.netLog.push({ ts: Date.now(), ...e }); if (l.netLog.length > 200) l.netLog.shift(); },
    });
    await egress.listen(server, path.join(this.runDir(id), 'proxy.sock'));
    l.proxy = server;
  }

  start(id) {
    const l = this._state(id);
    return (l.starting ||= this._start(id, l).finally(() => { l.starting = null; }));
  }

  async _limits(id, meta) {
    const st = fs.statfsSync(this.root);
    if (st.bavail * st.bsize < MIN_FREE) throw new Error('less than 3 GiB of free disk space; refusing to run');
    const slice = this._slice(id);
    await systemctl('start', slice);
    const lim = await systemctl('set-property', '--runtime', slice, `MemoryMax=${this.opt('memoryMb', meta)}M`, 'MemorySwapMax=512M',
      `CPUQuota=${this.opt('cpuPct', meta)}%`, `TasksMax=${this.opt('tasksMax', meta)}`);
    if (lim.code !== 0) throw new Error(`cannot set resource limits: ${lim.stderr.trim()}`);
  }

  async _start(id, l) {
    const meta = this.meta(id);
    await this._openProxy(id);
    l.pid = await this._holderPid(id);
    if (l.pid) return l.pid;
    await this._limits(id, meta);
    const rd = this.runDir(id);
    const r = await run('/usr/bin/systemd-run', [...this._unitArgs(id, `agentbot-${id}-net`), '--', '/usr/bin/bwrap',
      '--unshare-user', '--unshare-net', '--unshare-ipc', '--die-with-parent', '--clearenv', '--ro-bind', '/usr', '/usr',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64', '--dev', '/dev', '--bind', rd, rd, '--',
      '/usr/bin/socat', `TCP-LISTEN:${PROXY_PORT},bind=127.0.0.1,fork,reuseaddr,max-children=128`, `UNIX-CONNECT:${rd}/proxy.sock`]);
    if (r.code !== 0) throw new Error(`sandbox ${id} did not start: ${r.stderr.trim()}`);
    for (let i = 0; i < 60; i++) {
      l.pid = await this._holderPid(id);
      if (l.pid) return l.pid;
      await sleep(50);
    }
    await this.stop(id);
    throw new Error(`sandbox ${id}: network namespace did not come up`);
  }

  async _ns(id) {
    const pid = (await this.start(id));
    return ['/usr/bin/nsenter', '--preserve-credentials', '-U', '-n', '-t', String(pid), '--', '/usr/bin/bwrap'];
  }

  // ---- running things -------------------------------------------------------

  // Foreground command. Resolves { code, output, truncated, timedOut, aborted, ms }.
  async exec(id, { command, timeoutSec, signal, onOutput } = {}) {
    if (typeof command !== 'string' || !command.trim()) throw new Error('empty command');
    const meta = this.patch(id, { lastUsedAt: new Date().toISOString() });
    const limit = Math.min(Math.max(Number(timeoutSec) || this.opt('execTimeoutSec', meta), 1), 3600);
    const l = this._state(id);
    l.active++;
    try {
      const ns = await this._ns(id);
      const unit = `agentbot-${id}-x${newId('x').slice(1)}`;
      const args = [...this._unitArgs(id, unit, '-p', 'OOMPolicy=continue', '-p', `RuntimeMaxSec=${limit + 5}`), '--pipe', '--wait', '--',
        ...ns, ...(await this._bwrap(id, { network: true })), '/usr/bin/bash', '-c', command];
      return await this._collect(args, { unit, limit, signal, onOutput });
    } finally {
      l.active--;
      if (this.has(id)) this.patch(id, { lastUsedAt: new Date().toISOString() });
    }
  }

  _collect(args, { unit, limit, signal, onOutput }) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const child = spawn('/usr/bin/systemd-run', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      // Keep the head and the tail: errors usually sit at the end.
      let head = '';
      let tail = '';
      let dropped = 0;
      const add = d => {
        onOutput?.(d);
        if (head.length < MAX_OUTPUT / 2) { head += d; return; }
        tail += d;
        if (tail.length > MAX_OUTPUT) { dropped += tail.length - MAX_OUTPUT / 2; tail = tail.slice(-MAX_OUTPUT / 2); }
      };
      for (const s of [child.stdout, child.stderr]) { s.setEncoding('utf8'); s.on('data', add); }
      const state = { timedOut: false, aborted: false };
      const kill = why => { state[why] = true; systemctl('stop', `${unit}.service`); };
      const timer = setTimeout(kill, limit * 1000, 'timedOut');
      const onAbort = () => kill('aborted');
      if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
      child.once('error', reject);
      child.once('close', code => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({ code, output: dropped ? `${head}\n[... ${dropped} characters dropped ...]\n${tail}` : head + tail, truncated: dropped > 0, ms: Date.now() - t0, ...state });
      });
    });
  }

  // Runs a trusted program of ours ON THE HOST, but inside the sandbox's slice:
  // same limits, same Stop. Used for `wrapi agent`, which confines itself.
  async hostUnit(id, argv, { stdin = '', onLine, signal } = {}) {
    const meta = this.patch(id, { lastUsedAt: new Date().toISOString() });
    await this._limits(id, meta);
    if (signal?.aborted) return { code: 1, stderr: 'aborted' };
    const unit = `agentbot-${id}-w${newId('x').slice(1)}`;
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/systemd-run', [...this._unitArgs(id, unit), '--pipe', '--wait', '--', ...argv], { stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', d => {
        buf += d;
        for (let nl; (nl = buf.indexOf('\n')) >= 0; buf = buf.slice(nl + 1)) onLine?.(buf.slice(0, nl));
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
      const stop = () => systemctl('stop', `${unit}.service`);
      signal?.addEventListener('abort', stop, { once: true });
      child.once('error', reject);
      child.once('close', code => { signal?.removeEventListener('abort', stop); if (buf.trim()) onLine?.(buf); resolve({ code, stderr }); });
    });
  }

  // argv for an interactive shell; run by the host CLI in the user's terminal.
  async shellArgv(id) {
    const ns = await this._ns(id);
    return ['/usr/bin/systemd-run', ...this._unitArgs(id, `agentbot-${id}-x${newId('x').slice(1)}`), '--pty', '--wait', '--',
      ...ns, ...(await this._bwrap(id, { network: true, interactive: true })), '/usr/bin/bash', '--noprofile', '--norc', '-i'];
  }

  async startJob(id, { name, command, port }) {
    if (!JOB_RE.test(String(name))) throw new Error('job name: lowercase letters and digits, starting with a letter, max 20');
    if (typeof command !== 'string' || !command.trim()) throw new Error('empty command');
    if ((await this.jobs(id)).some(j => j.name === name && j.active)) throw new Error(`job ${name} is already running`);
    const ns = await this._ns(id);
    const r = await run('/usr/bin/systemd-run', [...this._unitArgs(id, `agentbot-${id}-j${name}`, '-p', 'LogRateLimitBurst=2000'), '--',
      ...ns, ...(await this._bwrap(id, { network: true })), '/usr/bin/bash', '-c', command]);
    if (r.code !== 0) throw new Error(`job did not start: ${r.stderr.trim()}`);
    const meta = this.meta(id);
    meta.jobs[name] = { command, startedAt: new Date().toISOString(), port: null };
    meta.lastUsedAt = new Date().toISOString();
    this.save(meta);
    if (port) meta.jobs[name].port = await this.publish(id, port, name);
    return { name, ...meta.jobs[name] };
  }

  async jobs(id) {
    const meta = this.meta(id);
    const names = Object.keys(meta.jobs);
    if (!names.length) return [];
    const r = await systemctl('list-units', '--plain', '--no-legend', '--full', `agentbot-${id}-j*`);
    const up = new Set([...r.stdout.matchAll(/agentbot-\w+-j(\w+)\.service\s+\S+\s+(active|activating)/g)].map(m => m[1]));
    return names.map(name => ({ name, active: up.has(name), ...meta.jobs[name] }));
  }

  async jobLogs(id, name, lines = 60) {
    if (!JOB_RE.test(String(name))) throw new Error('bad job name');
    const since = this.meta(id).jobs[name]?.startedAt;
    if (!since) throw new Error(`no job ${name}`);
    const r = await run('/usr/bin/journalctl', ['--user', '-u', `agentbot-${id}-j${name}`, '-n', String(Math.min(Math.max(lines, 1), 500)), '-o', 'cat', '--no-pager', '_TRANSPORT=stdout', '--since', `@${Math.floor(Date.parse(since) / 1000)}`]);
    return r.stdout.trimEnd();
  }

  async stopJob(id, name) {
    if (!JOB_RE.test(String(name))) throw new Error('bad job name');
    await systemctl('stop', `agentbot-${id}-j${name}.service`);
  }

  // Make 127.0.0.1:<port> inside the sandbox reachable at 127.0.0.1:<n> on the
  // host. The relay runs outside the untrusted mount namespace, so sandboxed
  // code can neither see nor replace its socket.
  async publish(id, port, job = null) {
    port = Number(port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === PROXY_PORT) throw new Error('bad port');
    const l = this._state(id);
    const pid = await this.start(id);
    const sock = path.join(this.runDir(id), `pub-${port}.sock`);
    const unit = `agentbot-${id}-p${port}`;
    if ((await systemctl('is-active', `${unit}.service`)).code !== 0) {
      const r = await run('/usr/bin/systemd-run', [...this._unitArgs(id, unit), '--', '/usr/bin/nsenter', '--preserve-credentials', '-U', '-n', '-t', String(pid), '--',
        '/usr/bin/socat', `UNIX-LISTEN:${sock},fork,unlink-early,mode=600,max-children=64`, `TCP:127.0.0.1:${port}`]);
      if (r.code !== 0) throw new Error(`cannot publish port: ${r.stderr.trim()}`);
    }
    let srv = l.listeners.get(port);
    if (!srv) {
      srv = net.createServer(c => {
        const up = net.connect(sock);
        c.on('error', () => up.destroy()); up.on('error', () => c.destroy());
        c.pipe(up).pipe(c);
      });
      const tryListen = p => new Promise((res, rej) => { srv.once('error', rej); srv.listen(p, '127.0.0.1', () => { srv.off('error', rej); res(); }); });
      await tryListen(port >= 1024 ? port : 0).catch(() => tryListen(0));
      l.listeners.set(port, srv);
    }
    const hostPort = srv.address().port;
    if (job) { const m = this.meta(id); if (m.jobs[job]) { m.jobs[job].port = hostPort; m.jobs[job].innerPort = port; this.save(m); } }
    return hostPort;
  }

  // ---- files (always from inside the namespace) --------------------------------

  async _fs(id, argv, { stdin, max = 8 << 20, timeout = 15000 } = {}) {
    const ns = await this._bwrap(id);
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/bwrap', [...ns, ...argv], { stdio: ['pipe', 'pipe', 'pipe'] });
      const out = [];
      let n = 0;
      let err = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
      child.stdout.on('data', d => { n += d.length; if (n <= max) out.push(d); else child.kill('SIGKILL'); });
      child.stderr.on('data', d => { if (err.length < 2000) err += d; });
      child.once('error', reject);
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
      child.once('close', code => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(err.trim().replace(/^\/usr\/bin\//, '') || `file operation failed (${code ?? 'timeout'})`));
        resolve(Buffer.concat(out));
      });
    });
  }

  async stat(id, file) {
    const [type, size] = (await this._fs(id, ['/usr/bin/stat', '-Lc', '%F|%s', '--', String(file)])).toString().trim().split('|');
    return { isDir: type === 'directory', isFile: type.startsWith('regular'), size: Number(size) };
  }

  async readFile(id, file, { max = 8 << 20 } = {}) {
    const st = await this.stat(id, file);
    if (!st.isFile) throw new Error(`${file}: not a regular file`);
    const data = await this._fs(id, ['/usr/bin/head', '-c', String(max), '--', String(file)], { max });
    return { data, size: st.size, truncated: st.size > data.length };
  }

  async writeFile(id, file, content) {
    await this._fs(id, ['/usr/bin/bash', '-c', 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', 'write', String(file).replace(/^-/, './-')], { stdin: content });
  }

  async listDir(id, dir = '.') {
    const out = await this._fs(id, ['/usr/bin/find', String(dir).replace(/^-/, './-'), '-mindepth', '1', '-maxdepth', '1', '-printf', '%y\\t%s\\t%f\\0']);
    return out.toString().split('\0').filter(Boolean).map(l => { const [t, size, ...n] = l.split('\t'); return { dir: t === 'd', size: Number(size), name: n.join('\t') }; })
      .filter(e => !(dir === '.' && e.name === '.home'))
      .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
  }

  async tree(id, max = 40) {
    const out = await this._fs(id, ['/usr/bin/find', '.', '-maxdepth', '3', '(', '-name', '.home', '-o', '-name', 'node_modules', '-o', '-name', '.git', '-o', '-name', '.venv', ')', '-prune', '-o', '-type', 'f', '-printf', '%P (%s B)\\n']);
    const lines = out.toString().split('\n').filter(Boolean).sort();
    return lines.length > max ? [...lines.slice(0, max), `... ${lines.length - max} more`] : lines;
  }

  // Attachment from Discord: goes to the read-only inbox, never into work/.
  addInbox(id, name, data) {
    const safe = path.basename(String(name)).replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '').slice(-80) || 'file';
    let file = safe;
    for (let n = 1; fs.existsSync(path.join(this.inbox(id), file)); n++) file = `${n}-${safe}`;
    const abs = path.join(this.inbox(id), file);
    fs.writeFileSync(abs, data, { mode: 0o600, flag: 'wx' });
    return abs;
  }

  // ---- network policy -----------------------------------------------------------

  netMode(id) { const m = this.meta(id); return m.netMode || this.opt('netMode', m); }

  async decide(id, host) {
    const meta = this.meta(id);
    const l = this._state(id);
    const mode = this.netMode(id);
    if (mode === 'off') return false;
    if (mode === 'open') return true;
    if (egress.matchesDomain([...this.opt('netAllow', meta), ...meta.netAllow], host)) return true;
    if (Date.now() - (l.denied.get(host) || 0) < DENY_MS) return false;
    let ask = l.asks.get(host);
    if (!ask) {
      ask = this.onAsk(meta, host).catch(() => null).then(choice => {
        l.asks.delete(host);
        if (choice === 'sandbox') { const m = this.meta(id); this.patch(id, { netAllow: [...new Set([...m.netAllow, host])] }); }
        else if (choice === 'global') this.settings.set('netAllow', [...this.settings.get('netAllow'), host]);
        else if (choice === 'deny') l.denied.set(host, Date.now()); // no answer is not a no: ask again next time
        return choice === 'sandbox' || choice === 'global';
      });
      l.asks.set(host, ask);
    }
    return ask;
  }

  // ---- lifecycle -------------------------------------------------------------------

  async stop(id) {
    const l = this._state(id);
    await systemctl('stop', this._slice(id));
    for (const s of l.listeners.values()) s.close();
    l.listeners.clear();
    l.pid = null;
  }

  async remove(id) {
    this.meta(id);
    await this.stop(id);
    this.live.get(id)?.proxy?.close();
    this.live.delete(id);
    // Go caches and the like are read-only; make them deletable first.
    await run('/usr/bin/chmod', ['-R', 'u+rwX', '--', this.dir(id)], { timeout: 60000 });
    fs.rmSync(this.dir(id), { recursive: true, force: true }); // a host directory is elsewhere and stays
    fs.rmSync(this.runDir(id), { recursive: true, force: true });
  }

  // After a bot restart the units are still there; reattach proxies and ports.
  async recover() {
    const r = await systemctl('list-units', '--plain', '--no-legend', '--full', 'agentbot-*-net.service');
    for (const [, id] of r.stdout.matchAll(/agentbot-(\w+)-net\.service/g)) {
      if (!this.has(id)) {
        // Left over from a sandbox of ours, or one of another instance (tests, a second bot)?
        const { stdout } = await systemctl('show', '-p', 'ExecStart', `agentbot-${id}-net.service`);
        if (stdout.includes(`${this.runDir(id)}/`)) await systemctl('stop', this._slice(id));
        continue;
      }
      try {
        await this.start(id);
        for (const j of await this.jobs(id)) if (j.active && j.innerPort) await this.publish(id, j.innerPort, j.name);
        this.log(`[sandbox] reattached ${id}`);
      } catch (e) { this.log(`[sandbox] ${id}: reattach failed: ${e.message}`); }
    }
  }

  // Called every minute: stops idle sandboxes, and all of them when the disk fills up.
  async sweep(now = Date.now()) {
    const st = fs.statfsSync(this.root);
    const full = st.bavail * st.bsize < MIN_FREE / 2;
    for (const [id, l] of this.live) {
      if (!l.pid || !this.has(id)) continue;
      const idle = now - Date.parse(this.meta(id).lastUsedAt) > this.settings.get('idleStopMin') * 60e3;
      if (!full && (l.active || !idle || (await this.jobs(id)).some(j => j.active))) continue;
      this.log(`[sandbox] stopping ${id} (${full ? 'disk almost full' : 'idle'})`);
      await this.stop(id);
    }
  }

  close() { for (const l of this.live.values()) { l.proxy?.close(); for (const s of l.listeners.values()) s.close(); } }
}

module.exports = { SandboxManager, JOB_RE };
