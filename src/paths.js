'use strict';
// Filesystem locations. Runtime state lives outside the repo.
// AGENTBOT_SOCKET / AGENTBOT_STATE / AGENTBOT_CONFIG override the defaults
// (tests use them so they never collide with a running bot).
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function runtimeDir() {
  const base = process.env.XDG_RUNTIME_DIR || path.join(os.tmpdir(), `agentbot-${process.getuid()}`);
  return path.join(base, 'agentbot');
}

function stateDir() {
  if (process.env.AGENTBOT_STATE) return process.env.AGENTBOT_STATE;
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'agentbot');
}

function socketPath() {
  return process.env.AGENTBOT_SOCKET || path.join(runtimeDir(), 'agentbot.sock');
}

module.exports = {
  ROOT,
  MODULES_DIR: process.env.AGENTBOT_MODULES || path.join(ROOT, 'modules'),
  CONFIG_FILE: process.env.AGENTBOT_CONFIG || path.join(ROOT, 'config.json'),
  ENV_FILE: process.env.AGENTBOT_ENV || path.join(ROOT, '.env'),
  DOCS_INDEX: path.join(ROOT, 'docs', 'generated', 'index.json'),
  TEMPLATE_FILE: path.join(ROOT, 'templates', 'module.js.tmpl'),
  runtimeDir,
  stateDir,
  socketPath,
  inboxFile: () => path.join(stateDir(), 'inbox.jsonl'),
  sessionsDir: () => path.join(stateDir(), 'sessions'),
  sandboxesDir: () => path.join(stateDir(), 'sandboxes'),
  settingsFile: () => path.join(stateDir(), 'settings.json'),
  pidFile: () => path.join(stateDir(), 'bot.pid'),
  logFile: () => path.join(stateDir(), 'bot.log'),
};
