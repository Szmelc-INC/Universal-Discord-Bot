'use strict';
// The vocabulary of access control: what can be allowed (capabilities), what
// can be limited, and what the built-in groups get when no rule says otherwise.
// Data only; src/access.js decides.

const cap = (en, pl, extra = {}) => ({ en, pl, ...extra });

// locked:    owner only, whatever the rules say. Not grantable.
// sensitive: grantable, but only by naming it; a "*" rule never allows it, but denies it.
const CAPS = {
  chat: cap('Talk to the bot', 'Rozmowa z botem'),
  dm: cap('Use the bot in direct messages', 'Używanie bota w prywatnych wiadomościach'),
  files: cap('Attach files', 'Dołączanie plików'),
  'sandbox.write': cap('Keep files in an own sandbox', 'Zapisywanie plików we własnym sandboxie'),
  'sandbox.net': cap('Network in the sandbox (allowed domains only)', 'Sieć w sandboxie (tylko dozwolone domeny)'),
  run: cap('Run code directly (/run)', 'Bezpośrednie uruchamianie kodu (/run)'),
  jobs: cap('Background jobs in the sandbox', 'Zadania w tle w sandboxie'),
  'models.pick': cap('Choose the web model', 'Wybór modelu webowego'),
  'models.crew': cap('Crews of several AIs (council, debate, research)', 'Ekipy kilku AI (council, debate, research)'),
  'models.claude': cap('Claude models (cost the owner\'s Claude usage)', 'Modele Claude (zużywają limit właściciela)', { sensitive: true }),
  'channel.read': cap('Let the bot read recent channel messages (summaries, context)', 'Czytanie ostatnich wiadomości kanału przez bota (streszczenia, kontekst)'),
  'sessions.join': cap('Continue shared sessions of others', 'Kontynuowanie udostępnionych sesji innych osób'),
  tools: cap('Text tools (/translate, /tldr, message menu)', 'Narzędzia tekstowe (/translate, /tldr, menu wiadomości)'),
  docs: cap('Search the offline docs', 'Szukanie w dokumentacji offline'),
  status: cap('Short status of the bots', 'Krótki status botów'),

  owner: cap('Everything not listed here', 'Wszystko, czego tu nie ma', { locked: true }),
  host: cap('Host directories and host sandboxes', 'Katalogi i sandboxy na hoście', { locked: true }),
  config: cap('Settings', 'Ustawienia', { locked: true }),
  access: cap('Groups, rules, bans', 'Grupy, reguły, bany', { locked: true }),
  manage: cap('Server management', 'Zarządzanie serwerem', { locked: true }),
  sztab: cap('SZTAB bridge', 'Most do SZTAB', { locked: true }),
};

const int = (min, max, en, pl) => ({ min, max, en, pl });
const LIMITS = {
  runsPerHour: int(0, 1000, 'Runs per hour', 'Przebiegi na godzinę'),
  runsPerDay: int(0, 10000, 'Runs per day', 'Przebiegi na dobę'),
  concurrent: int(1, 6, 'Runs at the same time', 'Przebiegi naraz'),
  promptChars: int(50, 40000, 'Longest message', 'Najdłuższa wiadomość'),
  filesMb: int(0, 25, 'Attachments per message (MB)', 'Załączniki na wiadomość (MB)'),
  runTimeoutMin: int(1, 60, 'Time limit per run (min)', 'Limit czasu przebiegu (min)'),
  steps: int(1, 200, 'Agent steps per run', 'Kroki agenta na przebieg'),
  execTimeoutSec: int(1, 600, 'Time limit per command (s)', 'Limit czasu komendy (s)'),
  memoryMb: int(64, 8192, 'Sandbox memory (MB)', 'Pamięć sandboxa (MB)'),
  cpuPct: int(10, 800, 'Sandbox CPU (100 = one core)', 'CPU sandboxa (100 = jeden rdzeń)'),
  tasksMax: int(16, 2048, 'Processes in the sandbox', 'Procesy w sandboxie'),
  diskMb: int(1, 10240, 'Sandbox disk (MB)', 'Dysk sandboxa (MB)'),
  boxes: int(1, 50, 'Sandboxes', 'Sandboxy'),
  keepDays: int(1, 365, 'Delete unused sandboxes and sessions after (days)', 'Usuwaj nieużywane sandboxy i sesje po (dni)'),
};

// Built-in groups. "owner" is config.ownerId and nobody else; it is not a group
// anyone can be put in. Everyone not assigned to a group is in "everyone".
// caps: bot name -> list of allowed capabilities; a bot that is not named: none.
const GROUPS = {
  szmelc: {
    rank: 50, label: 'Szmelc',
    caps: { agents: ['chat', 'dm', 'files', 'sandbox.write', 'sandbox.net', 'run', 'jobs', 'models.pick', 'models.crew', 'channel.read', 'sessions.join', 'tools', 'docs', 'status'] },
    limits: {
      runsPerHour: 30, runsPerDay: 150, concurrent: 2, promptChars: 8000, filesMb: 25, runTimeoutMin: 15, steps: 40, execTimeoutSec: 120,
      memoryMb: 1024, cpuPct: 100, tasksMax: 256, diskMb: 1024, boxes: 5, keepDays: 30,
    },
  },
  everyone: {
    rank: 0, label: 'Everyone',
    caps: { agents: ['chat', 'docs'] },
    limits: {
      runsPerHour: 4, runsPerDay: 15, concurrent: 1, promptChars: 1200, filesMb: 0, runTimeoutMin: 4, steps: 8, execTimeoutSec: 20,
      memoryMb: 256, cpuPct: 50, tasksMax: 64, diskMb: 32, boxes: 1, keepDays: 1,
    },
  },
};

const OWNER_RANK = 100;
const isCap = c => Object.hasOwn(CAPS, c);

module.exports = { CAPS, LIMITS, GROUPS, OWNER_RANK, isCap };
