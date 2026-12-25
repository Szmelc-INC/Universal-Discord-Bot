'use strict';
// Guest boxes: where strangers' code runs. Same methods as SandboxManager, a
// much thicker wall: rootless podman with gVisor, so the code talks to a kernel
// written in Go and not to ours.
//
//   <root>/<id>/work      /work inside (read-only unless profile.write)
//   <root>/<id>/inbox     /inbox inside, read-only; attachments, written by the bot
//   <root>/<id>/meta.json never visible inside
//
// systemd:  agentbot-guests.slice                 ceiling for all guests together
//             agentbot-guests-<id>.slice          one box; stopping it kills everything
//               agentbot-guests-<id>-w*.service   trusted host programs (wrapi agent)
//               agentbot-guests-<id>-c.slice      containers, limits from the profile
//                 agentbot-guests-<id>-x*.service one container per command
//                 agentbot-guests-<id>-keep       a container that stays, only while jobs run
//                 agentbot-guests-<id>-j*.service background jobs (output in the journal)
//
// One container per command: nothing survives it except files in /work. gVisor's
// loopback belongs to one container, so while a box has jobs its commands join
// the jobs' container instead (podman exec); otherwise they could not reach them.
//
// podman runs in units of the user manager, never as our child: the bot has
// NoNewPrivileges, with which podman cannot map user ids.
//
// Rule as in sandbox.js: the bot itself never opens a path inside work/.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFile, execFileSync } = require('node:child_process');
const paths = require('./paths');
const egress = require('./egress');
const { LIMITS } = require('./caps');
const { writeJson, newId } = require('./store');
const { SandboxManager, JOB_RE } = require('./sandbox');

const MB = 1024 ** 2;
const CEILING = { memoryMb: 4096, cpuPct: 400, tasksMax: 2048 }; // all guests together
const RUNTIME_MB = 96;    // podman, conmon and the gVisor kernel of one box, on top of memoryMb
const HOST_PART = { memoryMb: 512, cpuPct: 100, tasksMax: 256 }; // for hostUnit(), next to the containers
const FILES_PER_MB = 100; // inode limit: diskMb * this, at least MIN_FILES
const MIN_FILES = 2000;
const MIN_FREE = 5 * 1024 ** 3;  // guests stop earlier than the owner's sandboxes
const MAX_OUTPUT = 256 * 1024;
const MAX_JOBS = 8;
const JOB_LOG = 4 * MB;    // what one job may write to the journal; the rest is dropped
const HOST_HOURS = 2;     // hostUnit() at the latest, should its own time limit fail
const JOB_HOURS = 6;      // a box with jobs is restarted at the latest after this
const KEEP_DAYS = 30;
const CONNECTIONS = 64;   // through the proxy, per box
const ID = /^g[2-9a-hjkmnp-z]{5}$/;

const GUEST_DIR = path.join(paths.ROOT, 'guest');
const CEILING_SLICE = 'agentbot-guests.slice';
const SETUP = 'run guest/setup.sh (agentbot guest setup)';

function run(file, args, { timeout = 20000 } = {}) {
  return new Promise(resolve => {
    execFile(file, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 4 << 20, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
  });
}
const systemctl = (...a) => run('/usr/bin/systemctl', ['--user', ...a]);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const slice = id => `agentbot-guests-${id}.slice`;
const inner = id => `agentbot-guests-${id}-c.slice`;
const unitOf = (id, what) => `agentbot-guests-${id}-${what}`;
const nameOf = (id, what) => `agentbot-guest-${id}-${what}`;

function pins(dir = GUEST_DIR) {
  const version = /^RUNSC_VERSION=(\S+)$/m.exec(fs.readFileSync(path.join(dir, 'setup.sh'), 'utf8'))[1];
  const h = crypto.createHash('sha256');
  for (const f of ['Containerfile', 'guest-entry', 'hosts']) h.update(fs.readFileSync(path.join(dir, f)));
  return { version, image: `localhost/agentbot-guest:${h.digest('hex').slice(0, 12)}` };
}

// Every field is needed; a missing or odd one is an error, not a default.
function cleanProfile(p) {
  if (!p || typeof p !== 'object') throw new Error('a guest box needs a profile');
  const out = { write: p.write === true, net: p.net === true, jobs: p.jobs === true };
  for (const k of ['memoryMb', 'cpuPct', 'tasksMax', 'diskMb', 'execTimeoutSec', ...(p.keepDays === undefined ? [] : ['keepDays'])]) {
    if (!Number.isInteger(p[k]) || p[k] < LIMITS[k].min || p[k] > LIMITS[k].max) throw new Error(`profile.${k}: a whole number from ${LIMITS[k].min} to ${LIMITS[k].max}`);
    out[k] = p[k];
  }
  return out;
}

class GuestBoxes {
  constructor({ root, runRoot, settings, log = () => {}, runscRoot = path.join(os.homedir(), '.local/share/agentbot/runsc'), socketPath, lookup, connect }) {
    Object.assign(this, { root, runRoot, settings, log, socketPath, net: { lookup, connect } });
    this.live = new Map(); // id -> state, see _state()
    this.pins = pins();
    this.runsc = path.join(runscRoot, this.pins.version);
    this.tag = crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 12); // which bot's containers
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    this._writeRuntime();
  }

  // podman reads only this configuration. Two runtimes: host sockets (the egress
  // proxy) can be reached only by boxes that have network. runsc cannot set up
  // cgroups without root, our slices do that; --cgroup-manager is podman's word.
  _writeRuntime() {
    const dir = path.join(this.root, '_runtime');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [name, uds] of [['guest', 'none'], ['guest-net', 'open']]) {
      const file = path.join(dir, name);
      const text = `#!/bin/bash
a=()
while (( $# )); do case $1 in --cgroup-manager) shift 2 ;; --cgroup-manager=*) shift ;; *) a+=("$1"); shift ;; esac; done
exec '${path.join(this.runsc, 'runsc')}' --ignore-cgroups --network=none --host-uds=${uds} "\${a[@]}"
`;
      fs.writeFileSync(file, text, { mode: 0o700 });
      fs.chmodSync(file, 0o700);
    }
    this.conf = path.join(dir, 'containers.conf');
    // The key without "s" is what podman 6 reads, whatever its manual says.
    fs.writeFileSync(this.conf, `[engine]\nruntime_supports_nocgroup = ["guest", "guest-net"]\n[engine.runtimes]\n${['guest', 'guest-net'].map(n => `${n} = [${JSON.stringify(path.join(dir, n))}]`).join('\n')}\n`, { mode: 0o600 });
  }

  // ---- registry -----------------------------------------------------------

  dir(id) {
    if (!ID.test(String(id))) throw new Error(`bad guest box id ${JSON.stringify(id)}`);
    return path.join(this.root, id);
  }
  work(id) { return path.join(this.dir(id), 'work'); }
  home(id) { return path.join(this.dir(id), 'work', '.home'); }
  inbox(id) { return path.join(this.dir(id), 'inbox'); }
  runDir(id) { this.dir(id); return path.join(this.runRoot, id); }
  host(id) { this.meta(id); return null; }
  inside(id) { this.meta(id); return { work: '/work', inbox: '/inbox' }; }

  createGuest({ name = '', bot = null, owner, profile } = {}) {
    if (typeof owner !== 'string' || !owner) throw new Error('a guest box needs an owner');
    profile = cleanProfile(profile);
    let id;
    do id = newId('g'); while (fs.existsSync(this.dir(id)));
    for (const d of ['work', 'inbox']) fs.mkdirSync(path.join(this.dir(id), d), { recursive: true, mode: 0o700 });
    const now = new Date().toISOString();
    const meta = { id, guest: true, name: String(name).slice(0, 60), bot, owner, profile, createdAt: now, lastUsedAt: now, jobs: {} };
    this.save(meta);
    return meta;
  }

  // What is taken away is taken away at once, also from a command that runs.
  async configure(id, profile) {
    const old = this.meta(id).profile;
    profile = cleanProfile({ ...(old.keepDays && { keepDays: old.keepDays }), ...profile });
    const meta = this.patch(id, { profile });
    const perms = ['write', 'net', 'jobs'];
    if (perms.some(k => old[k] && !profile[k]) || (this._state(id).keep && perms.some(k => old[k] !== profile[k]))) await this.stop(id);
    return meta;
  }

  meta(id) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir(id), 'meta.json'), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') throw new Error(`no guest box ${id}`); throw e; }
  }
  has(id) { return ID.test(String(id)) && fs.existsSync(path.join(this.root, id, 'meta.json')); }
  save(meta) { writeJson(path.join(this.dir(meta.id), 'meta.json'), meta); }
  patch(id, fields) { const m = { ...this.meta(id), ...fields, id }; this.save(m); return m; }
  _touch(id) { return this.patch(id, { lastUsedAt: new Date().toISOString() }); }

  list({ owner } = {}) {
    return fs.readdirSync(this.root).filter(d => this.has(d)).map(d => ({ ...this.meta(d), running: !!this.live.get(d)?.pid }))
      .filter(m => owner === undefined || m.owner === owner)
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  async size(id, timeout = 1500) {
    this.meta(id);
    return this._usage(id, timeout).then(u => u.kb * 1024, () => null);
  }

  // Disk use counted as root of a user namespace: chmod 000 hides nothing.
  async _usage(id, timeout = 10000) {
    const r = await run('/usr/bin/bwrap', ['--unshare-all', '--uid', '0', '--gid', '0', '--die-with-parent', '--clearenv', '--setenv', 'PATH', '/usr/bin', '--cap-drop', 'ALL', '--cap-add', 'CAP_DAC_READ_SEARCH',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64', '--proc', '/proc', '--dev', '/dev',
      '--ro-bind', this.work(id), '/w', '--', '/usr/bin/bash', '-c', this._script(), 'usage', '/w'], { timeout });
    const m = /^(\d+) (\d+)\s*$/.exec(r.stdout);
    if (r.code !== 0 || !m) throw new Error('cannot measure the disk use of this sandbox');
    return { kb: Number(m[1]), files: Number(m[2]) };
  }
  _script() { return (this.usageScript ||= fs.readFileSync(path.join(GUEST_DIR, 'usage.sh'), 'utf8')); }

  // ---- readiness and limits -------------------------------------------------

  // podman for housekeeping, outside the guests' slices so that it always has room.
  _podman(args, opts) {
    return run('/usr/bin/systemd-run', ['--user', '--quiet', '--collect', '--pipe', '--wait', '--expand-environment=no', '-E', `CONTAINERS_CONF=${this.conf}`, '--', '/usr/bin/podman', '--log-level=error', ...args], { timeout: 60000, ...opts });
  }

  _ready() {
    return (this.ready ||= (async () => {
      for (const f of ['runsc', 'gvisor-bin/gvisor_sentry']) {
        try { fs.accessSync(path.join(this.runsc, f), fs.constants.X_OK); } catch { throw new Error(`guest boxes are off: gVisor ${this.pins.version} is not installed; ${SETUP}`); }
      }
      if ((await this._podman(['image', 'exists', this.pins.image])).code !== 0) throw new Error(`guest boxes are off: image ${this.pins.image} is missing; ${SETUP}`);
    })().catch(e => { this.ready = null; throw e; }));
  }

  // Sets the limits and reads them back from the kernel: no limits, no start.
  async _limits(id, p) {
    const c = { memoryMb: p.memoryMb + RUNTIME_MB, cpuPct: p.cpuPct, tasksMax: 128 + 3 * p.tasksMax }; // gVisor needs up to 3 host threads per guest process; tasksMax itself is a ulimit inside
    const box = Object.fromEntries(Object.keys(c).map(k => [k, c[k] + HOST_PART[k]]));
    if (!this.cgroup) {
      await systemctl('start', CEILING_SLICE);
      const cg = (await systemctl('show', '-p', 'ControlGroup', '--value', CEILING_SLICE)).stdout.trim();
      if (!cg.endsWith(`/${CEILING_SLICE}`)) throw new Error('guest boxes are off: no systemd user session with cgroups');
      this.cgroup = `/sys/fs/cgroup${cg}`;
    }
    for (const [unit, dir, l] of [[CEILING_SLICE, this.cgroup, CEILING], [slice(id), path.join(this.cgroup, slice(id)), box], [inner(id), this._cg(id), c]]) {
      const want = { 'memory.max': `${l.memoryMb * MB}`, 'memory.swap.max': '0', 'cpu.max': `${l.cpuPct * 1000} 100000`, 'pids.max': `${l.tasksMax}` };
      const ok = () => Object.entries(want).every(([f, v]) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').trim() === v; } catch { return false; } });
      if (ok()) continue;
      await systemctl('start', unit);
      const r = await systemctl('set-property', '--runtime', unit, `MemoryMax=${l.memoryMb}M`, 'MemorySwapMax=0', `CPUQuota=${l.cpuPct}%`, `TasksMax=${l.tasksMax}`);
      if (r.code !== 0 || !ok()) throw new Error(`guest boxes are off: cannot set the limits of ${unit} ${r.stderr.trim()}`);
    }
  }
  _cg(id) { return path.join(this.cgroup, slice(id), inner(id)); }
  _oom(id) { try { return Number(/^oom_kill (\d+)/m.exec(fs.readFileSync(path.join(this._cg(id), 'memory.events'), 'utf8'))[1]); } catch { return 0; } }

  _state(id) {
    let l = this.live.get(id);
    // pid: "something runs", the name the panels look at. kills: running commands -> their stop function.
    if (!l) this.live.set(id, l = { active: 0, keep: false, proxy: null, netLog: [], kills: new Set(), watch: null, get pid() { return this.active || this.keep ? 1 : null; } });
    return l;
  }

  _files(p) { return Math.max(MIN_FILES, p.diskMb * FILES_PER_MB); }

  // Everything that has to be true before code of a guest may run.
  async _prepare(id) {
    const { profile: p } = this.meta(id);
    const l = this._state(id);
    const st = fs.statfsSync(this.root);
    if (st.bavail * st.bsize < MIN_FREE) throw new Error('too little free disk space; sandboxes are paused');
    await this._ready();
    const [, , u] = await Promise.all([this._limits(id, p), p.net && this._openProxy(id, l), this._usage(id)]);
    // Over the limit a box still runs, so that files can be deleted: nothing can be
    // written (fsize=0) and the watchdog kills at any growth. Twice as many files as allowed is too many even for that.
    const max = { kb: p.diskMb * 1024, files: this._files(p) };
    const over = u.kb > max.kb || u.files > max.files;
    if (u.files > 2 * max.files) throw new Error(`this sandbox holds ${u.files} files, the limit is ${max.files}; delete the sandbox to start over`);
    this._watch(id, { kb: Math.max(max.kb, u.kb), files: Math.max(max.files, u.files) }, l);
    return { ...p, over: over && `the sandbox is over its limit (${Math.ceil(u.kb / 1024)} of ${p.diskMb} MB, ${u.files} of ${max.files} files): files can only be deleted until there is room` };
  }

  // Watches the disk while anything runs. It lives in podman's user namespace,
  // where it also sees files the gVisor process holds open after unlink, and it
  // kills by itself. If it dies, the box stops: no watchdog, no code.
  _watch(id, max, l) {
    if (l.watch) return;
    const w = l.watch = spawn('/usr/bin/systemd-run', ['--user', '--quiet', '--collect', '--pipe', '--wait', '--expand-environment=no', '-p', `RuntimeMaxSec=${(JOB_HOURS + 2) * 3600}`, '-E', `CONTAINERS_CONF=${this.conf}`, '--',
      '/usr/bin/podman', 'unshare', '/usr/bin/bash', '-c', this._script(), 'usage', this.work(id), this._cg(id), String(max.kb), String(max.files), String(MIN_FREE / 1024)], { stdio: ['pipe', 'pipe', 'ignore'] });
    let over = false;
    w.stdin.on('error', () => {});
    w.stdout.setEncoding('utf8');
    w.stdout.on('data', d => { if (!over && l.watch === w && /^over$/m.test(d)) { over = true; this._killAll(id, l, 'disk'); } });
    w.once('error', () => {});
    w.once('close', () => {
      if (l.watch !== w) return; // ended by _idle()
      l.watch = null;
      if (over) return;
      this.log(`[guest] ${id}: the disk watchdog died, stopping the box`);
      this._killAll(id, l, 'watchdog');
    });
  }

  _idle(l) {
    if (l.active || l.keep) return;
    const w = l.watch;
    l.watch = null;
    w?.stdin.end();
  }

  _killAll(id, l, why) {
    for (const kill of l.kills) kill(why);
    if (l.keep) this.stop(id).catch(e => this.log(`[guest] ${id}: ${e.message}`));
  }

  // ---- running things -------------------------------------------------------

  _unitArgs(id, what, parent, ...extra) {
    return ['--user', '--quiet', '--collect', '--expand-environment=no', `--unit=${unitOf(id, what)}`, `--description=agentbot guest box ${id}`, `--slice=${parent}`,
      '-p', 'KillMode=control-group', '-p', 'TimeoutStopSec=3', '-p', 'OOMPolicy=continue', '-p', 'LimitCORE=0', '-p', 'LimitFSIZE=16G', ...(parent === inner(id) ? ['-E', `CONTAINERS_CONF=${this.conf}`] : []), ...extra];
  }

  _runArgs(id, p, what, { stdin = false } = {}) {
    const mount = (src, dst, ro) => ['--mount', `type=bind,src=${src},dst=${dst},ro=${ro},nosuid,nodev`];
    const proxy = 'http://127.0.0.1:3128';
    const env = {
      HOME: p.write ? '/work/.home' : '/tmp/home', USER: 'guest', LOGNAME: 'guest', LANG: 'C.UTF-8', TERM: 'xterm-256color', INBOX: '/inbox', MPLBACKEND: 'Agg', PIP_BREAK_SYSTEM_PACKAGES: '1',
      ...(p.net && {
        HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
        NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1',
      }),
    };
    return ['/usr/bin/podman', '--log-level=error', '--runtime', p.net ? 'guest-net' : 'guest', 'run', '--rm', '--pull=never', '--name', nameOf(id, what),
      '--label', `agentbot.bot=${this.tag}`, '--label', `agentbot.box=${id}`, ...(stdin ? ['-i'] : []),
      '--read-only', '--cap-drop=all', '--security-opt=no-new-privileges', '--userns=keep-id:uid=1000,gid=1000', '--user=1000:1000', '--passwd=false',
      '--network=none', '--no-hosts', '--hostname=box', '--http-proxy=false', '--sdnotify=ignore', '--log-driver=none', '--no-healthcheck', '--cgroups=disabled',
      '--tmpfs', '/sys/class/dmi:ro,size=4k', '--tmpfs', '/sys/devices/virtual/dmi:ro,size=4k', // the model of the mainboard is nobody's business
      '--memory', `${p.memoryMb}m`, '--cpus', String(Math.ceil(p.cpuPct / 100)), '--shm-size=64m', // what programs inside see; the slice enforces
      '--ulimit', `nproc=${p.tasksMax}`, '--ulimit', `fsize=${p.over ? 0 : p.diskMb * MB}`, '--ulimit', 'nofile=4096', '--ulimit', 'core=0',
      ...mount(this.work(id), '/work', !p.write), ...mount(this.inbox(id), '/inbox', true), ...(p.net ? mount(path.join(this.runDir(id), 'net'), '/run/egress', true) : []),
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '-w', '/work', this.pins.image];
  }

  // Foreground command: { command } for bash or { argv }. stdin: string or
  // Buffer; stdinFd: an open file. raw: output stays a Buffer without our notes.
  // Resolves { code, output, truncated, timedOut, aborted, reason, note, ms }.
  async exec(id, { command, argv, stdin, stdinFd, timeoutSec, signal, onOutput, raw = false, maxOutput = MAX_OUTPUT } = {}) {
    if (argv ? !argv.length : typeof command !== 'string' || !command.trim()) throw new Error('empty command');
    const args = argv ? argv.map(String) : ['/bin/bash', '-c', command];
    const max = this._touch(id).profile.execTimeoutSec;
    const limit = Math.min(Math.max(Number(timeoutSec) || max, 1), max);
    const l = this._state(id);
    l.active++;
    try {
      const p = await this._prepare(id);
      if (signal?.aborted) return { code: 130, output: raw ? Buffer.alloc(0) : '', truncated: false, timedOut: false, aborted: true, ms: 0 };
      const what = `x${newId('x').slice(1)}`;
      const hasStdin = stdin !== undefined || stdinFd !== undefined;
      const inJobs = l.keep;
      const cmd = inJobs ? this._execArgs(id, what, args, hasStdin) : [...this._runArgs(id, p, what, { stdin: hasStdin }), ...args];
      const oom = this._oom(id);
      const r = await this._collect(id, l, [...this._unitArgs(id, what, inner(id), '-p', `RuntimeMaxSec=${limit + 10}`), '--pipe', '--wait', '--', ...cmd],
        { what, inJobs, limit, stdin, stdinFd, signal, onOutput, maxOutput, raw });
      if ([125, 126, 127].includes(r.code) && /^Error: /m.test(r.output.toString())) { // podman's words: they name host paths
        this.log(`[guest] ${id}: ${r.output.toString().trim().slice(0, 500)}`);
        this.ready = null;
        await this._podman(['rm', '-f', '-i', '-t', '0', nameOf(id, what)]);
        await this._ready();
        throw new Error('the sandbox did not start (details in the log of the bot)');
      }
      if (r.code !== 0 && !r.reason && this._oom(id) > oom) r.reason = 'memory';
      r.note = p.over || null;
      if (raw) return r;
      const notes = { memory: `out of memory (${p.memoryMb} MB)`, disk: `disk limit exceeded (${p.diskMb} MB, ${this._files(p)} files)`, watchdog: 'stopped by the sandbox' };
      return { ...r, output: r.output.toString() + (r.reason ? `\n[killed: ${notes[r.reason]}]` : '') + (r.note ? `\n[${r.note}]` : '') };
    } finally {
      l.active--;
      this._idle(l);
      if (this.has(id)) this._touch(id);
    }
  }

  // Inside the jobs' container. Every command gets its own pid namespace: when its
  // unshare ends or is killed, everything it started dies, detached or not, and
  // the command can neither see nor hide from that. BOX_RUN marks this unshare.
  _execArgs(id, what, args, stdin) {
    return ['/usr/bin/podman', '--log-level=error', 'exec', ...(stdin ? ['-i'] : []), '-e', `BOX_RUN=${what}`, '-w', '/work', nameOf(id, 'keep'),
      '/usr/bin/unshare', '--user', '--map-current-user', '--pid', '--fork', '--kill-child', '--mount-proc', '--', ...args];
  }

  async _killInside(id, what) {
    const script = 'for p in /proc/[0-9]*; do [[ $(cat "$p/comm") == unshare ]] && grep -qzx "BOX_RUN=$1" "$p/environ" && kill -9 "${p#/proc/}"; done 2>/dev/null; true';
    await this._podman(['exec', nameOf(id, 'keep'), '/bin/bash', '-c', script, 'kill', what], { timeout: 10000 });
  }

  _collect(id, l, args, { what, inJobs, limit, stdin, stdinFd, signal, onOutput, maxOutput, raw }) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const child = spawn('/usr/bin/systemd-run', args, { stdio: [stdinFd ?? (stdin === undefined ? 'ignore' : 'pipe'), 'pipe', 'pipe'] });
      if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(stdin); }
      // Keep the head and the tail: errors usually sit at the end.
      const head = [];
      const tail = [];
      let headLen = 0;
      let tailLen = 0;
      let dropped = 0;
      const add = d => {
        onOutput?.(d.toString());
        if (headLen < maxOutput / 2) { head.push(d); headLen += d.length; return; }
        tail.push(d);
        tailLen += d.length;
        while (tailLen - tail[0].length > maxOutput / 2) { const n = tail.shift().length; tailLen -= n; dropped += n; }
      };
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      const state = { timedOut: false, aborted: false, reason: null };
      let killing = false;
      let open = true;
      const kill = async why => {
        if (why === 'timedOut' || why === 'aborted') state[why] = true; else state.reason ||= why;
        if (killing) return;
        killing = true;
        if (inJobs && l.keep) await this._killInside(id, what);
        // Again and again: the unit may not even exist yet.
        while (open) { await systemctl('kill', '-s', 'KILL', `${unitOf(id, what)}.service`); await sleep(200); }
      };
      l.kills.add(kill);
      const timer = setTimeout(kill, limit * 1000, 'timedOut');
      const onAbort = () => kill('aborted');
      if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
      const done = () => { open = false; clearTimeout(timer); l.kills.delete(kill); signal?.removeEventListener('abort', onAbort); };
      child.once('error', e => { done(); reject(e); });
      child.once('close', async code => {
        done();
        // Killed from outside (also by the watchdog or for memory): podman had no chance to clean up.
        if (!inJobs && (killing || code > 127)) await this._podman(['rm', '-f', '-i', '-t', '0', nameOf(id, what)]);
        await new Promise(r => setImmediate(r)); // let the watchdog's last word arrive
        const parts = dropped && !raw ? [...head, Buffer.from(`\n[... ${dropped} bytes dropped ...]\n`), ...tail] : [...head, ...tail];
        resolve({ code: code ?? 137, output: Buffer.concat(parts), truncated: dropped > 0, ms: Date.now() - t0, ...state });
      });
    });
  }

  // A trusted program of ours ON THE HOST (`wrapi agent`), inside the box's
  // slice. The files it writes for the guest count, so the watchdog runs too.
  async hostUnit(id, argv, { stdin = '', onLine, signal } = {}) {
    this._touch(id);
    const l = this._state(id);
    l.active++;
    try {
      await this._prepare(id);
      if (signal?.aborted) return { code: 1, stderr: 'aborted' };
      return await this._host(id, l, argv, { stdin, onLine, signal });
    } finally {
      l.active--;
      this._idle(l);
      if (this.has(id)) this._touch(id);
    }
  }

  _host(id, l, argv, { stdin, onLine, signal }) {
    const what = `w${newId('x').slice(1)}`;
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/systemd-run', [...this._unitArgs(id, what, slice(id), '-p', 'NoNewPrivileges=yes', '-p', `RuntimeMaxSec=${HOST_HOURS * 3600}`), '--pipe', '--wait', '--', ...argv], { stdio: ['pipe', 'pipe', 'pipe'] });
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
      let open = true;
      const stop = async why => {
        if (why === 'disk') stderr += '\nthe disk limit of the sandbox was exceeded';
        while (open) { await systemctl('stop', `${unitOf(id, what)}.service`); await sleep(200); }
      };
      const onAbort = () => stop('aborted');
      l.kills.add(stop);
      if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
      const done = () => { open = false; l.kills.delete(stop); signal?.removeEventListener('abort', onAbort); };
      child.once('error', e => { done(); reject(e); });
      child.once('close', code => { done(); if (buf.trim()) onLine?.(buf); resolve({ code, stderr }); });
    });
  }

  // argv prefix: `<runner> -- argv...` runs argv in the box, see bin/guest-exec.
  runner(id) {
    this.meta(id);
    return [process.execPath, path.join(paths.ROOT, 'bin', 'guest-exec'), '--socket', this.socketPath || paths.socketPath(), id];
  }

  // ---- background jobs ---------------------------------------------------------

  // Starts the container that stays while jobs run.
  _keeper(id, p, l) {
    return (l.keeping ||= (async () => {
      if (l.keep) return;
      const what = 'keep';
      await this._podman(['rm', '-f', '-i', '-t', '0', nameOf(id, what)]);
      const r = await run('/usr/bin/systemd-run', [...this._unitArgs(id, what, inner(id), '-p', `RuntimeMaxSec=${JOB_HOURS * 3600}`), '--', ...this._runArgs(id, p, what), 'sleep', 'infinity']);
      if (r.code !== 0) throw new Error('the sandbox did not start');
      for (let i = 0; i < 40; i++) {
        // guest-entry starts the command last, so with network the bridge is up by then.
        if ((await this._podman(['exec', nameOf(id, what), '/usr/bin/pgrep', '-x', 'sleep'])).code === 0) { l.keep = true; return; }
        await sleep(50);
      }
      await this.stop(id);
      throw new Error('the sandbox did not start');
    })().finally(() => { l.keeping = null; }));
  }

  // `port` is ignored: guests never get a port on the host.
  async startJob(id, { name, command } = {}) {
    if (!JOB_RE.test(String(name))) throw new Error('job name: lowercase letters and digits, starting with a letter, max 20');
    if (typeof command !== 'string' || !command.trim()) throw new Error('empty command');
    if (!this._touch(id).profile.jobs) throw new Error('background jobs are not allowed in this sandbox');
    const up = (await this.jobs(id)).filter(j => j.active);
    if (up.some(j => j.name === name)) throw new Error(`job ${name} is already running`);
    if (up.length >= MAX_JOBS) throw new Error(`at most ${MAX_JOBS} jobs at the same time`);
    const l = this._state(id);
    l.active++;
    try {
      const p = await this._prepare(id);
      if (p.over) throw new Error(p.over);
      await this._keeper(id, p, l);
      const what = `j${name}`;
      const r = await run('/usr/bin/systemd-run', [...this._unitArgs(id, what, inner(id), '-p', 'LogRateLimitBurst=2000'), '--',
        // Counted here, outside the box: the journal is the host's, and a flood would push out everything else in it.
        '/usr/bin/bash', '-c', `"$@" 2>&1 | { /usr/bin/stdbuf -o0 /usr/bin/head -c ${JOB_LOG}; /usr/bin/cat > /dev/null; }`, 'job',
        ...this._execArgs(id, what, ['/bin/bash', '-c', command], false)]);
      if (r.code !== 0) throw new Error('the job did not start');
      const meta = this.meta(id);
      meta.jobs[name] = { command, startedAt: new Date().toISOString(), port: null };
      const old = Object.keys(meta.jobs).filter(n => n !== name && !up.some(j => j.name === n));
      for (const n of old.slice(0, Math.max(0, Object.keys(meta.jobs).length - 25))) delete meta.jobs[n];
      this.save(meta);
      return { name, ...meta.jobs[name] };
    } finally { l.active--; this._idle(l); }
  }

  async jobs(id) {
    const meta = this.meta(id);
    const names = Object.keys(meta.jobs);
    if (!names.length) return [];
    const r = await systemctl('list-units', '--plain', '--no-legend', '--full', `${unitOf(id, 'j')}*`);
    const up = new Set([...r.stdout.matchAll(/agentbot-guests-\w+-j(\w+)\.service\s+\S+\s+(active|activating)/g)].map(m => m[1]));
    return names.map(name => ({ name, active: up.has(name), ...meta.jobs[name] }));
  }

  async jobLogs(id, name, lines = 60) {
    if (!JOB_RE.test(String(name))) throw new Error('bad job name');
    const since = this.meta(id).jobs[name]?.startedAt;
    if (!since) throw new Error(`no job ${name}`);
    const r = await run('/usr/bin/journalctl', ['--user', '-u', unitOf(id, `j${name}`), '-n', String(Math.min(Math.max(lines, 1), 500)), '-o', 'cat', '--no-pager', '_TRANSPORT=stdout', '--since', `@${Math.floor(Date.parse(since) / 1000)}`]);
    return r.stdout.split('\n').filter(x => !x.includes(this.root) && !x.includes(os.homedir())).join('\n').trimEnd(); // podman's own errors name host paths
  }

  async stopJob(id, name) {
    if (!JOB_RE.test(String(name))) throw new Error('bad job name');
    this.meta(id);
    if (this._state(id).keep) await this._killInside(id, `j${name}`);
    await systemctl('stop', `${unitOf(id, `j${name}`)}.service`);
    await this._endKeeper(id);
  }

  async _endKeeper(id) {
    const l = this._state(id);
    if (l.keep && !l.active && !(await this.jobs(id)).some(j => j.active) && !l.active) await this.stop(id);
  }

  // ---- files ----------------------------------------------------------------------

  // Tools and the libraries they load, nothing else: a symlink planted in work/
  // cannot even lead to the host's /usr.
  _tools() {
    if (this.tools) return this.tools;
    const bins = ['bash', 'cat', 'dirname', 'find', 'head', 'mkdir', 'stat'].map(b => `/usr/bin/${b}`);
    const libs = new Set(execFileSync('/usr/bin/ldd', bins, { encoding: 'utf8' }).match(/\/\S+\.so\S*/g));
    this.tools = [...bins, ...libs].flatMap(f => ['--ro-bind', fs.realpathSync(f), f.replace(/^\/lib(64)?\//, '/usr/lib/')]);
    return this.tools;
  }

  _fs(id, argv, { stdin, max = 8 << 20, timeout = 15000 } = {}) {
    this.meta(id);
    const args = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--cap-drop', 'ALL', ...this._tools(),
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64', '--setenv', 'PATH', '/usr/bin', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--bind', this.work(id), '/work', '--ro-bind', this.inbox(id), '/inbox', '--chdir', '/work', '--', ...argv];
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/bwrap', args, { stdio: ['pipe', 'pipe', 'pipe'] });
      const out = [];
      let n = 0;
      let err = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
      child.stdout.on('data', d => { n += d.length; if (n <= max) out.push(d); else child.kill('SIGKILL'); });
      child.stderr.on('data', d => { if (err.length < 2000) err += d; });
      child.once('error', e => { clearTimeout(timer); reject(e); });
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
      child.once('close', code => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(err.trim().replace(/^\/usr\/bin\//, '') || `file operation failed (${code ?? 'timeout'})`));
        return resolve(Buffer.concat(out));
      });
    });
  }

  async writeFile(id, file, content) {
    const { profile: p } = this.meta(id);
    if (!p.write) throw new Error('this sandbox is read-only');
    if (Buffer.byteLength(content) + (await this._usage(id)).kb * 1024 > p.diskMb * MB) throw new Error(`over the disk limit of this sandbox (${p.diskMb} MB)`);
    return SandboxManager.prototype.writeFile.call(this, id, file, content);
  }

  // Returns the path as commands see it; a host path is not for guests' prompts.
  // The inbox counts on its own, up to the disk limit: the oldest files make room.
  addInbox(id, name, data) {
    const max = this.meta(id).profile.diskMb * MB;
    if (data.length > max) throw new Error('larger than the disk limit of this sandbox');
    const dir = this.inbox(id); // only we write here
    const old = fs.readdirSync(dir).map(f => ({ f: path.join(dir, f), st: fs.lstatSync(path.join(dir, f)) })).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
    let sum = old.reduce((n, x) => n + x.st.size, data.length);
    while (old.length && (sum > max || old.length >= MIN_FILES)) { const x = old.shift(); fs.unlinkSync(x.f); sum -= x.st.size; }
    return `/inbox/${path.basename(SandboxManager.prototype.addInbox.call(this, id, name, data))}`;
  }

  // ---- network --------------------------------------------------------------------

  async _openProxy(id, l) {
    if (l.proxy) return;
    const server = l.proxy = egress.createProxy({
      ...this.net,
      decide: host => this.decide(id, host),
      record: e => { l.netLog.push({ ts: Date.now(), ...e }); if (l.netLog.length > 200) l.netLog.shift(); },
    });
    server.maxConnections = CONNECTIONS;
    try { await egress.listen(server, path.join(this.runDir(id), 'net', 'proxy.sock')); }
    catch (e) { l.proxy = null; throw e; }
  }

  netMode(id) { return this.meta(id).profile.net ? 'allowlist' : 'off'; }

  // The list or nothing. Nobody is asked.
  async decide(id, host) {
    const m = this.meta(id);
    return m.profile.net === true && egress.matchesDomain(this.settings.get('guestNetAllow', { bot: m.bot }), host);
  }

  // ---- lifecycle -------------------------------------------------------------------

  async stop(id) {
    this.dir(id);
    const l = this._state(id);
    const was = l.keep || l.active;
    l.keep = false;
    if (this.cgroup) try { fs.writeFileSync(path.join(this._cg(id), 'cgroup.kill'), '1'); } catch { /* nothing runs */ }
    await systemctl('stop', slice(id));
    if (was) await this._clean(id);
    l.proxy?.close();
    l.proxy?.closeAllConnections();
    l.proxy = null;
    this._idle(l);
  }

  _clean(id) { return this._podman(['rm', '-f', '-t', '0', '--filter', `label=agentbot.bot=${this.tag}`, ...(id ? ['--filter', `label=agentbot.box=${id}`] : [])]); }

  async remove(id) {
    this.meta(id);
    const l = this._state(id);
    await this.stop(id);
    for (let i = 0; i < 50 && l.active; i++) await sleep(100); // commands notice that they are dead
    this.live.delete(id);
    await systemctl('revert', slice(id), inner(id));
    // Now that nothing of the guest runs, work/ cannot change under us. rm copes
    // with trees deeper than PATH_MAX, node's rmSync does not.
    await run('/usr/bin/chmod', ['-R', 'u+rwX', '--', this.dir(id)], { timeout: 60000 });
    const r = await run('/usr/bin/rm', ['-rf', '--', this.dir(id)], { timeout: 120000 });
    fs.rmSync(this.runDir(id), { recursive: true, force: true });
    if (r.code !== 0) throw new Error(`guest box ${id} was not deleted completely`);
  }

  // Unlike the owner's sandboxes nothing survives a restart of the bot: while it
  // was away nobody watched. Only containers with our label are touched.
  async recover() {
    const r = await this._podman(['ps', '-a', '--filter', `label=agentbot.bot=${this.tag}`, '--format', '{{.Label "agentbot.box"}}']);
    if (r.code !== 0) throw new Error(`podman: ${r.stderr.trim().slice(0, 200)}`);
    const ids = new Set(r.stdout.split('\n').filter(x => ID.test(x)));
    for (const id of ids) await systemctl('stop', slice(id));
    if (ids.size) { await this._clean(); this.log(`[guest] stopped ${ids.size} box(es) left from the last run`); }
  }

  // Every minute: ends containers without jobs, deletes boxes nobody came back to.
  async sweep(now = Date.now()) {
    for (const m of this.list()) {
      const l = this.live.get(m.id);
      if (l?.active) continue;
      try {
        if (l?.keep) await this._endKeeper(m.id);
        if (l?.keep) {
          // The container itself may be gone: out of memory, or its time is over.
          if ((await systemctl('is-active', `${unitOf(m.id, 'keep')}.service`)).code !== 0) await this.stop(m.id);
          continue;
        }
        if (now - Date.parse(m.lastUsedAt) > (m.profile.keepDays || KEEP_DAYS) * 86400e3) { this.log(`[guest] deleting unused box ${m.id}`); await this.remove(m.id); }
        else if (l?.proxy && now - Date.parse(m.lastUsedAt) > this.settings.get('idleStopMin') * 60e3) { await this.stop(m.id); this.live.delete(m.id); }
      } catch (e) { this.log(`[guest] sweep ${m.id}: ${e.message}`); }
    }
  }

  async status() {
    const ready = await this._ready().then(() => null, e => e.message);
    const read = f => { try { return Number(fs.readFileSync(path.join(this.cgroup, f), 'utf8')); } catch { return 0; } };
    return {
      ready: !ready, error: ready, runsc: this.pins.version, image: this.pins.image,
      slice: { name: CEILING_SLICE, memory: read('memory.current'), memoryMax: CEILING.memoryMb * MB, tasks: read('pids.current'), tasksMax: CEILING.tasksMax, cpuPct: CEILING.cpuPct },
      boxes: await Promise.all(this.list().map(async b => ({ ...b, size: await this.size(b.id), jobs: await this.jobs(b.id) }))),
    };
  }

  // The bot goes away: nobody would watch the boxes any more.
  close() {
    const up = [...this.live].filter(([, l]) => l.pid).map(([id]) => slice(id));
    if (up.length) spawnSync('/usr/bin/systemctl', ['--user', 'stop', '--no-block', ...up], { timeout: 5000, stdio: 'ignore' });
    for (const l of this.live.values()) { l.proxy?.close(); l.proxy = null; l.keep = false; l.watch?.stdin.end(); }
  }
}

// These only go through _fs(), so they are as safe here as there.
for (const m of ['stat', 'readFile', 'listDir', 'tree']) GuestBoxes.prototype[m] = SandboxManager.prototype[m];

module.exports = { GuestBoxes, CEILING, ID };
