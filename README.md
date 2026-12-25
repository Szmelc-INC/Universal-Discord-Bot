# agent-bot

A Discord-based harness for Claude agents. Send the bot a direct message and an agent works on it in its own sandbox,
shows live progress, asks with buttons and answers with a card. Reply to continue.

It runs two bots in one process: **Opus** (Claude Opus 5.6) and **Szmelc Agents** (free web AIs through
[WRAPI](https://github.com/Szmelc-INC/WrAPI)). One person owns both. Others are guests of
Szmelc Agents, as far as the owner lets them; see [Who may do what](#who-may-do-what). It started as a lean fork of [Universal-Discord-Bot](https://github.com/Szmelc-INC/Universal-Discord-Bot) and
lives on that repository's `agent` branch (Node >= 22.12, discord.js 14, Claude Agent SDK).

## Using it from Discord

| You do | What happens |
|---|---|
| Send a DM | New session with its own sandbox. Attachments and forwarded messages are passed on. |
| Reply to any message of a session | Continues that session. |
| Reply to a question card, or click it | Answers the agent. |
| Begin a DM with a line `cd ~/some/project` | The session works in that directory on the host. |
| @mention the bot on the server | Same as a DM (setting `guildMentions`). |

| Command | |
|---|---|
| `/help` | Guide with topics |
| `/new`, `/sessions`, `/stop` | Start with chosen model, effort, host directory or sandbox; browse and manage, stop everything |
| `/ask`, `/crew` | One question for one AI, or for several working together |
| `/tldr`, `/translate`, `/remind` | Summary of the channel, translation, reminders; right-click a message → Apps: explain, translate, fact-check, run its code |
| `/run` | Execute bash, python, node, go or C in a sandbox right away, no agent involved |
| `/sandbox` | Files, background jobs, network log and mode, delete |
| `/config` | Every setting, per bot or for all bots |
| `/status` | Bots, runs, sandboxes, Claude usage |
| `/manage`, `/sztab`, `/docs`, `/reload` | Server basics, SZTAB bridge, offline docs, hot reload |

**What a reply sends.** The default `continueMode` is `clear`: the agent starts with an empty context and gets a short
handoff (the last turns, shortened, and a file list). The full text of any earlier turn is one `history` tool call away.
A long session therefore costs a few thousand tokens per reply instead of caching the whole transcript again.
`resume` replays the transcript; `auto` does so only within `resumeWindowMin` of the last run.

## Who may do what

| Group | Who | Opus | Szmelc Agents |
|---|---|---|---|
| owner | the one id in `config.json` | everything | everything |
| `szmelc` | the team, added by the owner | nothing | chat, DM, files, own sandbox with network, `/run`, jobs, model choice, crews, text tools |
| `everyone` | everybody else | nothing (silence) | short chat by mention, `/ask`, `/docs`; read-only sandbox without network, few runs |

Defaults are in `src/caps.js`; everything can be changed per user, group, server, channel and bot, for a while or for good.
From Discord: `/access` (panel), or right-click a person → Apps → "Szmelc: uprawnienia". From the host:

```sh
agentbot access group szmelc add 223456789012345678        # into the team
agentbot access ban 323456789012345678 --for 7d            # blacklist; --on guild:ID for one server
agentbot access off tools --on guild:423456789012345678    # a feature off on one server (or channel:ID); `on` undoes it
agentbot access allow run 323456789012345678               # one feature for one person
agentbot access limit group:everyone runsPerDay 30
agentbot access who 323456789012345678                     # what they may do, and which rule says so
agentbot access panic on                                   # all guests out, now
agentbot access log
```

The state is one readable file, `~/.local/state/agentbot/access.json`; edits are picked up at once, broken ones are refused.
Rules, precedence and interfaces: [ACCESS.md](ACCESS.md).

**Who said what.** Every turn starts with a header the bot writes: author (id, name, group), server and channel or DM, how it
came through Discord, and how much weight it has. Quoted messages and channel background carry their authors and count as
data. `channelContext` sets how many earlier channel messages come along (Opus 8, Szmelc Agents 0, because those go to other
companies' sites).

**Claude for guests** is off (`models.claude`) and has to be granted by name: it runs on the owner's personal Claude login and
limits. Check Anthropic's terms before you share it.

## Models

Any session, bot or single message can use any of these (`/new model:`, `/config key:model`, the Session panel, `agentbot models`):

- **Claude**: the list comes from the installed `claude`, so new models appear by themselves. `opus` is an alias that
  moves with the CLI; `claude-opus-5-6` is exact. An effort the model does not know falls back to the closest one below.
- **WRAPI auto** (`wrapi:auto`, `wrapi:auto:code`, …): `wrapi agent` works on the sandbox's directory and WRAPI picks the
  site from measured quality and limits (0.19 or newer).
- **WRAPI crews** (`wrapi:chain/council`, `debate`, `research`, …): several AIs on one question. They get no files.
- **WRAPI single sites** (`wrapi:chatgpt`, …).

WRAPI models cost no Claude usage, but everything they read goes to those sites. They cannot ask questions with buttons or
send cards, and they always continue with a handoff. A failed run offers a retry with Claude Sonnet.

## Host directories

By default a session gets an empty sandbox. `/new path:~/Projects-5/x`, a first line `cd ~/Projects-5/x`, the settings
`hostPath`/`hostAccess` or `agentbot ask --path DIR [--ro]` make it work in a real directory instead. Then:

- the directory is mounted at its real path, read-write or read-only; nothing else of the host is visible;
- a top-level `.git` that existed before is read-only, so history survives and nobody can plant hooks. The agent does
  not commit. A directory without `.git` has no such safety net, and uncommitted work is never protected;
- files that look like secrets (`.env`, `*.key`, …) appear empty;
- WRAPI models ask for consent once per directory, because its files leave the machine;
- allowed are your own directories below `sandbox.hostRoots` (config.json), except the home directory itself, hidden
  directories and anything holding the bot's own files;
- a directory has one sandbox, shared by its sessions. Deleting that sandbox keeps the directory.

People other than the owner never get such a sandbox: their code runs in guest boxes (rootless podman with gVisor, see
[ACCESS.md](ACCESS.md) section 4). They need `agentbot guest setup` once; without it guests cannot run anything. About once a month
`agentbot guest bump` moves the pinned gVisor to its newest release (ACCESS.md section 4 has the steps).

## Setup

```sh
npm install --omit=optional   # the SDK's bundled claude (200 MB) is not needed; the installed one is used
cp .env.example .env && chmod 600 .env
npm test
bin/agentbot start            # or the systemd unit, see Restart
```

Needs `claude` (logged in), `bwrap`, `socat` and a systemd user session.

- `.env`: `DISCORD_TOKEN_OPUS`, `DISCORD_TOKEN_AGENTS`. Gitignored. A missing line falls back to
  `secret-tool lookup service szmelc-discord bot <name>`.
- `config.json` (host only): owner, server allowlist, bots, extra read-only sandbox mounts, host roots, paths of `claude`, `wrapi`, `sz` and `budget`.
- Settings (`/config` or `agentbot config`): everything else. Order, strongest first: session, saved for this bot, saved
  for all, `config.json` for this bot, `config.json`, default. Schema with limits: `src/settings.js`.

To add a bot: add an entry under `bots` in `config.json` and its token to `.env`, then restart.

## Architecture

```
 Discord ◀──▶ src/bot.js (one per bot: gateway, allowlist, modules)
                 │ modules/session.js, sandbox.js, config.js, status.js, help.js
                 ▼
 src/app.js ── src/harness.js ── src/agent.js ── claude (Agent SDK)
     │             │ queue, live cards, questions      │ tools: exec read write edit jobs history card file
     │             ├── src/wrapi.js ── wrapi agent / chain (in the sandbox's slice)
     │             ▼                                   ▼
     │         src/store.js (sessions)            src/sandbox.js ── bwrap in agentbot-<id>.slice
     │                                                 └─ src/egress.js (filtering proxy, only way out)
     └─ src/ipc.js ◀── bin/agentbot (unix socket, 0600)
```

| Path | Role |
|---|---|
| `src/app.js` | Bots, shared services, control socket ops |
| `src/harness.js`, `src/cards.js` | Runs, queue, handoff, questions and approvals; the messages they produce |
| `src/agent.js` | One run through the Agent SDK: system prompt, tools, permission callback |
| `src/wrapi.js` | One run through `wrapi agent` or `wrapi chain`, same contract as `agent.js` |
| `src/models.js`, `src/hostpath.js` | Model catalog; which host directories may be used |
| `src/sandbox.js`, `src/egress.js` | Isolation, limits, jobs, published ports, files; network policy |
| `src/settings.js`, `src/store.js` | Setting schema and layers; sessions and the message index |
| `src/ui.js` | Components V2 building blocks |
| `src/bot.js`, `src/policy.js`, `src/loader.js`, `src/inbox.js` | Discord wiring, allowlist, hot reload, inbound log |

State is in `~/.local/state/agentbot/`: `sessions/`, `sandboxes/<id>/work/`, `settings.json`, `inbox.jsonl`. The socket is
`$XDG_RUNTIME_DIR/agentbot/agentbot.sock`. `AGENTBOT_STATE`, `AGENTBOT_SOCKET`, `AGENTBOT_CONFIG`, `AGENTBOT_ENV` and
`AGENTBOT_MODULES` override the paths.

## Sandboxes on the host

```sh
agentbot sbx ls                      # state, size, jobs, published ports
agentbot sbx shell <id>              # interactive shell inside
agentbot sbx run <id> 'pytest -q'
agentbot sbx logs <id> <job>
systemctl --user status 'agentbot-*' # every command is a systemd unit
systemctl --user stop agentbot-<id>.slice
```

The files are plain files in `sandboxes/<id>/work/`. Treat them as untrusted on the host: do not run `git`, `direnv` or a
build there outside `sbx shell`, since repository config can execute code. Background jobs survive a restart of the bot;
idle sandboxes stop after `idleStopMin`, and files stay until you delete the sandbox.

## CLI (`bin/agentbot`)

```
send <target> [text...] [--file PATH]... [--stdin] [--reply-to ID] [--ping]
read <target> [--since ID|ISO|10m] [--limit N]
wait-reply [--target T] [--after ID] [--timeout SEC] [--all]   # exit 2 on timeout
react <target> <messageId> <emoji>
thread <target> <name> [--message ID] [--text T]
embed <target> --title T [--desc D] [--color HEX] [--field "name|value"]...
inbox [-n N] [--follow]
guilds | channels [guild] | roles [guild] | perms [channel] [--user ID]
create-channel <name> [--type text|voice|category|forum] [--parent ID] [--topic T]
sz ls [kind] [-s status] | sz show ID | sz add KIND "title" [-p P] [-t tags] [-b body]
status | modules | reload [module] | restart | start | stop | sync-commands
call <module>.<op> [json-args]
new-module <name>
docs <query...> [--limit N] [--rebuild]
```

Target forms:
- a channel id;
- `#name` (searched in the allowlisted guilds);
- `<guildId>/<name>`;
- `dm` (the owner);
- `dm:<userId>` (allowlisted users only).

Add `--json` to get raw JSON output.

Conversation loop for an agent:

```sh
id=$(bin/agentbot --json send dm "Question?" | jq -r .lastId)
bin/agentbot wait-reply --after "$id" --timeout 600    # prints Sernik's reply, exit 2 on timeout
```

### Socket protocol

Request: `{"v":1,"id":1,"op":"send","args":{"target":"dm","text":"hi"}}\n`

Response: `{"id":1,"ok":true,"result":{...}}\n`, or on failure `{"id":1,"ok":false,"error":"..."}\n`

`args.bot` picks a bot (default: the first one). Core ops:
- `ping`, `status`, `modules`, `inbox`
- `ask`, `sessions`, `session`, `session-stop`, `session-rm`, `settings`, `settings-set`, `settings-reset`, `sbx-*`
- `send`, `read`, `wait-reply`, `react`, `thread`
- `reload`, `restart`, `stop`, `sync-commands`
- `call` (`{"target":"<module>.<op>","args":{...}}`)

If the client disconnects, the handler's AbortSignal fires and a pending `wait-reply` is cancelled.

### Restart

`agentbot reload [module]` hot-swaps code without a restart.

`agentbot restart` does a full restart:
- If `agentbot.service` is active, it runs `systemctl --user restart`.
- Otherwise the bot re-spawns itself detached. Under the unit, the bot exits with code 75 and the unit brings it back (`RestartForceExitStatus=75`).

The unit:

```sh
ln -s "$PWD/systemd/agentbot.service" ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now agentbot.service
```

## Security model

- **One owner.** `config.json` refuses a second one. Everybody else is a guest and passes `src/access.js` first: messages, commands, clicks and forms without permission are dropped
  before any module sees them. Commands exist only on allowlisted servers and in the bot's DMs.
- **The agent cannot touch the host.** `claude` itself runs on the host because it needs the login, so it gets no
  built-in Bash, Read, Write or Edit. Its command and file tools execute inside the sandbox. User settings, hooks,
  plugins, skills, memory and MCP connectors are not loaded, and a run aborts if any unexpected tool shows up.
- **Sandbox.** Separate user, mount, PID, IPC and network namespaces, no capabilities, no nested user namespaces.
  Visible: `/usr` read-only, the working directory, the attachment folder read-only. Not visible: home, `/etc` secrets,
  `/run`, D-Bus, the display. A host directory you name is the one exception, see above. Memory, CPU, process and file size limits are per sandbox.
- **Network.** The only way out is a proxy that allows ports 80 and 443, refuses private addresses (loopback, LAN,
  link-local) after resolving, and in `ask` mode sends a card for unknown domains. No DNS query is made for a name that
  was not allowed. Allowed domains such as github.com could still receive data from the sandbox.
- **WRAPI runs** on the host in the sandbox's slice and confines itself: files through `os.Root`, commands in bubblewrap
  without network, secrets masked, `.git` read-only. For guests its commands and document converters run in their box.
- **Guest boxes.** Rootless podman with gVisor: a guest's code talks to a kernel of its own, sees an image instead of `/usr`, has
  no network device and hard limits, alone and all together. No box, no run: there is no weaker fallback. `npm run smoke`
  tries the whole way with real web AIs and boxes.
- **Files.** The bot never opens a path inside a working directory itself, so planted symlinks lead nowhere.
- **Host-only settings.** Owner, allowlists, tokens, mounts and host roots cannot be changed from Discord.
- **Tokens** live in `.env` (0600) or the keyring and in this process' memory; child processes do not inherit them.
- **Not covered.** The owner's sandboxes share the kernel with the host; a kernel exploit is out of scope. There is no disk quota:
  everything stops when less than 1.5 GiB is free.
- **SZTAB bridge.** Runs `sz` via `execFile` with a fixed argv; secrets are refused.
- **Local control.** The socket directory is 0700, the socket 0600.

## Privileged intents

The bot requests `MessageContent`. If that intent is not enabled for the app in the developer portal (close code 4014), the bot falls back to running without it and says so in `status`. In that mode, only DMs and mentions carry message text.
