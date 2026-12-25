'use strict';
// Bot tokens: .env first (bots.<name>.tokenEnv), desktop keyring as fallback.
// A token only ever lives in this process' memory: never in config.json, logs,
// process.env or error messages.
const { execFileSync } = require('node:child_process');

function keyring(lookup) {
  let out;
  try {
    out = execFileSync('/usr/bin/secret-tool', ['lookup', ...lookup], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20000,
    });
  } catch (e) {
    // Never include stdout/stderr in the error: it could contain the secret.
    throw new Error(`secret-tool lookup failed (exit ${e.status ?? '?'})`);
  }
  const token = out.trim();
  if (!token) throw new Error('secret-tool lookup returned an empty token');
  return token;
}

// bot: { name, tokenEnv, tokenLookup }
function readToken(bot, env = {}, lookup = keyring) {
  const fromEnv = env[bot.tokenEnv];
  if (fromEnv) return fromEnv;
  try { return lookup(bot.tokenLookup); }
  catch (e) { throw new Error(`no token for bot "${bot.name}": ${bot.tokenEnv} is not set in .env and ${e.message}`); }
}

module.exports = { readToken };
