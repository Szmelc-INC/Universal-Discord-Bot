'use strict';
// Management basics: inspect guilds/channels/roles/permissions, create
// channels and threads, post embeds. Owner-only; every write is limited to
// allowlisted guilds (resolveGuild / ctx.core.resolveTarget enforce it).
const { SlashCommandBuilder, MessageFlags, ChannelType, PermissionsBitField } = require('discord.js');

const TYPES = {
  text: ChannelType.GuildText,
  voice: ChannelType.GuildVoice,
  category: ChannelType.GuildCategory,
  forum: ChannelType.GuildForum,
  announcement: ChannelType.GuildAnnouncement,
};

function resolveGuild(ctx, gid) {
  const id = gid || ctx.policy.allowedGuilds[0];
  if (!id || !ctx.policy.isAllowedGuild(id)) throw new Error(`guild ${id || '(none)'} is not on the allowlist`);
  const g = ctx.client.guilds.cache.get(id);
  if (!g) throw new Error(`bot is not in guild ${id}`);
  return g;
}

function parseColor(c) {
  if (c === undefined || c === null || c === '') return undefined;
  if (typeof c === 'number') return c;
  const n = parseInt(String(c).replace(/^#/, ''), 16);
  if (!Number.isFinite(n)) throw new Error(`bad color ${c}`);
  return n;
}

const ops = {
  guilds(args, ctx) {
    return [...ctx.client.guilds.cache.values()].map(g => ({ id: g.id, name: g.name, members: g.memberCount, allowed: ctx.policy.isAllowedGuild(g.id) }));
  },

  async channels({ guild } = {}, ctx) {
    const g = resolveGuild(ctx, guild);
    const all = await g.channels.fetch();
    return [...all.values()].filter(Boolean)
      .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
      .map(c => ({ id: c.id, name: c.name, type: ChannelType[c.type], parent: c.parent?.name || null, topic: c.topic || null }));
  },

  async roles({ guild } = {}, ctx) {
    const g = resolveGuild(ctx, guild);
    const roles = await g.roles.fetch();
    return [...roles.values()].sort((a, b) => b.position - a.position)
      .map(r => ({ id: r.id, name: r.name, position: r.position, color: r.hexColor, managed: r.managed, permissions: r.permissions.toArray() }));
  },

  async perms({ channel, user, guild } = {}, ctx) {
    if (channel) {
      const ch = await ctx.core.resolveTarget(channel);
      if (!ch.guild) throw new Error('perms needs a guild channel');
      const member = await ch.guild.members.fetch(user || ctx.client.user.id);
      return { channel: ch.id, user: member.id, permissions: ch.permissionsFor(member).toArray() };
    }
    const g = resolveGuild(ctx, guild);
    const member = await g.members.fetch(user || ctx.client.user.id);
    const p = member.permissions;
    return { guild: g.id, user: member.id, administrator: p.has(PermissionsBitField.Flags.Administrator), permissions: p.toArray() };
  },

  async createChannel({ guild, name, type = 'text', parent, topic } = {}, ctx) {
    if (!name) throw new Error('name required');
    if (!(type in TYPES)) throw new Error(`type must be one of ${Object.keys(TYPES).join(', ')}`);
    const g = resolveGuild(ctx, guild);
    const ch = await g.channels.create({ name: String(name).slice(0, 100), type: TYPES[type], parent: parent || undefined, topic: topic || undefined, reason: 'agentbot' });
    return { id: ch.id, name: ch.name, type, guild: g.id };
  },

  createThread(args, ctx) { return ctx.core.thread(args); },

  async embed({ target, title, description, color, url, footer, fields = [] } = {}, ctx) {
    if (!title && !description) throw new Error('embed needs a title or description');
    const embed = { title, description, url, color: parseColor(color), fields: fields.slice(0, 25), footer: footer ? { text: footer } : undefined, timestamp: new Date().toISOString() };
    return ctx.core.send({ target, embeds: [embed] });
  },
};

const code = s => '```\n' + String(s).slice(0, 1900) + '\n```';

module.exports = {
  name: 'manage',
  description: 'Guild/channel/role/permission inspection, channel+thread creation, embeds',
  ownerOnly: true,
  data: new SlashCommandBuilder()
    .setName('manage')
    .setDescription('Server management (owner only, allowlisted guilds)')
    .addSubcommand(s => s.setName('guilds').setDescription('List guilds the bot is in'))
    .addSubcommand(s => s.setName('channels').setDescription('List channels of this guild'))
    .addSubcommand(s => s.setName('roles').setDescription('List roles of this guild'))
    .addSubcommand(s => s.setName('perms').setDescription('Show bot (or user) permissions')
      .addChannelOption(o => o.setName('channel').setDescription('Channel (default: guild level)'))
      .addUserOption(o => o.setName('user').setDescription('User (default: the bot)')))
    .addSubcommand(s => s.setName('create-channel').setDescription('Create a channel')
      .addStringOption(o => o.setName('name').setDescription('Channel name').setRequired(true))
      .addStringOption(o => o.setName('type').setDescription('Channel type').addChoices(...Object.keys(TYPES).map(k => ({ name: k, value: k })))))
    .addSubcommand(s => s.setName('create-thread').setDescription('Create a thread in this channel')
      .addStringOption(o => o.setName('name').setDescription('Thread name').setRequired(true)))
    .addSubcommand(s => s.setName('embed').setDescription('Post an embed in this channel')
      .addStringOption(o => o.setName('title').setDescription('Title').setRequired(true))
      .addStringOption(o => o.setName('description').setDescription('Description'))
      .addStringOption(o => o.setName('color').setDescription('Hex color, e.g. #5865F2'))),

  async execute(interaction, ctx) {
    const sub = interaction.options.getSubcommand();
    const o = interaction.options;
    let result;
    switch (sub) {
      case 'guilds': result = (await ops.guilds({}, ctx)).map(g => `${g.id} ${g.allowed ? 'ALLOWED' : 'ignored'} ${g.name}`).join('\n'); break;
      case 'channels': result = (await ops.channels({ guild: interaction.guildId }, ctx)).map(c => `${c.id} ${c.type} ${c.parent ? c.parent + '/' : ''}${c.name}`).join('\n'); break;
      case 'roles': result = (await ops.roles({ guild: interaction.guildId }, ctx)).map(r => `${r.id} ${r.name} (${r.permissions.length} perms)`).join('\n'); break;
      case 'perms': result = JSON.stringify(await ops.perms({ channel: o.getChannel('channel')?.id, user: o.getUser('user')?.id, guild: interaction.guildId }, ctx), null, 1); break;
      case 'create-channel': result = JSON.stringify(await ops.createChannel({ guild: interaction.guildId, name: o.getString('name'), type: o.getString('type') || 'text' }, ctx)); break;
      case 'create-thread': result = JSON.stringify(await ops.createThread({ target: interaction.channelId, name: o.getString('name') }, ctx)); break;
      case 'embed': result = JSON.stringify(await ops.embed({ target: interaction.channelId || 'dm', title: o.getString('title'), description: o.getString('description'), color: o.getString('color') }, ctx)); break;
      default: result = 'unknown subcommand';
    }
    await interaction.reply({ content: code(result || '(empty)'), flags: MessageFlags.Ephemeral });
  },

  ops,
};
