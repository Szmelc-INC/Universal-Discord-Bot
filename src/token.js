'use strict';
// Reads the bot token from the desktop keyring at runtime. The token is never
// written to disk, env, config or logs; it only lives in this process' memory.
const { execFileSync } = require('node:child_process');

const DEFAULT_LOOKUP = ['service', 'szmelc-discord', 'bot', 'opus'];

function readToken(lookup = DEFAULT_LOOKUP) {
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

module.exports = { readToken, DEFAULT_LOOKUP };
