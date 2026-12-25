'use strict';
// One Discord bot: client wiring, the guard at both edges and its own set of
// hot-reloadable modules. The owner is heard as always; everybody else is a
// guest and only gets as far as src/access.js and a module's `access` map say.
// Everything shared between bots (sessions,
// sandboxes, settings, inbox, control socket) belongs to src/app.js.
const fs = require('node:fs');
const path = require('node:path');
const {
  Client, GatewayIntentBits, Partials, Events, REST, Routes, ChannelType, MessageFlags, EmbedBuilder, InteractionContextType,
} = require('discord.js');

const paths = require('./paths');
const { createPolicy, PolicyError, publicMessage } = require('./policy');
const { CAPS, GROUPS } = require('./caps');
const { Limiter } = require('./limiter');
const { Inbox } = require('./inbox');
const { ModuleLoader } = require('./loader');
const { splitText, serializeMessage, sinceToSnowflake, logLine } = require('./discord-util');
const { SNOWFLAKE } = require('./config');
const { lang } = require('./ui');

const MAX_FILE = 10 * 1024 * 1024;
const MINUTE = 60e3;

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
async function login(token, wantContent, log) {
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
  // cfg: one entry of config.bots; shared: { inbox, settings, sessions, sandboxes, harness, app }
  constructor({ config, bot: cfg = config.bots[0], token, shared = {} }) {
    this.config = config;
    this.cfg = cfg;
    this.name = cfg.name;
    this.log = (...a) => console.log(logLine(new Date().toISOString(), `[${cfg.name}]`, ...a));
    const log = this.log;
    this.policy = createPolicy(config);
    this.inbox = shared.inbox || new Inbox(paths.inboxFile(), { backlog: config.inbox.backlog });
    this.startedAt = Date.now();
    this.lastSentId = null;
    this.commandsHash = null;
    this.access = shared.access;
    this.settings = shared.settings;
    this.sessions = shared.sessions;
    this.actors = new WeakMap(); // interaction or message -> actor
    // Guests only. What is above these is dropped without a word.
    this.limiters = {
      input: new Limiter(20, MINUTE), typing: new Limiter(60, MINUTE), // per person
      refusal: new Limiter(3, MINUTE), refusals: new Limiter(20, MINUTE), // per person, all together
    };
    // Non-enumerable so it can never end up in JSON.stringify / util.inspect dumps.
    Object.defineProperty(this, '_token', { value: token, enumerable: false });
    const self = this;
    this.loader = new ModuleLoader({
      dir: paths.MODULES_DIR,
      disabled: [...config.modules.disabled, ...cfg.modules.disabled],
      log,
      makeCtx: name => ({
        name,
        bot: this.name,
        core: this.api(),
        ...shared,
        get L() { return lang(shared.settings?.get('locale', { bot: self.name })); },
        config: this.config,
        policy: this.policy,
        inbox: this.inbox,
        log: (...a) => log(`[${name}]`, ...a),
        actor: x => this.actor(x),
        needs: command => this.loader.commandNeeds(command),
        surface: (channelId, actor) => this.surface(channelId, actor),
        refuse: (x, text) => this.refuse(x, text),
        dataDir: path.join(paths.stateDir(), 'modules', name),
        get client() { return self.client; },
      }),
    });
  }

  // ---- startup / shutdown -------------------------------------------------

  async start() {
    const { log } = this;
    const { client, messageContent } = await login(this._token, this.config.intents.messageContent, this.log);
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
  }

  async shutdown() {
    for (const name of [...this.loader.modules.keys()]) await this.loader.unload(name).catch(() => {});
    try { await this.client?.destroy(); } catch {}
  }

  // ---- inbound ------------------------------------------------------------

  wire() {
    const { log } = this;
    const c = this.client;
    c.on(Events.MessageCreate, m => this.onMessage(m).catch(e => log(`[bot] message error: ${e.message}`)));
    c.on(Events.MessageReactionAdd, async (reaction, user) => {
      if (user.id === c.user.id) return;
      const msg = reaction.message;
      if (!this.policy.acceptMessage({ authorId: user.id, authorBot: user.bot, guildId: msg.guildId })) return;
      this.inbox.append({
        id: msg.id, bot: this.name, kind: 'reaction', guildId: msg.guildId ?? null, channelId: msg.channelId,
        author: { id: user.id, name: user.username, bot: !!user.bot },
        content: reaction.emoji.toString(), replyTo: msg.id,
      });
      await this.loader.dispatch('messageReactionAdd', reaction, user);
    });
    c.on(Events.InteractionCreate, i => this.onInteraction(i).catch(e => log(`[bot] interaction error: ${e.message}`)));
    c.on(Events.Error, e => log(`[bot] client error: ${e.message}`));
    c.on(Events.Warn, w => log(`[bot] warn: ${w}`));
  }

  async onMessage(m) {
    const me = this.client.user.id;
    if (!m.author || m.author.id === me || m.author.bot || !this.policy.acceptPlace(m.guildId)) return;
    if (!this.policy.isOwner(m.author.id)) return this.onGuestMessage(m);
    const entry = serializeMessage(m, me);
    if (!entry.mentionsBot && entry.replyTo && this.lastSentIds?.has(entry.replyTo)) entry.mentionsBot = true;
    this.inbox.append({ ...entry, bot: this.name });
    if (this.inbox.lastTaken === entry.id) { await m.react('📨').catch(() => {}); return; }
    if (this.aside(m)) return;
    await this.loader.dispatch('messageCreate', m);
  }

  // Guests are heard only when they talk to us: in a DM, by mention, or by
  // replying to a message of a session. Never in the inbox: agents on the host
  // take that for the owner's words.
  async onGuestMessage(m) {
    if (!this.access || m.system || m.webhookId) return;
    const ref = m.reference?.type === 1 ? null : m.reference?.messageId;
    const session = ref && this.sessions?.byMessage(ref)?.session;
    if (m.guildId && !m.mentions?.users?.has(this.client.user.id) && session?.bot !== this.name) return;
    if (this.aside(m)) return;
    if (!this.limiters.input.allow(m.author.id) || !await this.located(m)) return;
    const actor = this.actor(m);
    if (!actor.can('chat')) return;
    this.noteInput(actor, m.content);
    await this.loader.dispatchGuest('messageCreate', m);
  }

  // A reply to another person, without mentioning us: they talk to each other,
  // even when that person's message had started a session.
  aside(m) {
    const to = m.mentions?.repliedUser?.id;
    return !!m.guildId && !!to && to !== m.author.id && to !== this.client.user.id && !m.mentions.users.has(this.client.user.id);
  }

  noteInput({ id, name, group, bot, via, place }, text) {
    this.access.note({ what: 'input', user: id, name, group, bot, via, guildId: place.guildId, channelId: place.channelId, text: String(text ?? '').slice(0, 1000) });
  }

  // Rules name channels, and a thread falls under its parent's. Without the
  // channel we cannot tell, so a guest there is not served.
  async located(x) {
    if (!x.guildId || x.channel) return true;
    return !!await this.client.channels.fetch(x.channelId).catch(() => null) && !!x.channel;
  }

  // Who is behind a message or an interaction (ACCESS.md, section 2).
  actor(x) {
    let a = this.actors.get(x);
    if (a) return a;
    if (!this.access) throw new Error('access control is not available');
    const user = x.user || x.author;
    const isMessage = !x.user;
    const via = isMessage ? (x.reference?.messageId && x.reference.type !== 1 ? 'reply' : x.mentions?.users?.has(this.client.user.id) ? 'mention' : 'message')
      : x.isContextMenuCommand?.() ? 'menu' : x.isModalSubmit?.() ? 'form' : x.isMessageComponent?.() ? 'button' : 'command';
    a = this.access.actor({
      userId: user.id, name: user.username, display: x.member?.displayName || user.globalName || user.username, bot: this.name, via,
      guildId: x.guildId ?? null, guildName: x.guild?.name, channelId: x.channelId, channelName: x.channel?.name, parentId: x.channel?.isThread?.() ? x.channel.parentId : null,
    });
    this.actors.set(x, a);
    return a;
  }

  async onInteraction(i) {
    if (!this.policy.acceptPlace(i.guildId)) return; // ignore everything else
    const owner = this.policy.isOwner(i.user.id);
    if (!owner && (!this.access || !this.limiters[i.isAutocomplete() ? 'typing' : 'input'].allow(i.user.id) || !await this.located(i))) return;
    if (i.isAutocomplete()) {
      const found = this.loader.findCommand(i.commandName);
      if (!found?.mod.autocomplete) return;
      if (!owner && !this.may(i, this.loader.commandNeeds(i.commandName))) return;
      await found.mod.autocomplete(i, found.ctx);
      return;
    }
    if (i.isChatInputCommand() || i.isContextMenuCommand?.()) {
      const found = this.loader.findCommand(i.commandName);
      const content = `/${i.commandName} ${formatOptions(i.options.data)}`.trim();
      if (!owner) {
        if (!await this.admit(i, found && this.loader.commandNeeds(i.commandName), content)) return;
      } else if (!found) {
        return i.reply({ content: 'Unknown command (module not loaded).', flags: MessageFlags.Ephemeral });
      } else {
        this.inbox.append({
          id: i.id, bot: this.name, kind: 'command', guildId: i.guildId ?? null, channelId: i.channelId,
          author: { id: i.user.id, name: i.user.username, bot: false }, content,
        });
      }
      return this.guarded(i, `/${i.commandName}`, () => found.mod.execute(i, found.ctx));
    }
    if ((i.isMessageComponent?.() || i.isModalSubmit?.()) && i.customId) {
      // customId convention: "<module>:<action>[:payload]"
      const [module, action] = i.customId.split(':');
      const entry = this.loader.get(module);
      if (!entry?.mod.components) return;
      if (!owner && !await this.admit(i, this.loader.needs(module, 'components', action), [i.customId, ...[...(i.fields?.fields?.values?.() ?? [])].map(f => f.value)].join(' '))) return;
      await this.guarded(i, i.customId, () => entry.mod.components(i, entry.ctx));
    }
  }

  may(x, cap) { const a = this.actor(x); return a.owner || (!!cap && a.can('chat') && a.can(cap)); }

  // The door for guests' commands and clicks: silence for people who cannot use
  // this bot at all, one short line for those who only miss something.
  async admit(i, cap, what) {
    const actor = this.actor(i);
    if (!actor.can('chat')) return false;
    this.noteInput(actor, what);
    const L = this.L();
    // Menus and buttons work in read-only channels too, but our answer would be public there.
    if (i.guildId && i.memberPermissions?.has(i.channel?.isThread?.() ? 'SendMessagesInThreads' : 'SendMessages') === false) {
      await this.refuse(i, L('You cannot write in this channel, so I do not answer you here.', 'Nie możesz pisać na tym kanale, więc nie odpowiadam Ci tutaj.'));
      return false;
    }
    if (this.may(i, cap)) return true;
    await this.refuse(i, cap ? `${L('You cannot do this here. Missing', 'Nie możesz tego tu zrobić. Brakuje')}: ${L(CAPS[cap].en, CAPS[cap].pl)}` : L('Only the owner can do this.', 'To może tylko właściciel.'));
    return false;
  }

  L() { return lang(this.settings?.get('locale', { bot: this.name }) || 'en'); }

  // Tells a guest no: ephemeral, or as a reply to their message. Rate limited,
  // so nobody can make us talk without end.
  async refuse(x, text) {
    const actor = this.actor(x);
    if (!actor.owner && !(this.limiters.refusal.allow(actor.id) && this.limiters.refusals.allow())) return;
    const content = String(text).slice(0, 1900);
    if (x.author) await (await this.surface(x.channelId, actor)).post({ content }, { replyTo: x.id });
    else if (x.deferred || x.replied) await x.followUp({ content, flags: MessageFlags.Ephemeral });
    else await x.reply({ content, flags: MessageFlags.Ephemeral });
  }

  // Runs a handler; a failure becomes an ephemeral message instead of
  // Discord's silent "interaction failed".
  async guarded(i, what, fn) {
    try { await fn(); }
    catch (e) {
      this.log(`[bot] ${what} failed: ${e.message}`);
      if (!this.policy.isOwner(i.user.id)) return this.refuse(i, publicMessage(e, null, this.L())).catch(() => {});
      const msg = { content: `Error: ${e.message}`.slice(0, 1900), flags: MessageFlags.Ephemeral };
      if (i.deferred || i.replied) await i.followUp(msg).catch(() => {});
      else await i.reply(msg).catch(() => {});
    }
  }

  // Guild-scoped bulk overwrite on allowlisted guilds, plus the same set for
  // DMs. DM commands have to be global, so they are pinned to the bot-DM
  // context: they never show up on any server the app is in.
  async syncCommands(force = false) {
    const body = this.loader.commandsJSON().map(c => (this.guestCommand(c.name) ? c : { ...c, default_member_permissions: '0' }));
    const hash = JSON.stringify(body);
    if (!force && hash === this.commandsHash) return { changed: false, count: body.length };
    const rest = new REST({ version: '10' }).setToken(this._token);
    const appId = this.client.application?.id || this.client.user.id;
    const synced = [];
    for (const gid of this.policy.allowedGuilds) {
      if (!this.client.guilds.cache.has(gid)) continue;
      await rest.put(Routes.applicationGuildCommands(appId, gid), { body: body.map(c => ({ ...c, contexts: undefined })) });
      synced.push(gid);
    }
    await rest.put(Routes.applicationCommands(appId), { body: body.map(c => ({ ...c, contexts: [InteractionContextType.BotDM], integration_types: [0] })) });
    this.commandsHash = hash;
    this.log(`[bot] synced ${body.length} slash commands to ${synced.length} guild(s) and DMs`);
    return { changed: true, count: body.length, guilds: synced };
  }

  // Could anybody but the owner use it, by default or by a rule? If not, members do not see it.
  guestCommand(name) {
    const need = this.loader.commandNeeds(name);
    if (!need || CAPS[need].locked) return false;
    const rules = this.access?.snapshot().rules.filter(r => r.effect === 'allow' && (r.bot === '*' || r.bot === this.name)) || [];
    return ['chat', need].every(cap => Object.values(GROUPS).some(g => g.caps[this.name]?.includes(cap)) || rules.some(r => r.cap === cap || (r.cap === '*' && !CAPS[cap].sensitive)));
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

  // Output side of the harness: one channel, checked against the policy once.
  // actor: the guest who is being answered; only this opens their own DM.
  async surface(channelId, actor = null) {
    const channel = actor && !actor.owner ? await this.guestChannel(channelId, actor) : await this.resolveTarget(channelId || 'dm');
    return {
      bot: this.name,
      channelId: channel.id,
      // mention: the one user whose <@id> in the payload may ping
      post: async (payload, { replyTo, ping = false, mention } = {}) => {
        const msg = await channel.send({
          ...payload,
          allowedMentions: { parse: [], repliedUser: ping, ...(mention && { users: [mention] }) },
          ...(replyTo && { reply: { messageReference: replyTo, failIfNotExists: false } }),
        });
        return msg.id;
      },
      edit: (id, payload) => channel.messages.edit(id, payload),
    };
  }

  async guestChannel(channelId, { id, place }) {
    if (!channelId || channelId !== place.channelId) throw new PolicyError('guests are answered where they wrote');
    if (!place.dm) return this.resolveTarget(channelId);
    const channel = await (await this.client.users.fetch(id)).createDM();
    if (channel.id !== channelId) throw new PolicyError('not the direct messages of this guest');
    return channel;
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
      bot: this.name,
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
      name: this.name,
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      wsPingMs: c.ws.ping,
      messageContentIntent: this.messageContent,
      guilds: [...c.guilds.cache.values()].map(g => ({ id: g.id, name: g.name, allowed: this.policy.isAllowedGuild(g.id) })),
      owner: this.policy.ownerId,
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
      commands: () => this.loader.commandsJSON(),
      modules: () => this.loader.describe(),
      status: () => this.status(),
    };
  }

  // ---- local control ops (called by src/app.js) --------------------------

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

module.exports = { Bot, PolicyError };
