'use strict';
// Bot core: Discord client wiring, the allowlist guard at both edges, the
// inbox, hot-reloadable modules and the local control socket.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  Client, GatewayIntentBits, Partials, Events, REST, Routes, ChannelType, MessageFlags, EmbedBuilder,
} = require('discord.js');

const paths = require('./paths');
const { createPolicy, PolicyError } = require('./policy');
const { Inbox } = require('./inbox');
const { ModuleLoader } = require('./loader');
const ipc = require('./ipc');
const { splitText, serializeMessage, sinceToSnowflake } = require('./discord-util');
const { SNOWFLAKE } = require('./config');

const MAX_FILE = 10 * 1024 * 1024;
const EXIT_RESTART = 75; // systemd unit: RestartForceExitStatus=75
const UNDER_SYSTEMD = () => process.env.AGENTBOT_SYSTEMD === '1'; // set by systemd/agentbot.service

function log(...a) { console.log(new Date().toISOString(), ...a); }

function makeClient(messageContent) {
  const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.DirectMessageReactions,
  ];
  if (messageContent) intents.push(GatewayIntentBits.MessageContent);
  return new Client({
    intents,
    // Channel partial is required for DMs to arrive at all in discord.js v14.
    partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
    // Never ping anyone unless an op explicitly asks for it.
    allowedMentions: { parse: [], repliedUser: false },
  });
}

// Log in; if the privileged MessageContent intent is not enabled for the app
// (close code 4014), fall back to a client without it and report that.
async function login(token, wantContent) {
  const attempt = messageContent => new Promise((resolve, reject) => {
    const client = makeClient(messageContent);
    const timer = setTimeout(() => { client.destroy(); reject(new Error('login timed out')); }, 60000);
    client.once(Events.ClientReady, () => { clearTimeout(timer); resolve(client); });
    client.on(Events.ShardDisconnect, ev => {
      if (ev?.code === 4014) { clearTimeout(timer); client.destroy(); reject(Object.assign(new Error('disallowed intents'), { code: 4014 })); }
    });
    client.login(token).catch(e => { clearTimeout(timer); client.destroy(); reject(new Error(`login failed: ${e.code || e.message}`)); });
  });
  try {
    return { client: await attempt(wantContent), messageContent: wantContent };
  } catch (e) {
    if (e.code !== 4014 || !wantContent) throw e;
    log('[bot] WARNING: MessageContent intent is not enabled for this app; continuing without it (only DMs and mentions carry content).');
    return { client: await attempt(false), messageContent: false };
  }
}

class Bot {
  constructor({ config, token, socketPath = paths.socketPath() }) {
    this.config = config;
    this.policy = createPolicy(config);
    this.inbox = new Inbox(paths.inboxFile(), { backlog: config.inbox.backlog });
    this.socketPath = socketPath;
    this.startedAt = Date.now();
    this.lastSentId = null;
    this.commandsHash = null;
    // Non-enumerable so it can never end up in JSON.stringify / util.inspect dumps.
    Object.defineProperty(this, '_token', { value: token, enumerable: false });
    const self = this;
    this.loader = new ModuleLoader({
      dir: paths.MODULES_DIR,
      disabled: config.modules.disabled,
      log,
      makeCtx: name => ({
        name,
        core: this.api(),
        config: this.config,
        policy: this.policy,
        inbox: this.inbox,
        log: (...a) => log(`[${name}]`, ...a),
        dataDir: path.join(paths.stateDir(), 'modules', name),
        get client() { return self.client; },
      }),
    });
  }

  // ---- startup / shutdown -------------------------------------------------

  async start() {
    const { client, messageContent } = await login(this._token, this.config.intents.messageContent);
    this.client = client;
    this.messageContent = messageContent;
    log(`[bot] logged in as ${client.user.tag} (${client.user.id})`);
    for (const g of client.guilds.cache.values()) {
      log(`[bot] guild ${g.id} "${g.name}" ${this.policy.isAllowedGuild(g.id) ? 'ALLOWED' : 'ignored'}`);
    }
    this.wire();
    const results = await this.loader.loadAll();
    for (const r of results.filter(r => !r.ok)) log(`[bot] module ${r.name} failed: ${r.error}`);
    await this.syncCommands(true).catch(e => log(`[bot] command sync failed: ${e.message}`));
    await this.loader.dispatch('ready');
    this.ipc = await ipc.createServer(this.socketPath, (op, args, meta) => this.handle(op, args, meta), { log });
    log(`[bot] control socket ${this.socketPath}`);
    fs.mkdirSync(paths.stateDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths.pidFile(), String(process.pid));
  }

  async shutdown(code = 0) {
    if (this._stopping) return;
    this._stopping = true;
    log(`[bot] shutting down (code ${code})`);
    try { await this.ipc?.close(); } catch {}
    for (const name of [...this.loader.modules.keys()]) await this.loader.unload(name).catch(() => {});
    try { await this.client?.destroy(); } catch {}
    try { if (fs.readFileSync(paths.pidFile(), 'utf8').trim() === String(process.pid)) fs.unlinkSync(paths.pidFile()); } catch {}
    return code;
  }

  // ---- inbound ------------------------------------------------------------

  wire() {
    const c = this.client;
    c.on(Events.MessageCreate, async m => {
      if (m.author?.id === c.user.id) return;
      if (!this.policy.acceptMessage({ authorId: m.author?.id, authorBot: m.author?.bot, guildId: m.guildId })) return;
      const entry = serializeMessage(m, c.user.id);
      if (!entry.mentionsBot && entry.replyTo && this.lastSentIds?.has(entry.replyTo)) entry.mentionsBot = true;
      this.inbox.append(entry);
      await this.loader.dispatch('messageCreate', m);
    });
    c.on(Events.MessageReactionAdd, async (reaction, user) => {
      if (user.id === c.user.id) return;
      const msg = reaction.message;
      if (!this.policy.acceptMessage({ authorId: user.id, authorBot: user.bot, guildId: msg.guildId })) return;
      this.inbox.append({
        id: msg.id, kind: 'reaction', guildId: msg.guildId ?? null, channelId: msg.channelId,
        author: { id: user.id, name: user.username, bot: !!user.bot },
        content: reaction.emoji.toString(), replyTo: msg.id,
      });
      await this.loader.dispatch('messageReactionAdd', reaction, user);
    });
    c.on(Events.InteractionCreate, i => this.onInteraction(i).catch(e => log(`[bot] interaction error: ${e.message}`)));
    c.on(Events.Error, e => log(`[bot] client error: ${e.message}`));
    c.on(Events.Warn, w => log(`[bot] warn: ${w}`));
  }

  async onInteraction(i) {
    if (!this.policy.acceptInteraction({ userId: i.user.id, guildId: i.guildId })) return; // ignore everything else
    if (i.isAutocomplete()) {
      const found = this.loader.findCommand(i.commandName);
      if (found?.mod.autocomplete) await found.mod.autocomplete(i, found.ctx);
      return;
    }
    if (i.isChatInputCommand()) {
      const found = this.loader.findCommand(i.commandName);
      if (!found) return i.reply({ content: 'Unknown command (module not loaded).', flags: MessageFlags.Ephemeral });
      this.inbox.append({
        id: i.id, kind: 'command', guildId: i.guildId ?? null, channelId: i.channelId,
        author: { id: i.user.id, name: i.user.username, bot: false },
        content: `/${i.commandName} ${formatOptions(i.options.data)}`.trim(),
      });
      if (found.mod.ownerOnly !== false && !this.policy.isOwner(i.user.id)) {
        return i.reply({ content: 'Owner only.', flags: MessageFlags.Ephemeral });
      }
      try {
        await found.mod.execute(i, found.ctx);
      } catch (e) {
        log(`[bot] /${i.commandName} failed: ${e.message}`);
        const msg = { content: `Error: ${e.message}`.slice(0, 1900), flags: MessageFlags.Ephemeral };
        if (i.deferred || i.replied) await i.followUp(msg).catch(() => {});
        else await i.reply(msg).catch(() => {});
      }
      return;
    }
    if ((i.isMessageComponent?.() || i.isModalSubmit?.()) && i.customId) {
      // customId convention: "<module>:<action>[:payload]"
      const entry = this.loader.get(i.customId.split(':')[0]);
      if (!entry?.mod.components) return;
      if (entry.mod.ownerOnly !== false && !this.policy.isOwner(i.user.id)) return;
      await entry.mod.components(i, entry.ctx);
    }
  }

  // Guild-scoped bulk overwrite on allowlisted guilds only; never global
  // commands (those would show up on every server the app is in).
  async syncCommands(force = false) {
    const body = this.loader.commandsJSON();
    const hash = JSON.stringify(body);
    if (!force && hash === this.commandsHash) return { changed: false, count: body.length };
    const rest = new REST({ version: '10' }).setToken(this._token);
    const appId = this.client.application?.id || this.client.user.id;
    const synced = [];
    for (const gid of this.policy.allowedGuilds) {
      if (!this.client.guilds.cache.has(gid)) continue;
      await rest.put(Routes.applicationGuildCommands(appId, gid), { body });
      synced.push(gid);
    }
    this.commandsHash = hash;
    log(`[bot] synced ${body.length} slash commands to ${synced.length} guild(s)`);
    return { changed: true, count: body.length, guilds: synced };
  }

  // ---- outbound (all paths go through resolveTarget + policy) -------------

  async resolveTarget(spec) {
    if (!spec || typeof spec !== 'string') throw new Error('target required (channel id, #name, guildId/name, dm or dm:<userId>)');
    const c = this.client;
    let channel;
    if (spec === 'dm' || spec.startsWith('dm:')) {
      const uid = spec === 'dm' ? this.policy.ownerId : spec.slice(3);
      this.policy.assertTarget({ dmRecipientId: uid });
      channel = await (await c.users.fetch(uid)).createDM();
    } else if (SNOWFLAKE.test(spec)) {
      channel = await c.channels.fetch(spec).catch(() => null);
      if (!channel) throw new Error(`channel ${spec} not found or not visible`);
    } else {
      let gids = this.policy.allowedGuilds;
      let name = spec;
      const slash = spec.indexOf('/');
      if (slash > 0) { gids = [spec.slice(0, slash)]; name = spec.slice(slash + 1); }
      name = name.replace(/^#/, '');
      for (const gid of gids) {
        if (!this.policy.isAllowedGuild(gid)) continue;
        const g = c.guilds.cache.get(gid);
        channel = g?.channels.cache.find(ch => ch.name === name && ch.isTextBased?.());
        if (channel) break;
      }
      if (!channel) throw new Error(`no text channel named "${name}" in allowlisted guilds`);
    }
    if (channel.isDMBased?.()) this.policy.assertTarget({ dmRecipientId: channel.recipientId });
    else this.policy.assertTarget({ guildId: channel.guildId });
    if (!channel.isTextBased?.()) throw new Error(`channel ${channel.id} is not text-based`);
    return channel;
  }

  async send({ target, text = '', files = [], replyTo, embeds = [], ping = false }) {
    const channel = await this.resolveTarget(target);
    const attachments = (files || []).map(f => {
      const p = path.resolve(String(f));
      const st = fs.statSync(p);
      if (!st.isFile()) throw new Error(`not a file: ${p}`);
      if (st.size > MAX_FILE) throw new Error(`file too large (${st.size} B > ${MAX_FILE} B): ${p}`);
      return { attachment: p, name: path.basename(p) };
    });
    const chunks = text ? splitText(text) : [];
    if (!chunks.length && !attachments.length && !embeds.length) throw new Error('nothing to send (text, --file or embed required)');
    if (!chunks.length) chunks.push('');
    const allowedMentions = ping ? { users: this.config.allowedUsers, repliedUser: true } : { parse: [], repliedUser: false };
    const ids = [];
    for (let n = 0; n < chunks.length; n++) {
      const last = n === chunks.length - 1;
      const payload = { content: chunks[n] || undefined, allowedMentions };
      if (n === 0 && replyTo) payload.reply = { messageReference: replyTo, failIfNotExists: false };
      if (last && attachments.length) payload.files = attachments;
      if (last && embeds.length) payload.embeds = embeds.map(e => (e instanceof EmbedBuilder ? e : new EmbedBuilder(e)));
      const msg = await channel.send(payload);
      ids.push(msg.id);
    }
    this.lastSentId = ids[ids.length - 1];
    this.lastSentChannelId = channel.id;
    (this.lastSentIds ||= new Set()).add(this.lastSentId);
    return { channelId: channel.id, ids, lastId: this.lastSentId };
  }

  async read({ target, since, limit = 20 }) {
    const channel = await this.resolveTarget(target);
    const opts = { limit: Math.min(Math.max(Number(limit) || 20, 1), 100) };
    const after = sinceToSnowflake(since);
    if (after) opts.after = after;
    const coll = await channel.messages.fetch(opts);
    return [...coll.values()]
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      .map(m => serializeMessage(m, this.client.user.id));
  }

  async waitReply({ target, after, timeout = 300, all = false }, signal) {
    let channelId;
    if (target) channelId = (await this.resolveTarget(target)).id;
    const filter = {
      // Default: after our last sent message; if nothing was sent since start,
      // only messages from now on (never an old backlog entry).
      after: sinceToSnowflake(after) || this.lastSentId || sinceToSnowflake(new Date().toISOString()),
      channelId,
      authorIds: all ? this.config.allowedUsers : [this.policy.ownerId],
      kinds: ['dm', 'guild', 'reaction', 'command'],
    };
    const entry = await this.inbox.waitFor(filter, { timeoutMs: Math.max(1, Number(timeout)) * 1000, signal });
    return entry ? { timedOut: false, message: entry } : { timedOut: true, message: null };
  }

  async react({ target, messageId, emoji }) {
    if (!messageId || !emoji) throw new Error('react needs messageId and emoji');
    const channel = await this.resolveTarget(target);
    const msg = await channel.messages.fetch(messageId);
    await msg.react(emoji);
    return { ok: true, messageId };
  }

  async thread({ target, name, messageId, text, autoArchive }) {
    if (!name) throw new Error('thread name required');
    const channel = await this.resolveTarget(target);
    let thread;
    const opts = { name: String(name).slice(0, 100) };
    if (autoArchive) opts.autoArchiveDuration = Number(autoArchive);
    if (messageId) thread = await (await channel.messages.fetch(messageId)).startThread(opts);
    else if (channel.threads?.create) thread = await channel.threads.create({ ...opts, type: ChannelType.PublicThread });
    else throw new Error('this channel does not support threads');
    let sent = null;
    if (text) sent = await this.send({ target: thread.id, text });
    return { threadId: thread.id, name: thread.name, sent };
  }

  status() {
    const c = this.client;
    return {
      bot: { tag: c.user.tag, id: c.user.id },
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      wsPingMs: c.ws.ping,
      messageContentIntent: this.messageContent,
      systemd: !!UNDER_SYSTEMD(),
      guilds: [...c.guilds.cache.values()].map(g => ({ id: g.id, name: g.name, allowed: this.policy.isAllowedGuild(g.id) })),
      owner: this.policy.ownerId,
      socket: this.socketPath,
      inbox: this.inbox.file,
      lastSentId: this.lastSentId,
      modules: this.loader.describe().map(m => `${m.name}${m.loaded ? '' : m.disabled ? ' (disabled)' : ' (NOT LOADED)'}`),
    };
  }

  async reload({ module } = {}) {
    const results = await this.loader.reload(module || undefined);
    let commands;
    try { commands = await this.syncCommands(); } catch (e) { commands = { error: e.message }; }
    return { results, commands };
  }

  // Full restart. Under systemd we exit with EXIT_RESTART and the unit brings
  // us back; otherwise we re-spawn ourselves detached with the same argv.
  async restart() {
    setTimeout(async () => {
      const code = await this.shutdown(EXIT_RESTART);
      if (!UNDER_SYSTEMD()) {
        const out = fs.openSync(paths.logFile(), 'a');
        const child = spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: ['ignore', out, out], env: process.env });
        child.unref();
        process.exit(0);
      }
      process.exit(code);
    }, 200);
    return { restarting: true, mode: UNDER_SYSTEMD() ? 'systemd' : 'respawn' };
  }

  async stop() {
    setTimeout(async () => { await this.shutdown(0); process.exit(0); }, 200);
    return { stopping: true, pid: process.pid };
  }

  // Public API handed to modules as ctx.core.
  api() {
    return {
      resolveTarget: s => this.resolveTarget(s),
      send: a => this.send(a),
      read: a => this.read(a),
      react: a => this.react(a),
      thread: a => this.thread(a),
      syncCommands: () => this.syncCommands(),
      reload: a => this.reload(a),
      modules: () => this.loader.describe(),
      status: () => this.status(),
    };
  }

  // ---- local control socket ---------------------------------------------

  async handle(op, args, { signal }) {
    switch (op) {
      case 'ping': return { pong: true, pid: process.pid };
      case 'status': return this.status();
      case 'send': return this.send(args);
      case 'read': return this.read(args);
      case 'wait-reply': return this.waitReply(args, signal);
      case 'react': return this.react(args);
      case 'thread': return this.thread(args);
      case 'reload': return this.reload(args);
      case 'restart': return this.restart();
      case 'stop': return this.stop();
      case 'modules': return this.loader.describe();
      case 'inbox': return this.inbox.recent({}, Number(args.limit) || 20);
      case 'sync-commands': return this.syncCommands(true);
      case 'call': {
        const [mod, fn] = String(args.target || '').split('.');
        if (!mod || !fn) throw new Error('call target must be <module>.<op>');
        return this.loader.callOp(mod, fn, args.args || {});
      }
      default: throw new Error(`unknown op "${op}"`);
    }
  }
}

function formatOptions(data = []) {
  return data.map(o => (o.options ? `${o.name} ${formatOptions(o.options)}` : `${o.name}:${o.value}`)).join(' ');
}

module.exports = { Bot, PolicyError, EXIT_RESTART };
