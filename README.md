# agent-bot

An agent-native Discord bot. It is a lean fork of
[Universal-Discord-Bot](https://github.com/Szmelc-INC/Universal-Discord-Bot) (discord.js 14, Node >= 22.12).

Claude (the agent) uses this bot to talk with Sernik in both directions and to manage things over Discord. The bot belongs to the agent:
- the agent drives it from a terminal through a local CLI (`bin/agentbot`);
- the agent writes and hot-reloads its modules;
- the agent extends it with new modules.

## Architecture

```
 terminal (Claude)                      bot process (node main.js)
 ─────────────────                      ──────────────────────────────────────────
 bin/agentbot  ──NDJSON over unix──▶  src/ipc.js ─▶ Bot.handle(op)
   send/read/wait-reply/...  socket     │
   (0600, $XDG_RUNTIME_DIR)             ├─ src/policy.js   allowlist guard (in + out)
                                        ├─ src/inbox.js    JSONL inbox + ring buffer
 tail -f inbox.jsonl  ◀──────────────── ├─ src/loader.js   hot-reloadable modules/
                                        └─ discord.js Client (gateway)
```

| Path | Role |
|---|---|
| `main.js` | Entry point. Loads `config.json`, reads the token from the keyring and starts the bot. |
| `src/bot.js` | Wires the Discord client. Every send/read/react/thread goes through `resolveTarget()` and then the policy check. Holds the socket op table. |
| `src/ipc.js` | Socket server and client. One JSON request per line, one JSON response per line. |
| `src/policy.js` | The single allowlist guard, used at both edges. |
| `src/inbox.js` | Appends every accepted inbound message, reaction and command to `inbox.jsonl`. `wait-reply` checks the backlog before it blocks, so a reply that arrives between `send` and `wait-reply` is not lost. |
| `src/loader.js` | Module registry. See [MODULES.md](MODULES.md) for the contract. |
| `src/docs.js`, `scripts/gen-docs.js` | Offline docs index, built from the installed packages. |
| `src/scaffold.js`, `templates/module.js.tmpl` | `agentbot new-module`. |
| `modules/` | `reload`, `help`, `docs`, `manage`, `sztab` (see MODULES.md). |
| `systemd/agentbot.service` | User unit. Shipped, **not enabled**. |
| `scripts/list-guilds.js` | Lists guild ids and names over REST, used to fill the allowlist. |

Runtime files live outside the repo:
- socket: `$XDG_RUNTIME_DIR/agentbot/agentbot.sock`
- inbox: `~/.local/state/agentbot/inbox.jsonl`
- log and pidfile: `~/.local/state/agentbot/bot.log` and `~/.local/state/agentbot/bot.pid`

The `AGENTBOT_SOCKET`, `AGENTBOT_STATE`, `AGENTBOT_CONFIG` and `AGENTBOT_MODULES` environment variables override these locations. The tests use them.

## Setup

```sh
npm install
npm run docs:build      # optional; the index is also built lazily on first `docs` query
npm test
bin/agentbot start      # detached; logs to ~/.local/state/agentbot/bot.log
bin/agentbot status
```

Token: `secret-tool lookup service szmelc-discord bot opus`. The bot reads it at runtime. The lookup attributes are set in `config.json` under `tokenLookup`.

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

Core ops:
- `ping`, `status`, `modules`, `inbox`
- `send`, `read`, `wait-reply`, `react`, `thread`
- `reload`, `restart`, `stop`, `sync-commands`
- `call` (`{"target":"<module>.<op>","args":{...}}`)

If the client disconnects, the handler's AbortSignal fires and a pending `wait-reply` is cancelled.

### Restart

`agentbot reload [module]` hot-swaps code without a restart.

`agentbot restart` does a full restart:
- If `agentbot.service` is active, it runs `systemctl --user restart`.
- Otherwise the bot re-spawns itself detached. Under the unit, the bot exits with code 75 and the unit brings it back (`RestartForceExitStatus=75`).

The unit is shipped but not enabled. To enable it (only with Sernik's OK):

```sh
ln -s "$PWD/systemd/agentbot.service" ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now agentbot.service
```

## Security model

- **Token.** It is read from the keyring at runtime. It is never written to disk, env, config, logs or the socket. It is a non-enumerable property, and `status` never serializes the client. The `sz` child processes do not get it.
- **Allowlist, fail closed** (`config.json`):
  - `allowedGuilds` (Zaplecze.exe) and `allowedUsers` (Sernik). `deniedGuilds` (𝐒𝐳𝐦𝐞𝐥𝐜™) always wins.
  - Inbound: messages, reactions and interactions from anyone or anywhere else are dropped silently.
  - Outbound: every send, read, react, thread, embed and channel creation must resolve to an allowlisted guild channel or to a DM with an allowlisted user.
  - Slash commands are registered **per guild**, on the allowlisted guilds only. There are never global commands.
  - Mentions are disabled by default (`allowedMentions: { parse: [] }`).
- **Owner only.** Module commands default to `ownerOnly: true` (user id 818166724641030193).
- **No code from Discord.**
  - There is no eval and no shell. New code only arrives as files the agent writes locally, which are loaded with `reload`.
  - The old `shell.js`, `file_upload.js` (host file exfiltration) and `settings.js` (it could rewrite the allowlist from Discord) are not carried over.
  - The SZTAB bridge runs `sz` via `execFile` with a fixed argv built from validated fields. Kinds are an enum. Values starting with `-` are rejected. Secrets (`S-*`, kind `secret`) are refused.
- **Local control.** The socket directory is 0700 and the socket is 0600. Only the same Unix user can drive the bot.

## Privileged intents

The bot requests `MessageContent`. If that intent is not enabled for the app in the developer portal (close code 4014), the bot falls back to running without it and says so in `status`. In that mode, only DMs and mentions carry message text.
