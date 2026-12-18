'use strict';
// SZTAB bridge (stub): owner-only `sz ls` / `sz show` / `sz add`.
// Runs the sz CLI via execFile with a FIXED argv built from validated fields:
// no shell, no free-form flags, no secrets (kind "secret" and S-IDs refused).
const os = require('node:os');
const { execFile } = require('node:child_process');
const { SlashCommandBuilder, MessageFlags } = require('discord.js');

const KINDS = ['task', 'idea', 'note', 'q'];
const STATUSES = ['inbox', 'todo', 'doing', 'blocked', 'done', 'dropped', 'open', 'answered'];
const ID_RE = /^[TINQ]-\d{1,6}$/;
const SAFE = /^[\w.,:-]{1,64}$/;

const stripAnsi = s => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
const expand = p => p.replace(/^~(?=\/)/, os.homedir());
const noDash = (v, what) => { if (String(v).startsWith('-')) throw new Error(`${what} must not start with "-"`); return String(v); };

function run(ctx, argv) {
  return new Promise((resolve, reject) => {
    execFile(expand(ctx.config.sztab.bin), argv, {
      timeout: 30000,
      maxBuffer: 1 << 20,
      env: { ...process.env, SZ_BY: ctx.config.sztab.actor, NO_COLOR: '1' },
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`sz ${argv[0]} failed: ${stripAnsi(stderr || err.message).trim().slice(0, 500)}`));
      resolve({ output: stripAnsi(stdout).trimEnd() });
    });
  });
}

// Local `agentbot sz ls ...` passes argv; only a known-safe subset is accepted.
function lsArgv({ argv = [], kind, status } = {}) {
  const out = ['ls'];
  if (kind) out.push(kind);
  if (status) out.push('-s', status);
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '--all') { out.push(a); continue; }
    if (['-s', '-p', '-t', '-a'].includes(a)) {
      const v = String(argv[++i] ?? '');
      if (!SAFE.test(v)) throw new Error(`bad value for ${a}`);
      out.push(a, v);
      continue;
    }
    if (KINDS.includes(a)) { out.push(a); continue; }
    throw new Error(`unsupported sz ls argument: ${a}`);
  }
  if (status && !STATUSES.includes(status)) throw new Error(`status must be one of ${STATUSES.join(', ')}`);
  if (kind && !KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`);
  return out;
}

const ops = {
  ls(args, ctx) { return run(ctx, lsArgv(args)); },

  show({ id } = {}, ctx) {
    if (!ID_RE.test(String(id || ''))) throw new Error('id must look like T-0042 / I-1 / N-3 / Q-7 (secrets are not exposed)');
    return run(ctx, ['show', id]);
  },

  add({ kind, title, prio, tags, body } = {}, ctx) {
    if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`);
    if (!title || String(title).length > 200) throw new Error('title required (max 200 chars)');
    const argv = ['add', kind, noDash(title, 'title')];
    if (prio) { if (!/^P[0-3]$/.test(prio)) throw new Error('prio must be P0..P3'); argv.push('-p', prio); }
    if (tags) { if (!/^[\w-]+(,[\w-]+)*$/.test(tags)) throw new Error('tags must be comma-separated words'); argv.push('-t', tags); }
    if (body) { if (String(body).length > 4000) throw new Error('body too long'); argv.push('-b', noDash(body, 'body')); }
    return run(ctx, argv);
  },
};

module.exports = {
  name: 'sztab',
  description: 'SZTAB bridge: sz ls / show / add (owner only)',
  ownerOnly: true,
  data: new SlashCommandBuilder()
    .setName('sztab')
    .setDescription('SZTAB tasks/ideas/notes (owner only)')
    .addSubcommand(s => s.setName('ls').setDescription('List items')
      .addStringOption(o => o.setName('kind').setDescription('Kind').addChoices(...KINDS.map(k => ({ name: k, value: k }))))
      .addStringOption(o => o.setName('status').setDescription('Status').addChoices(...STATUSES.map(k => ({ name: k, value: k })))))
    .addSubcommand(s => s.setName('show').setDescription('Show one item')
      .addStringOption(o => o.setName('id').setDescription('e.g. T-0042').setRequired(true)))
    .addSubcommand(s => s.setName('add').setDescription('Add an item')
      .addStringOption(o => o.setName('kind').setDescription('Kind').setRequired(true).addChoices(...KINDS.map(k => ({ name: k, value: k }))))
      .addStringOption(o => o.setName('title').setDescription('Title').setRequired(true).setMaxLength(200))
      .addStringOption(o => o.setName('prio').setDescription('Priority').addChoices(...['P0', 'P1', 'P2', 'P3'].map(k => ({ name: k, value: k }))))
      .addStringOption(o => o.setName('body').setDescription('Body text').setMaxLength(4000))),

  async execute(interaction, ctx) {
    const o = interaction.options;
    const sub = o.getSubcommand();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let r;
    if (sub === 'ls') r = await ops.ls({ kind: o.getString('kind') || undefined, status: o.getString('status') || undefined }, ctx);
    else if (sub === 'show') r = await ops.show({ id: o.getString('id') }, ctx);
    else r = await ops.add({ kind: o.getString('kind'), title: o.getString('title'), prio: o.getString('prio') || undefined, body: o.getString('body') || undefined }, ctx);
    await interaction.editReply('```\n' + (r.output || '(empty)').slice(0, 1900) + '\n```');
  },

  ops,
};
