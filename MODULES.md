# Modules

A module is a file `modules/<name>.js`. Two kinds of file are skipped:
- files whose names start with `_`;
- files under `modules/_lib/`. These are shared helpers, and their cache is busted on every reload.

Modules are loaded at startup. Hot-reload them with `agentbot reload [name]` or `/reload [module]`.

To create a new module, run `agentbot new-module <name>`. It writes the template, which has a slash command, an op and lifecycle hooks.

## Contract

```js
module.exports = {
  name: 'example',          // optional; must equal the file name
  description: '...',
  access: {                 // who besides the owner gets in (ACCESS.md, section 3); not listed = owner only
    commands: { example: 'chat' },         // capability from src/caps.js per command
    components: { open: 'chat' },          // per <action> of customId "<module>:<action>:..."
    events: { messageCreate: true },       // also called for guests; check ctx.actor(message) yourself
  },

  data: new SlashCommandBuilder()...,      // or commands: [builder, ...]
  async execute(interaction, ctx) {},      // required when data/commands is set
  async autocomplete(interaction, ctx) {}, // optional
  async components(interaction, ctx) {},   // optional: buttons/selects/modals, customId "<module>:..."

  events: {                                // dispatched by the core AFTER the allowlist filter
    async messageCreate(message, ctx) {},
    async messageReactionAdd(reaction, user, ctx) {},
    async ready(ctx) {},
  },

  ops: {                                   // local only: agentbot call example.doThing '{"x":1}'
    async doThing(args, ctx) { return { ok: true }; },
  },

  async init(ctx) {},                      // after (re)load
  async dispose(ctx) {},                   // before unload / reload
};
```

`data`/`commands` may be builders or plain API JSON. Helpers for Components V2 cards, modals and localized descriptions
are in `src/ui.js`; `ctx.L('English', 'Polski')` picks the interface language.

`ctx` gives the module the following:
- `bot` (name of the bot this instance runs in; every bot loads its own copy), `L`;
- `actor(interactionOrMessage)` (who is asking: ACCESS.md, section 2), `needs(command)`, `surface(channelId, actor)`, `refuse(x, text)` (rate limited);
- `surface().post(payload, { replyTo, ping, mention })`: `mention` is the one user id whose `<@id>` in the payload may ping;
- `app`, `access`, `harness`, `sessions`, `sandboxes`, `settings`, `models`, `hostPaths` (shared by all bots);
- `name`, `client` (getter), `config`, `policy`, `inbox`, `log(...)`, `dataDir`;
- `core`:
  - `send`, `read`, `react`, `thread`, `resolveTarget`;
  - `reload`, `modules`, `status`, `syncCommands`;
- `setInterval` and `setTimeout`, which are cleared automatically on dispose.

Rules:
- **Never** call `client.on()` directly. Export `events` so reloads cannot leak listeners.
- Runs with a ready-made instruction: `modules/_lib/task.js` (`start`, `readable`, `quote`, `digest`). Texts of others go into `quoted` or `context`, never into the prompt.
- `dataDir` is shared by all bots; put `ctx.bot` in file names when each instance keeps its own state.
- Send only through `ctx.core`. It enforces the guild and user allowlist.
- Ids in buttons can be forged. Before touching a session or box: `ctx.harness.own(actor, session)` / `ownBox(actor, id)`.
- What a guest may read when something fails is a `Refusal` (src/policy.js); other errors are only logged.
- Never eval or shell-execute anything that came from Discord on the host. Run it with `ctx.harness.exec(actor, boxId, { command })`.
- Never open a file inside a sandbox's working directory directly. Use `ctx.sandboxes.readFile()` and friends.

Reload is transactional:
1. The new file is required and validated first.
2. If that fails, or if `init()` throws, the previous version stays active.
3. Slash commands are re-synced (bulk overwrite: allowlisted guilds, and DM-only global commands) only when their JSON changed.

## Shipped modules

| Module | Slash command | Ops | Purpose |
|---|---|---|---|
| `reload` | `/reload [module]` | none | Hot-reload modules (owner only). |
| `help` | `/help [topic]` | `list` | Guide; the command list is generated from the loaded modules. |
| `session` | `/new`, `/sessions`, `/stop` | none | DMs, replies and mentions into agent sessions; all session buttons. |
| `ask` | `/ask question [file] [model]` | none | One question; replying to the answer continues it. |
| `tools` | `/tldr`, `/translate`; message menu: Summarize / explain, Translate, Fact-check, Run code | none | Text tools. Other people's texts are passed as data blocks. |
| `crew` | `/crew question kind` | none | One question for a WRAPI chain (council, debate, research, …). |
| `remind` | `/remind me\|list\|cancel` | none | Own reminders, one file per bot in `dataDir`. |
| `sandbox` | `/run`, `/sandbox` | none | Code runner, file browser, jobs, network mode. |
| `config` | `/config [key] [value] [scope]` | none | Runtime settings. |
| `me` | `/me` | none | Own group, rights, limits and usage. |
| `status` | `/status` | none | Bots, runs, sandboxes, Claude usage. |
| `docs` | `/docs query [kind]` | `search` | Offline docs: discord.js JSDoc, @discordjs/builders, the Discord REST route list (discord-api-types). |
| `manage` | `/manage guilds\|channels\|roles\|perms\|create-channel\|create-thread\|embed` | `guilds`, `channels`, `roles`, `perms`, `createChannel`, `createThread`, `embed` | Management basics. All writes are limited to allowlisted guilds. |
| `sztab` | `/sztab ls\|show\|add` | `ls`, `show`, `add` | SZTAB bridge stub (`sz` via `execFile`, validated argv, no secrets). |

Dropped from upstream:
- fun and media modules: joke, tictactoe, music, yt, image, audio, rng, quote, incwel-69, shredder, crypto, anon, rich_presence;
- `shell` (replaced by `/run`, which is sandboxed), `ollama`, `export`, `responses`, `reaction`, `role_manager`, `info`, `ping`, `webhooks`;
- `settings` (it could edit the allowlist from Discord; `/config` cannot);
- `file_upload` (arbitrary host file path from Discord);
- `dm` and `dms` (replaced by `agentbot send dm` and the inbox);
- `module-manager` (replaced by `agentbot modules` / `reload`).
