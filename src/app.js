'use strict';
// The process: every configured bot, the services they share (inbox, settings,
// sessions, sandboxes, harness) and the local control socket.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const paths = require('./paths');
const ipc = require('./ipc');
const { Bot } = require('./bot');
const { Inbox } = require('./inbox');
const { Settings, SCHEMA } = require('./settings');
const { SessionStore } = require('./store');
const { Harness } = require('./harness');
const { runAgent } = require('./agent');
const { runWrapi } = require('./wrapi');
const { createBudget } = require('./budget');
const { Models, claudeModels, wrapiSites } = require('./models');
const { createHostPaths } = require('./hostpath');
const { childEnv } = require('./agent');
const { Access } = require('./access');
const { accessOps } = require('./access-ops');
const { logLine } = require('./discord-util');

const EXIT_RESTART = 75; // systemd unit: RestartForceExitStatus=75
const UNDER_SYSTEMD = () => process.env.AGENTBOT_SYSTEMD === '1'; // set by systemd/agentbot.service
const log = (...a) => console.log(logLine(new Date().toISOString(), ...a));

class App {
  // tokens: bot name -> token. agent, access, sandboxes: replace the real ones in tests.
  constructor({ config, tokens, socketPath = paths.socketPath(), agent, access, sandboxes }) {
    this.config = config;
    this.socketPath = socketPath;
    this.startedAt = Date.now();
    this.inbox = new Inbox(paths.inboxFile(), { backlog: config.inbox.backlog });
    this.hostPaths = createHostPaths({ roots: config.sandbox.hostRoots, blocked: [paths.ROOT, paths.stateDir(), path.dirname(socketPath), ...(config.sandbox.root ? [config.sandbox.root] : [])] });
    this.settings = new Settings({ file: paths.settingsFile(), config, validators: {
      hostPath: p => this.hostPaths.resolve(p),
      guestModel: id => { if (!this.models.forGuests(id)) throw new Error(`guestModel: guests may not use ${id}. Allowed: wrapi:auto (with a tag), question-and-answer crews, sites without a login`); },
    } });
    this.models = new Models({
      file: path.join(paths.stateDir(), 'models.json'), log,
      claude: () => (agent ? Promise.resolve([]) : claudeModels(config.claude.bin, childEnv())), wrapi: () => (agent ? Promise.resolve([]) : wrapiSites(config.wrapi.url)),
    });
    this.sessions = new SessionStore(paths.sessionsDir());
    this.access = access || new Access({ file: path.join(paths.stateDir(), 'access.json'), auditFile: path.join(paths.stateDir(), 'audit.jsonl'), config });
    this.sandboxes = this.boxes = sandboxes?.(this) || this._boxes();
    this.budget = createBudget(config.budget.bin);
    this.harness = new Harness({
      settings: this.settings, sessions: this.sessions, sandboxes: this.sandboxes, access: this.access, ownerId: config.ownerId, homeGuild: config.allowedGuilds[0], budget: this.budget, log,
      models: this.models, hostPaths: this.hostPaths,
      engines: agent ? { claude: agent, wrapi: agent } : { claude: run => runAgent(run, { claudeBin: config.claude.bin, log }), wrapi: run => runWrapi(run, { bin: config.wrapi.bin, log }) },
    });
    // Panic, bans and withdrawn rights take effect at once, whoever changed them:
    // the /access panel, the control socket or (within a minute) the file itself.
    this.enforce = () => this.harness.enforce().catch(e => log(`[harness] enforce: ${e.message}`));
    this.access.onChange = () => {
      // Who was given something by a rule should also see the commands for it.
      for (const b of this.bots?.values() || []) if (b.client?.isReady?.()) b.syncCommands().catch(e => log(`[app] command sync: ${e.message}`));
      return this.enforce();
    };
    this.harness.label = name => config.bots.find(b => b.name === name)?.label;
    this.harness.surfaceFor = (name, channelId) => this.bot(this.bots.has(name) ? name : undefined).surface(channelId);
    this.bots = new Map();
    const shared = { inbox: this.inbox, settings: this.settings, sessions: this.sessions, sandboxes: this.sandboxes, boxes: this.boxes, access: this.access, harness: this.harness, models: this.models, hostPaths: this.hostPaths, app: this };
    for (const cfg of config.bots.filter(b => b.enabled && tokens[b.name])) {
      this.bots.set(cfg.name, new Bot({ config, bot: cfg, token: tokens[cfg.name], shared }));
    }
    if (!this.bots.size) throw new Error('no bot has a token');
  }

  // Loaded here, not at the top, so that tests can bring their own.
  _boxes() {
    const { Boxes } = require('./boxes');
    return new Boxes({
      root: this.config.sandbox.root || paths.sandboxesDir(), runRoot: path.join(path.dirname(this.socketPath), 'sbx'),
      settings: this.settings, mounts: this.config.sandbox.mounts, socketPath: this.socketPath, log,
    });
  }

  // The control socket is 0600: whoever talks to it is the owner.
  cli(bot) { return this.access.actor({ userId: this.config.ownerId, name: 'owner', bot, guildId: null, via: 'cli' }); }

  // Server and parent of a channel somebody asks about: rules reach threads through them.
  _channel(where) {
    const id = /^channel:(\d+)$/.exec(where || '')?.[1];
    const c = id && [...this.bots.values()].map(b => b.client?.channels?.cache?.get(id)).find(Boolean);
    return c ? { guild: c.guildId, ...(c.isThread?.() && { parent: c.parentId }) } : {};
  }

  bot(name) {
    if (!name) return this.bots.values().next().value;
    const b = this.bots.get(name);
    if (!b) throw new Error(`no running bot "${name}" (have: ${[...this.bots.keys()].join(', ')})`);
    return b;
  }

  async start() {
    for (const [name, bot] of [...this.bots]) {
      try { await bot.start(); }
      catch (e) { log(`[app] bot ${name} failed to start: ${e.message}`); await bot.shutdown(); this.bots.delete(name); }
    }
    if (!this.bots.size) throw new Error('no bot could log in');
    this.ipc = await ipc.createServer(this.socketPath, (op, args, meta) => this.handle(op, args, meta), { log });
    fs.writeFileSync(paths.pidFile(), String(process.pid));
    this.models.refresh(true).catch(e => log(`[models] ${e.message}`));
    await this.sandboxes.recover();
    let n = 0;
    this.sweeper = setInterval(() => {
      this.sandboxes.sweep().catch(e => log(`[sandbox] sweep: ${e.message}`));
      this.enforce();
      if (n++ % 10 === 0) this.harness.sweepGuests().catch(e => log(`[harness] sweep: ${e.message}`));
    }, 60e3);
    log(`[app] ${this.bots.size} bot(s) up, control socket ${this.socketPath}`);
  }

  async shutdown(code = 0) {
    if (this._stopping) return code;
    this._stopping = true;
    log(`[app] shutting down (code ${code})`);
    clearInterval(this.sweeper);
    await this.harness.close();
    try { await this.ipc?.close(); } catch {}
    for (const b of this.bots.values()) await b.shutdown();
    this.sandboxes.close();
    try { if (fs.readFileSync(paths.pidFile(), 'utf8').trim() === String(process.pid)) fs.unlinkSync(paths.pidFile()); } catch {}
    return code;
  }

  // Full restart. Under systemd we exit with EXIT_RESTART and the unit brings
  // us back; otherwise we re-spawn ourselves detached with the same argv.
  restart() {
    setTimeout(async () => {
      const code = await this.shutdown(EXIT_RESTART);
      if (!UNDER_SYSTEMD()) {
        const out = fs.openSync(paths.logFile(), 'a');
        spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: ['ignore', out, out], env: process.env }).unref();
        process.exit(0);
      }
      process.exit(code);
    }, 200);
    return { restarting: true, mode: UNDER_SYSTEMD() ? 'systemd' : 'respawn' };
  }

  stop() {
    setTimeout(async () => { await this.shutdown(0); process.exit(0); }, 200);
    return { stopping: true, pid: process.pid };
  }

  async status() {
    const boxes = this.sandboxes.list();
    return {
      ...this.bot().status(), pid: process.pid, systemd: UNDER_SYSTEMD(), socket: this.socketPath,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      bots: [...this.bots.values()].map(b => { const s = b.status(); return { name: b.name, tag: s.bot.tag, id: s.bot.id, wsPingMs: s.wsPingMs, messageContentIntent: s.messageContentIntent, model: this.settings.get('model', { bot: b.name }) }; }),
      harness: { running: [...this.harness.running.keys()], queued: this.harness.queue.length, sessions: this.sessions.items.size },
      sandboxes: { total: boxes.length, running: boxes.filter(b => b.running).length, root: this.sandboxes.root },
      budget: await this.budget(),
    };
  }

  // Ops of the control socket. The socket is 0600, so callers are the owner's
  // own processes. Anything not listed here goes to one bot (args.bot).
  async handle(op, args, meta) {
    const { sessions, sandboxes, settings, harness } = this;
    const session = id => sessions.get(id) || (() => { throw new Error(`no session ${id}`); })();
    switch (op) {
      case 'ping': return { pong: true, pid: process.pid };
      case 'status': return this.status();
      case 'restart': return this.restart();
      case 'stop': return this.stop();
      case 'reload': {
        const out = [];
        for (const b of args.bot ? [this.bot(args.bot)] : this.bots.values()) out.push({ bot: b.name, ...(await b.reload(args)) });
        return { results: out.flatMap(o => o.results.map(r => ({ ...r, bot: o.bot }))), commands: out.at(-1).commands };
      }
      case 'ask': {
        const s = args.session ? session(args.session) : null;
        const surface = await this.bot(args.bot || s?.bot).surface(args.target || s?.channelId || 'dm');
        const run = await harness.submit({
          actor: this.cli(surface.bot), surface, prompt: args.prompt, sessionId: args.session, sandboxId: args.sandbox, overrides: overridesFrom(args.set), hostPath: args.path, hostAccess: args.ro ? 'read-only' : undefined,
          files: (args.files || []).map(f => ({ name: path.basename(f), data: fs.readFileSync(f) })),
        });
        if (!args.wait) return { session: run.s.id, sandbox: run.s.sandboxId };
        const turn = await run.done;
        return { session: run.s.id, sandbox: run.s.sandboxId, status: turn.status, answer: turn.answer, error: turn.error, ms: turn.ms, usage: turn.usage, cost: turn.cost, mode: turn.mode };
      }
      case 'sessions': return sessions.list({ bot: args.bot, limit: args.limit || 25 }).map(s => ({ id: s.id, bot: s.bot, status: s.status, sandbox: s.sandboxId, turns: s.turns.length, title: s.title, updatedAt: s.updatedAt }));
      case 'session': return args.markdown ? harness.transcript(session(args.id)) : session(args.id);
      case 'session-stop': return { stopped: harness.stop(this.cli(), args.id) };
      case 'session-rm': await harness.remove(this.cli(), args.id, { sandbox: !!args.sandbox }); return { removed: args.id };
      case 'models': await this.models.refresh(!!args.refresh); return this.models.list(args.engine);
      case 'settings': return settings.all(args.bot || this.bot().name).map(x => ({ ...x, help: SCHEMA[x.key].en }));
      case 'settings-set': return { key: args.key, value: settings.set(args.key, args.value, args.bot || 'global') };
      case 'settings-reset': settings.reset(args.key, args.bot || 'global'); return { key: args.key, value: settings.get(args.key, { bot: args.bot }) };
      case 'access': return accessOps(this.access, { ...this._channel(args.where), ...args }, 'cli');
      case 'sbx-ls': return Promise.all(sandboxes.list().map(async b => ({ ...b, netMode: sandboxes.netMode(b.id), size: await sandboxes.size(b.id), path: sandboxes.work(b.id), jobs: await sandboxes.jobs(b.id) })));
      case 'sbx-new': return sandboxes.create({ name: args.name || '', host: args.path ? { path: this.hostPaths.resolve(args.path), ro: !!args.ro } : null });
      case 'sbx-exec': return sandboxes.exec(args.id, { command: args.command, timeoutSec: args.timeout, signal: meta.signal });
      case 'sbx-shell': return { argv: await sandboxes.shellArgv(args.id) };
      case 'sbx-logs': return { log: await sandboxes.jobLogs(args.id, args.name, args.lines) };
      case 'sbx-net': if (args.mode && !SCHEMA.netMode.choices.includes(args.mode)) throw new Error('mode: off, ask or open'); return sandboxes.patch(args.id, { netMode: args.mode || null });
      case 'sbx-stop': await sandboxes.stop(args.id); return { stopped: args.id };
      case 'sbx-rm': await sandboxes.remove(args.id); return { removed: args.id };
      case 'guest-exec': return sandboxes.guestExec(args, { signal: meta.signal });
      case 'guest-status': return sandboxes.guestStatus();
      default: return this.bot(args.bot).handle(op, args, meta);
    }
  }
}

const SESSION_KEYS = ['model', 'effort', 'continueMode', 'maxTurns', 'runTimeoutMin'];
function overridesFrom(set = {}) {
  const { coerce } = require('./settings');
  return Object.fromEntries(Object.entries(set || {}).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => {
    if (!SESSION_KEYS.includes(k)) throw new Error(`${k} cannot be set per session`);
    return [k, coerce(k, v)];
  }));
}

module.exports = { App, EXIT_RESTART, overridesFrom, SESSION_KEYS };
