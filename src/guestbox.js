'use strict';
// Guest boxes: where the code of other people runs, strangers and team alike. Same
// methods as SandboxManager, two much thicker walls: gVisor, so the code talks to a
// kernel written in Go and not to ours, and around it a jail (guest/jail), so that
// whoever gets through the first finds nothing of the host behind it.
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
// Every jail has a podman of its own whose state is in memory: no shared storage.
//
// They start in units of the user manager, never as our child: the bot has
// NoNewPrivileges, with which nobody can map user ids.
//
// Rule as in sandbox.js: the bot itself never opens a path inside work/.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFile, execFileSync } = require('node:child_process');
const paths = require('./paths');
const egress = require('./egress');
const ipc = require('./ipc');
const { LIMITS } = require('./caps');
const { writeJson, newId } = require('./store');
const { SandboxManager, JOB_RE } = require('./sandbox');

const MB = 1024 ** 2;
const CEILING = { memoryMb: 4096, cpuPct: 400, tasksMax: 2048 }; // all guests together
const CPU_WEIGHT = 20;    // of 100: when the machine is busy, guests wait
const RUNTIME_MB = 128;   // the jail, podman, conmon and the gVisor kernel of one box, on top of memoryMb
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
const NET_BYTES = 2 * 1024 ** 3; // through the proxy, per box and hour, both directions
const WRITTEN_MB = 8192;  // written to the disk while a box is busy, deleted or not: an SSD wears out
const MAX_STDIN = 32 * MB;
const MAX_RAW = 8 * MB;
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

function pins(dir = GUEST_DIR) {
  const version = /^RUNSC_VERSION=(\S+)$/m.exec(fs.readFileSync(path.join(dir, 'setup.sh'), 'utf8'))[1];
  const h = crypto.createHash('sha256');
  for (const f of ['Containerfile', 'guest-entry', 'hosts', 'export']) h.update(fs.readFileSync(path.join(dir, f)));
  return { version, image: h.digest('hex').slice(0, 12) };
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
  constructor({ root, runRoot, settings, log = () => {}, share = path.join(os.homedir(), '.local/share/agentbot'), socketPath, writtenMb = WRITTEN_MB, lookup, connect }) {
    Object.assign(this, { root, runRoot, settings, log, socketPath, writtenMb, net: { lookup, connect } });
    this.live = new Map(); // id -> state, see _state()
    this.pins = pins();
    this.runsc = path.join(share, 'runsc', this.pins.version);
    this.rootfs = path.join(share, 'rootfs', this.pins.image);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    this._writeRuntime();
  }

  // What podman reads inside the jail, where this directory is /podman. Two runtimes:
  // host sockets (the egress proxy) can be reached only by boxes that have network.
  // runsc cannot set up cgroups without root, our slices do that; --cgroup-manager
  // is podman's word.
  _writeRuntime() {
    this.runtime = path.join(this.root, '_runtime');
    fs.rmSync(this.runtime, { recursive: true, force: true });
    fs.mkdirSync(this.runtime, { recursive: true, mode: 0o700 });
    const put = (name, text, mode = 0o600) => fs.writeFileSync(path.join(this.runtime, name), text, { mode });
    for (const [name, uds] of [['guest', 'none'], ['guest-net', 'open']]) {
      put(name, `#!/bin/bash
a=()
while (( $# )); do case $1 in --cgroup-manager) shift 2 ;; --cgroup-manager=*) shift ;; *) a+=("$1"); shift ;; esac; done
exec /runsc/runsc --ignore-cgroups --network=none --host-uds=${uds} "\${a[@]}"
`, 0o700);
    }
    // How anything starts in the jail: no variables, no groups, no way to gain rights.
    // The two ids say "user namespace is ready" to podman; the numbers mean nothing here.
    put('enter', `#!/bin/bash
exec /usr/bin/env -i PATH=/usr/bin HOME=/tmp XDG_RUNTIME_DIR=/run XDG_DATA_HOME=/run XDG_CONFIG_HOME=/run/config TMPDIR=/tmp LANG=C.UTF-8 \\
  _CONTAINERS_USERNS_CONFIGURED=done _CONTAINERS_ROOTLESS_UID=1000 _CONTAINERS_ROOTLESS_GID=1000 \\
  /usr/bin/setpriv --clear-groups --no-new-privs -- "$@"
`, 0o700);
    // The key without "s" is what podman 6 reads, whatever its manual says.
    put('containers.conf', '[engine]\nruntime_supports_nocgroup = ["guest", "guest-net"]\n[engine.runtimes]\nguest = ["/podman/guest"]\nguest-net = ["/podman/guest-net"]\n');
    put('storage.conf', '[storage]\ndriver = "vfs"\nrunroot = "/run/podman/run"\ngraphroot = "/run/podman/storage"\n');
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

  _ready() {
    return (this.ready ||= (async () => {
      for (const f of ['runsc', 'gvisor-bin/gvisor_sentry']) {
        try { fs.accessSync(path.join(this.runsc, f), fs.constants.X_OK); } catch { throw new Error(`guest boxes are off: gVisor ${this.pins.version} is not installed; ${SETUP}`); }
      }
      if (!fs.existsSync(path.join(this.rootfs, 'usr/local/bin/guest-entry'))) throw new Error(`guest boxes are off: image ${this.pins.image} is missing; ${SETUP}`);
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
      const r = await systemctl('set-property', '--runtime', unit, `MemoryMax=${l.memoryMb}M`, 'MemorySwapMax=0', `CPUQuota=${l.cpuPct}%`, `TasksMax=${l.tasksMax}`, ...(unit === CEILING_SLICE ? [`CPUWeight=${CPU_WEIGHT}`] : []));
      if (r.code !== 0 || !ok()) throw new Error(`guest boxes are off: cannot set the limits of ${unit} ${r.stderr.trim()}`);
    }
  }
  _cg(id) { return path.join(this.cgroup, slice(id), inner(id)); }
  _oom(id) { try { return Number(/^oom_kill (\d+)/m.exec(fs.readFileSync(path.join(this._cg(id), 'memory.events'), 'utf8'))[1]); } catch { return 0; } }

  _state(id) {
    let l = this.live.get(id);
    // pid: "something runs", the name the panels look at. kills: running commands -> their stop function.
    if (!l) this.live.set(id, l = { active: 0, keep: false, proxy: null, net: null, netLog: [], kills: new Set(), watch: null, get pid() { return this.active || this.keep ? 1 : null; } });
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

  // Watches the disk while anything runs. It is the owner of the jails' user
  // namespaces, so it also sees files the gVisor process holds open after unlink, and
  // it kills by itself. If it dies, the box stops: no watchdog, no code.
  _watch(id, max, l) {
    if (l.watch) return;
    const w = l.watch = spawn('/usr/bin/systemd-run', ['--user', '--quiet', '--collect', '--pipe', '--wait', '--expand-environment=no', '-p', `RuntimeMaxSec=${(JOB_HOURS + 2) * 3600}`, '--',
      '/usr/bin/bash', '-c', this._script(), 'usage', this.work(id), this._cg(id), String(max.kb), String(max.files), String(MIN_FREE / 1024), String(this.writtenMb * 1024)], { stdio: ['pipe', 'pipe', 'ignore'] });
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
      '-p', 'KillMode=control-group', '-p', 'TimeoutStopSec=3', '-p', 'OOMPolicy=continue', '-p', 'LimitCORE=0', '-p', 'LimitFSIZE=16G', ...extra];
  }

  // argv that runs args as root of the jail of this box, see guest/jail.
  _jail(id, p, args) {
    return ['/usr/bin/unshare', '--map-root-user', '--map-auto', '--mount', '--pid', '--net', '--ipc', '--uts', '--cgroup', '--fork', '--kill-child',
      path.join(GUEST_DIR, 'jail'), this.work(id), p.write ? 'rw' : 'ro', this.inbox(id), p.net ? path.join(this.runDir(id), 'net') : '-', this.runsc, this.rootfs, this.runtime, ...args];
  }

  _runArgs(id, p, { stdin = false } = {}) {
    const mount = (src, dst, ro) => ['--mount', `type=bind,src=${src},dst=${dst},ro=${ro},nosuid,nodev`];
    // Inside, 1000 is the guest and owns /work; root and all others are ids that own nothing on the host.
    const ids = ['0:1:1000', '1000:0:1', '1001:1001:64536'];
    const proxy = 'http://127.0.0.1:3128';
    const env = {
      HOME: p.write ? '/work/.home' : '/tmp/home', USER: 'guest', LOGNAME: 'guest', LANG: 'C.UTF-8', TERM: 'xterm-256color', INBOX: '/inbox', MPLBACKEND: 'Agg', PIP_BREAK_SYSTEM_PACKAGES: '1',
      ...(p.net && {
        HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
        NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1',
      }),
    };
    return this._jail(id, p, ['/usr/bin/podman', '--log-level=error', '--runtime', p.net ? 'guest-net' : 'guest', 'run', '--name', 'box', ...(stdin ? ['-i'] : []),
      '--read-only', '--cap-drop=all', '--security-opt=no-new-privileges', ...ids.flatMap(m => ['--uidmap', m, '--gidmap', m]), '--user=1000:1000', '--passwd=false',
      '--network=none', '--no-hosts', '--hostname=box', '--http-proxy=false', '--sdnotify=ignore', '--log-driver=none', '--no-healthcheck', '--cgroups=disabled',
      '--tmpfs', '/sys/class/dmi:ro,size=4k', '--tmpfs', '/sys/devices/virtual/dmi:ro,size=4k', // the model of the mainboard is nobody's business
      '--memory', `${p.memoryMb}m`, '--cpus', String(Math.ceil(p.cpuPct / 100)), '--shm-size=64m', // what programs inside see; the slice enforces
      '--ulimit', `nproc=${p.tasksMax}`, '--ulimit', `fsize=${p.over ? 0 : p.diskMb * MB}`, '--ulimit', 'nofile=4096', '--ulimit', 'core=0',
      ...mount('/box/work', '/work', !p.write), ...mount('/box/inbox', '/inbox', true), ...(p.net ? mount('/box/net', '/run/egress', true) : []),
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '-w', '/work', '--rootfs', '/rootfs', '/usr/local/bin/guest-entry']);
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
      const cmd = inJobs ? this._execArgs(l, what, args, hasStdin) : [...this._runArgs(id, p, { stdin: hasStdin }), ...args];
      const oom = this._oom(id);
      const r = await this._collect(id, l, [...this._unitArgs(id, what, inner(id), '-p', `RuntimeMaxSec=${limit + 10}`), '--pipe', '--wait', '--', ...cmd],
        { what, inJobs, limit, stdin, stdinFd, signal, onOutput, maxOutput, raw });
      if ([125, 126, 127].includes(r.code) && /^(Error|unshare|mount|starting container): /m.test(r.output.toString())) { // words of the jail or podman
        this.log(`[guest] ${id}: ${r.output.toString().trim().slice(0, 500)}`);
        this.ready = null;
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
  _execArgs(l, what, args, stdin) {
    return this._inJail(l, ['/usr/bin/podman', '--log-level=error', 'exec', ...(stdin ? ['-i'] : []), '-e', `BOX_RUN=${what}`, '-w', '/work', 'box',
      '/usr/bin/unshare', '--user', '--map-current-user', '--pid', '--fork', '--kill-child', '--mount-proc', '--', ...args]);
  }

  // argv that joins the jail of the jobs' container.
  _inJail(l, args) {
    return ['/usr/bin/nsenter', '-t', String(l.jail), '--user', '--mount', '--pid', '--net', '--ipc', '--uts', '--cgroup', '-S', '0', '-G', '0', '--root', '--wd=/', '--', '/podman/enter', ...args];
  }

  // First process of the keeper's jail: the child of its unshare, alone in a pid
  // namespace. Checked, because joining the wrong process would mean no jail.
  async _jailPid(id) {
    const main = (await systemctl('show', '-p', 'MainPID', '--value', `${unitOf(id, 'keep')}.service`)).stdout.trim();
    try {
      const pid = fs.readFileSync(`/proc/${main}/task/${main}/children`, 'utf8').trim();
      const own = ['user', 'pid', 'mnt', 'net'].every(n => fs.readlinkSync(`/proc/${pid}/ns/${n}`) !== fs.readlinkSync(`/proc/self/ns/${n}`));
      if (/^\d+$/.test(pid) && own && fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').includes(`/${inner(id)}/`)) return pid;
    } catch { /* not there yet */ }
    return null;
  }

  async _killInside(l, what) {
    const script = 'for p in /proc/[0-9]*; do [[ $(cat "$p/comm") == unshare ]] && grep -qzx "BOX_RUN=$1" "$p/environ" && kill -9 "${p#/proc/}"; done 2>/dev/null; true';
    const [file, ...args] = this._inJail(l, ['/usr/bin/podman', 'exec', 'box', '/bin/bash', '-c', script, 'kill', what]);
    await run(file, args, { timeout: 10000 });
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
        if (inJobs && l.keep) await this._killInside(l, what);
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

  // It is ours, but it reads what guests wrote and does what a web AI says. So it
  // sees /usr, itself, this box and a socket that can only run commands in this box.
  _hostArgs(id, argv) {
    const ro = f => ['--ro-bind', f, f];
    const code = ['bin/guest-exec', 'src/ipc.js', 'src/paths.js'].flatMap(f => ro(path.join(paths.ROOT, f)));
    return ['/usr/bin/bwrap', '--unshare-all', '--share-net', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv', // the net for WRAPI on 127.0.0.1
      '--setenv', 'PATH', '/usr/bin', '--setenv', 'HOME', '/tmp/home', '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'WRAPI_NO_LOCAL', '1', // what a site declines a stranger never goes to the uncensored local model
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64', '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
      '--proc', '/proc', '--dev', '/dev', '--size', String(64 * MB), '--tmpfs', '/tmp', '--dir', '/tmp/home', ...(argv[0].startsWith('/usr/') ? [] : ro(fs.realpathSync(argv[0]))), ...code,
      this.meta(id).profile.write ? '--bind' : '--ro-bind', this.work(id), this.work(id), ...ro(this.inbox(id)), '--bind', this._execDir(id), this._execDir(id), '--chdir', '/tmp', '--',
      argv[0].startsWith('/usr/') ? argv[0] : fs.realpathSync(argv[0]), ...argv.slice(1)];
  }

  _execDir(id) { return path.join(this.runDir(id), 'exec'); }

  // Socket for bin/guest-exec: this box and nothing else, only while a program of ours works on it.
  _serve(id) {
    return ipc.createServer(path.join(this._execDir(id), 'sock'), (op, args, { signal }) => {
      if (op !== 'guest-exec' || args.id !== id) throw new Error('not here');
      return this.execRequest(args, { signal, spool: path.join(this._execDir(id), 'stdin') });
    });
  }

  // Server side of bin/guest-exec. args.stdin: name of a file in the spool.
  async execRequest({ id, argv, stdin }, { signal, spool } = {}) {
    if (!Array.isArray(argv) || !argv.length || !argv.every(a => typeof a === 'string')) throw new Error('argv: a list of strings');
    let stdinFd;
    if (stdin) {
      if (!/^[0-9a-f]{32}$/.test(stdin)) throw new Error('bad stdin file');
      const file = path.join(spool, stdin);
      stdinFd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      fs.unlinkSync(file);
    }
    try {
      if (stdinFd !== undefined) { const st = fs.fstatSync(stdinFd); if (!st.isFile() || st.size > MAX_STDIN) throw new Error('bad stdin file'); }
      const r = await this.exec(id, { argv, stdinFd, signal, raw: true, maxOutput: MAX_RAW });
      return { ...r, output: r.output.toString('base64') };
    } finally { if (stdinFd !== undefined) fs.closeSync(stdinFd); }
  }

  async _host(id, l, argv, { stdin, onLine, signal }) {
    if (!l.server) l.server = this._serve(id);
    l.served = (l.served || 0) + 1;
    try { await l.server; return await this._hostRun(id, l, argv, { stdin, onLine, signal }); }
    finally { if (--l.served === 0) { const s = l.server; l.server = null; await s.then(x => x.close(), () => {}); } }
  }

  _hostRun(id, l, argv, { stdin, onLine, signal }) {
    const what = `w${newId('x').slice(1)}`;
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/systemd-run', [...this._unitArgs(id, what, slice(id), '-p', 'NoNewPrivileges=yes', '-p', `RuntimeMaxSec=${HOST_HOURS * 3600}`), '--pipe', '--wait', '--', ...this._hostArgs(id, argv)], { stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      let stderr = '';
      const line = x => { try { onLine?.(x); } catch (e) { this.log(`[guest] ${id}: ${e.message}`); } }; // thrown here it would end the bot
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', d => {
        buf += d;
        for (let nl; (nl = buf.indexOf('\n')) >= 0; buf = buf.slice(nl + 1)) line(buf.slice(0, nl));
        if (buf.length > MAX_RAW * 2) { buf = ''; stop('line'); } // one line without an end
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
      child.once('close', code => { done(); if (buf.trim()) line(buf); resolve({ code, stderr }); });
    });
  }

  // argv prefix: `<runner> -- argv...` runs argv in the box, see bin/guest-exec.
  runner(id) {
    this.meta(id);
    return [process.execPath, path.join(paths.ROOT, 'bin', 'guest-exec'), '--socket', path.join(this._execDir(id), 'sock'), id];
  }

  // ---- background jobs ---------------------------------------------------------

  // Starts the container that stays while jobs run.
  _keeper(id, p, l) {
    return (l.keeping ||= (async () => {
      if (l.keep) return;
      const r = await run('/usr/bin/systemd-run', [...this._unitArgs(id, 'keep', inner(id), '-p', `RuntimeMaxSec=${JOB_HOURS * 3600}`), '--', ...this._runArgs(id, p), 'sleep', 'infinity']);
      if (r.code !== 0) throw new Error('the sandbox did not start');
      for (let i = 0; i < 60; i++) {
        l.jail = await this._jailPid(id);
        if (l.jail) {
          // guest-entry starts the command last, so with network the bridge is up by then.
          const [file, ...args] = this._inJail(l, ['/usr/bin/podman', 'exec', 'box', '/usr/bin/pgrep', '-x', 'sleep']);
          if ((await run(file, args)).code === 0) { l.keep = true; return; }
        }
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
        ...this._execArgs(l, what, ['/bin/bash', '-c', command], false)]);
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
    return r.stdout.trimEnd();
  }

  async stopJob(id, name) {
    if (!JOB_RE.test(String(name))) throw new Error('bad job name');
    this.meta(id);
    const l = this._state(id);
    if (l.keep) await this._killInside(l, `j${name}`);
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
    const n = l.net ||= { since: Date.now(), done: 0, open: new Set() };
    server.on('connection', c => { n.open.add(c); c.once('close', () => { n.open.delete(c); n.done += c.bytesRead + c.bytesWritten; }); });
    const meter = setInterval(() => { if (this._spent(l)) for (const c of n.open) c.destroy(); }, 1000);
    meter.unref();
    server.once('close', () => clearInterval(meter));
    try { await egress.listen(server, path.join(this.runDir(id), 'net', 'proxy.sock')); }
    catch (e) { l.proxy = null; throw e; }
  }

  // Has the box used up its traffic of this hour? Nobody should fill our line.
  _spent(l, now = Date.now()) {
    const n = l.net;
    if (!n) return false;
    if (now - n.since > 3600e3) { n.since = now; n.done = -[...n.open].reduce((s, c) => s + c.bytesRead + c.bytesWritten, 0); }
    return n.done + [...n.open].reduce((s, c) => s + c.bytesRead + c.bytesWritten, 0) > NET_BYTES;
  }

  netMode(id) { return this.meta(id).profile.net ? 'allowlist' : 'off'; }

  // The list or nothing. Nobody is asked.
  async decide(id, host) {
    const m = this.meta(id);
    return m.profile.net === true && !this._spent(this._state(id)) && egress.matchesDomain(this.settings.get('guestNetAllow', { bot: m.bot }), host);
  }

  // ---- lifecycle -------------------------------------------------------------------

  async stop(id) {
    this.dir(id);
    const l = this._state(id);
    l.keep = false;
    l.jail = null;
    if (this.cgroup) try { fs.writeFileSync(path.join(this._cg(id), 'cgroup.kill'), '1'); } catch { /* nothing runs */ }
    await systemctl('stop', slice(id));
    l.proxy?.close();
    l.proxy?.closeAllConnections();
    l.proxy = null;
    this._idle(l);
  }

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
  // was away nobody watched. Only boxes of ours are touched.
  async recover() {
    const r = await systemctl('list-units', '--plain', '--no-legend', '--full', 'agentbot-guests-*.slice');
    const ids = new Set([...r.stdout.matchAll(/agentbot-guests-(g\w{5})\.slice/g)].map(m => m[1]).filter(id => this.has(id)));
    for (const id of ids) await systemctl('stop', slice(id));
    if (ids.size) this.log(`[guest] stopped ${ids.size} box(es) left from the last run`);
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
