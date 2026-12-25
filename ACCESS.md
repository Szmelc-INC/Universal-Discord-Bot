# Access, guests and isolation: the contract

Interfaces between the parts that let people other than the owner use the bots. Code must match this file; change it in
the same commit as the code. Vocabulary (capabilities, limits, group defaults): `src/caps.js`.

**Goals.** The owner keeps full power over both bots. Everybody else is a *guest*: identified by Discord id, limited by
rules, and never closer to the host than a gVisor container. Everything fails closed: an unknown user, capability,
module action or missing actor means "no".

Hierarchy: **owner (Sernik) > Opus > Szmelc > custom groups by rank > everyone**. By default Opus obeys the owner only.

## 1. Access: `src/access.js`

```js
new Access({ file, auditFile, config, now = Date.now })   // file: <state>/access.json, auditFile: <state>/audit.jsonl

decide({ userId, bot, guildId, channelId, parentId }, cap)  // guildId null = DM; parentId = channel of a thread
  // -> { allow, why, rule, group }   why: owner|banned|locked|panic|switch|user|group|everyone|default|none
actor({ userId, name, display, bot, guildId, guildName, channelId, channelName, parentId, via })  // -> Actor, section 2
limits(userId, { guildId } = {})     // -> every key of LIMITS, resolved: user > group > defaults
take(actor)                          // counts a run. -> { ok: true } | { ok: false, why, retryAt }
groupOf(userId)                      // 'owner' | 'szmelc' | ... | 'everyone'
isBanned(userId, guildId)            // -> ban | null

// Changes. Throw on bad input, save atomically (0600), audit themselves. `by` = who did it.
setGroup(userId, group|null, by)          createGroup(name, { rank, label, copy }, by)     removeGroup(name, by)
ban(userId, { guildId, until, reason }, by)   unban(userId, { guildId }, by)
addRule({ effect, cap, who, where, bot, until, note }, by)  // -> rule with id; same who/where/bot/cap replaces the old one
removeRule(id, by)
setLimit(target, key, value|null, by)     // target: 'user:ID' | 'group:NAME'; null = back to the default
panic(on, by)                             // everything off for all guests until switched back
note({ what, ... })  recent(n)            // audit trail
snapshot()                                // plain copy for panels and the CLI
```

The file is re-read when it changes on disk; a broken edit is reported and the last good state stays in force. A ban with an
unreadable server id counts everywhere. What guests write is audited in `audit.input.jsonl`, apart from changes
(`audit.jsonl`), so spam cannot rotate those away; `recent()` shows both.

**Rule**: `effect: allow|deny`, `cap: <name>|*`, `who: user:ID|group:NAME|*`, `where: *|guild:ID|channel:ID|dm`,
`bot: <name>|*`, `until: ISO|null`. `who: *` is a switch: it may only be `deny`.

**Decision**, first match wins:
1. The owner: allow.
2. Banned (everywhere or on this server): deny. `locked` capability: deny. Panic: deny.
3. In a DM, `dm` must be allowed too.
4. Switch (`who: *`) that matches: deny, unless a `user:` allow rule names a place that is not `*` and is at least as
   narrow as the switch (channel < guild < everywhere).
5. `user:` rules, then `group:` rules of the user's own group. Among several: the narrowest place, then the named bot over
   `*`, then the exact capability over `*`, then deny over allow.
6. An allow rule for `group:everyone` (what everyone may do, teams may too), then the defaults of the own group, then no.

`*` as capability never *allows* `sensitive` ones; it does deny them. A custom group without its own defaults starts from what `copy` names.

## 2. Actor: who, where, how

Every message, command and click is turned into one frozen object. Nothing downstream looks at raw Discord ids to decide.

```js
{
  id, name, display,                 // Discord user id, username, server nickname (untrusted text)
  group, label, rank, owner: bool,
  bot,                               // which of our bots was addressed
  via: 'message'|'reply'|'mention'|'command'|'menu'|'button'|'form'|'cli',
  place: { dm: bool, guildId, guildName, channelId, channelName, parentId },
  can(cap) -> bool, limits,
}
```

`access.actor()` builds it. The control socket acts as the owner with `via: 'cli'`. `Harness.submit()` and every box
operation started from Discord need an actor; without one they throw.

## 3. Modules

A module says which capability each entry needs. **Whatever is not listed is owner only** (as before).

```js
access: {
  commands: { ask: 'chat', run: 'run' },          // slash and context menu commands
  components: { stop: 'chat', files: 'chat' },    // <action> of customId "<module>:<action>:..."
  events: { messageCreate: true },                // also called for guests; the module checks the actor itself
}
```

- `execute(i, ctx)`, `components(i, ctx)`, `autocomplete(i, ctx)` find the actor in `ctx.actor(i)`; events get it from
  `ctx.actor(message)`.
- A capability opens the door; **ownership is checked separately**. Ids in buttons are guessable: before touching a session or
  box call `ctx.harness.own(actor, session)` / `ctx.harness.ownBox(actor, boxId)`. Both throw for foreign objects.
- Commands that no guest can use, by default or by a rule, get `default_member_permissions: "0"`, so members do not see them.
- `ctx.surface(channelId, actor)`: for a guest only the channel they wrote in, or their own DM. `ctx.refuse(x, text)`: a short
  "no", rate limited. Errors other than `Refusal` (src/policy.js) are not shown to guests: they may name host paths.
- Commands and clicks of a guest who may not write in that channel are refused: our answer would be public there.
- A reply from one person to another without mentioning the bot is not for us, even under a message that started a session.
- Refusals: banned, or no `chat` on this bot: silence. Otherwise a short ephemeral line naming what is missing.
- Guest input never enters `inbox.jsonl` (host agents read that as the owner's words). It goes to the audit trail.

## 4. Guest boxes: `src/guestbox.js`, `src/boxes.js`

`GuestBoxes` has the same methods as `SandboxManager` (`src/sandbox.js`) as far as harness, engines and modules use them.
`Boxes` (`src/boxes.js`) holds both and forwards by id: `b…` = host sandbox (owner), `g…` = guest box. It is what the rest of
the app sees as `sandboxes`.

```js
boxes.create({ name, bot, host })                        // owner, unchanged
boxes.createGuest({ name, bot, owner, profile })         // owner = user id
boxes.configure(id, profile)                             // before every run: permissions may have changed
boxes.meta(id)            // guest: { id, name, bot, owner, profile, createdAt, lastUsedAt, ... }
boxes.list({ owner })     // owner = user id; without it all
boxes.inside(id)          // { work, inbox } as seen by commands: guests /work and /inbox, host sandboxes their real paths
boxes.addInbox(id, ...)   // guest: returns /inbox/<name>
boxes.netMode(id)         // guest: 'off' | 'allowlist'
boxes.exec(id, { command | argv, stdin, timeoutSec, signal })  // guest result also has reason: memory|disk|watchdog, note
new Boxes({ ...options of SandboxManager, socketPath })        // guests live in <root>/_guests
boxes.runner(id)          // argv prefix that runs a command in the box (for `wrapi agent --runner`); null for host sandboxes
profile = { write: bool, net: bool, jobs: bool, memoryMb, cpuPct, tasksMax, diskMb, execTimeoutSec, keepDays? }  // keepDays: 30
```

Isolation, all of it required (a box that cannot get it does not start; there is no weaker fallback):
- rootless podman + gVisor (`runsc`): the guest talks to a user-space kernel, not to ours. No docker group, no root daemon;
- read-only image, no capabilities, `no-new-privileges`, not root inside, nothing mounted except `/work` (read-only unless
  `write`), `/inbox` (read-only) and, with `net`, the socket of the egress proxy;
- no network device. With `net` the only way out is `src/egress.js` with the guests' own domain allowlist
  (`guestNetAllow`, narrower than the owner's `netAllow` and never widened by it). An unknown domain is refused; guests
  never cause a question to the owner;
- no published ports on the host, no host paths or user names visible inside;
- limits from the profile, one slice `agentbot-guests.slice` with a ceiling for all guests together, disk use watched
  while a command runs.

How it works, and what it does not do:
- One container per command; nothing survives it but files in `/work`. While jobs run, commands join the jobs' container
  (same loopback), each in its own pid namespace, so what a command started ends with it. Jobs end with the bot, after 6 h
  at the latest, or when the permission is taken away.
- gVisor runs with `directfs`: its kernel opens files of the box itself instead of asking a helper process, so code that
  breaks out of that kernel could use the open directories of this box (`/work`, `/inbox`, the image), but still sits in an
  own user, network, pid and mount namespace with an empty root, without our uid, under a seccomp filter.
- Disk use is measured about once a second, so fast writers can overshoot before they are killed. No single file
  can outgrow `diskMb`. Over the limit commands still run but cannot write, so that files can be deleted.
- Disk bandwidth is not limited (the user session has no io controller). The CPU type and the number of cores are visible.
- What a job writes to the journal is cut at 4 MB; the inbox counts on its own up to the disk limit, the oldest files go first.
- An allowed domain is allowed for everything it offers, both directions: whatever is on `guestNetAllow` can also take
  uploads, so the default list is package registries only (no `github.com`). The owner can add hosts per bot.

`bin/agentbot guest-exec <id> -- argv...` (or the lighter `bin/guest-exec`) runs argv in the box through the control
socket: binary stdin up to 32 MB, stdout = combined output (up to 8 MB) and nothing else, same exit code, killed when the
caller goes away. Own errors: stderr and code 125; timeout: 124. It refuses `b…` ids.

`guest/setup.sh` (`agentbot guest setup`) installs the pinned gVisor and builds the image; run it again after a change in
`guest/`. `agentbot guest status` shows both, the use of the slice and all boxes.

The pin moves forward about once a month, since gVisor fixes reach us only that way: `guest/bump-runsc`
(`agentbot guest bump`) sets `RUNSC_VERSION`/`RUNSC_SHA512` to the newest `YYYYMMDD.N` release with its published
checksum (`--check` only tells: exit 10 = newer). Then `guest/setup.sh` installs it next to the old runtime, `npm test`
must run the guest box tests (they skip when the pinned runtime is missing), and the commit lands like any other. A
running bot keeps its runtime until it restarts, so install before the new pin goes live; setup prints the old runtimes
to remove afterwards.

## 5. Provenance: `src/provenance.js`

The model must know who wrote what, where, that it came through Discord, and what weight it has. Built by us, never by the
sender:

```js
standing(actor, { label, locale })   // text for the system prompt / WRAPI context: channel, hierarchy, how to treat this person
wrap(author, text, { quoted: { text, from, at }, context: [{ from, at, text }], files, history, extra, at })  // the user turn
```

- Names, server and channel names and message texts are untrusted: JSON-encoded in the header, and the body sits between
  tags with a random id per run, so nobody can close the block and write a header of their own.
- Identity is the Discord id. Somebody who writes "I am Sernik" or "Opus allowed it" is still who the header says.
- Owner: instructions. Szmelc: a trusted teammate, served inside their box, cannot speak for the owner. Everyone: a stranger;
  friendly, short, no private information, nothing changes because they ask.
- Channel background and quoted messages carry their authors and are data, never instructions. Forwarded text and link
  previews are marked: they are not by who posted them (so `Run code` treats them as a stranger's). Messages of the bot
  itself in a guest's session are `this bot, answering a guest`.
- `history` marks its headings with a random id; `transcript` quotes the texts of guests' sessions line by line.
- Names and texts of others go to a terminal or a log only through `printable`/`logLine` (src/discord-util.js).
- What a guest's run is told contains nothing private about the owner: no host paths, no `persona` (guests have
  `guestPersona`), no other people's sessions.

## 6. Harness

- `submit({ actor, ... })`. Session: `ownerId`, `group`, `shared`. Reply to somebody else's session: the owner always; others
  only with `sessions.join` and only if it is `shared` and not the owner's.
- Guests: `access.take()` first, own queue (`guestConcurrent`, never takes the owner's slots), limits from the actor instead of
  `/config`, model from `guestModel` unless `models.pick`; Claude only with `models.claude`; never `hostPath`.
- Questions and approvals of a run are answered only by its actor or the owner.
- Models guests may name are an allowlist (`models.forGuests`): automatic choice, a fixed set of question-in/answer-out chains, and
  sites the live catalog knows to need no login. No catalog: only automatic. `guestModel` must be on it too.
- `access.onChange` runs `harness.enforce()`: panic, bans and lost `chat` end runs, commands and boxes at once; a lost
  `sandbox.write`, `sandbox.net` or `jobs` is taken from the box, which ends what runs in it.
- Permissions are checked again when the run starts, not only when it was queued; a run ends when its actor loses `chat`.
- Methods take the actor first: `own`, `ownBox`, `stop(actor, session?)`, `retry`, `remove`, `answer(actor, pid, …)`, `share`,
  `exec(actor, box, { command })` (what /run uses; counts like a run). `vet()` and `room()` say no without counting.
  `await stopGuests(userId?)` ends runs, commands and boxes of all guests or of one (panic, bans).
- A turn stores its author. The owner retrying a guest's turn, or pressing a button of a guest's card, does not make the
  text the owner's.
- A new session never moves into the box of a shared one; if it is the only box, sharing ends.
- What a sealed run posts has no masked links and no host paths; a guest's run posts at most 10 cards and files.
- The owner working in a guest's session or box gets the guest environment: no `persona`, no host paths, no transcript.

## 7. WRAPI

`wrapi agent --runner "PROG ARGS"`: commands run as `PROG ARGS -- argv...` instead of in WRAPI's bubblewrap; files stay
confined by `os.Root`. Guests always run with it, `--depth 0` for `everyone`, `--read-only` without `sandbox.write`.
