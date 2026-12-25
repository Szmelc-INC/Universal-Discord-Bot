# agent-bot

A Discord-based harness for Claude agents. Send the bot a direct message and an agent works on it in its own sandbox,
shows live progress, asks with buttons and answers with a card. Reply to continue.

It runs two bots in one process: **Opus** (model `opus`) and **Szmelc Agents** (model `sonnet`). Both obey exactly one
person. It started as a lean fork of [Universal-Discord-Bot](https://github.com/Szmelc-INC/Universal-Discord-Bot) and
lives on that repository's `agent` branch (Node >= 22.12, discord.js 14, Claude Agent SDK).

## Using it from Discord

| You do | What happens |
|---|---|
| Send a DM | New session with its own sandbox. Attachments and forwarded messages are passed on. |
| Reply to any message of a session | Continues that session. |
| Reply to a question card, or click it | Answers the agent. |
| @mention the bot on the server | Same as a DM (setting `guildMentions`). |

| Command | |
|---|---|
| `/help` | Guide with topics |
| `/new`, `/sessions`, `/stop` | Start with chosen model/effort/sandbox, browse and manage, stop everything |
| `/run` | Execute bash, python, node, go or C in a sandbox right away, no agent involved |
| `/sandbox` | Files, background jobs, network log and mode, delete |
| `/config` | Every setting, per bot or for all bots |
| `/status` | Bots, runs, sandboxes, Claude usage |
| `/manage`, `/sztab`, `/docs`, `/reload` | Server basics, SZTAB bridge, offline docs, hot reload |

**What a reply sends.** The default `continueMode` is `clear`: the agent starts with an empty context and gets a short
handoff (the last turns, shortened, and a file list). The full text of any earlier turn is one `history` tool call away.
A long session therefore costs a few thousand tokens per reply instead of caching the whole transcript again.
`resume` replays the transcript; `auto` does so only within `resumeWindowMin` of the last run.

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
- `config.json` (host only): owner, server allowlist, bots, extra read-only sandbox mounts, paths of `claude`, `sz` and `budget`.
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

- **One owner.** `config.json` refuses a second user. Messages, commands, clicks and forms from anyone else are dropped
  before any module sees them. Commands exist only on allowlisted servers and in the bot's DMs.
- **The agent cannot touch the host.** `claude` itself runs on the host because it needs the login, so it gets no
  built-in Bash, Read, Write or Edit. Its command and file tools execute inside the sandbox. User settings, hooks,
  plugins, skills, memory and MCP connectors are not loaded, and a run aborts if any unexpected tool shows up.
- **Sandbox.** Separate user, mount, PID, IPC and network namespaces, no capabilities, no nested user namespaces.
  Visible: `/usr` read-only, the working directory, the attachment folder read-only. Not visible: home, `/etc` secrets,
  `/run`, D-Bus, the display. Memory, CPU, process and file size limits are per sandbox.
- **Network.** The only way out is a proxy that allows ports 80 and 443, refuses private addresses (loopback, LAN,
  link-local) after resolving, and in `ask` mode sends a card for unknown domains. No DNS query is made for a name that
  was not allowed. Allowed domains such as github.com could still receive data from the sandbox.
- **Files.** The bot never opens a path inside a working directory itself, so planted symlinks lead nowhere.
- **Host-only settings.** Owner, allowlists, tokens and mounts cannot be changed from Discord.
- **Tokens** live in `.env` (0600) or the keyring and in this process' memory; child processes do not inherit them.
- **Not covered.** Sandboxes share the kernel with the host; a kernel exploit is out of scope. There is no disk quota:
  everything stops when less than 1.5 GiB is free.
- **SZTAB bridge.** Runs `sz` via `execFile` with a fixed argv; secrets are refused.
- **Local control.** The socket directory is 0700, the socket 0600.

## Privileged intents

The bot requests `MessageContent`. If that intent is not enabled for the app in the developer portal (close code 4014), the bot falls back to running without it and says so in `status`. In that mode, only DMs and mentions carry message text.
