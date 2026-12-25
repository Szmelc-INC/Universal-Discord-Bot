'use strict';
// Host directories a session may work in. The owner names them, but the agent
// inside is not trusted, so some places are never handed out: the home
// directory itself, hidden directories (~/.ssh, ~/.config, ...), and anything
// that contains or lies in the bot's own files.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const inside = (dir, p) => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);
const overlap = (a, b) => inside(a, b) || inside(b, a);
const expand = p => String(p).trim().replace(/^~(?=\/|$)/, os.homedir());
const tilde = p => (inside(os.homedir(), p) ? `~${p.slice(os.homedir().length)}` : p);
const real = p => { try { return fs.realpathSync(p); } catch { return p; } };

// Same names WRAPI refuses to read. Sandboxes see these files empty.
const SECRETS = ['.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.kdbx', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', '.netrc', '.npmrc', '.pypirc', '.git-credentials', 'credentials', 'credentials.json'];
const NOT_SECRET = ['.env.example', '.env.sample'];

function createHostPaths({ roots, blocked }) {
  const home = real(os.homedir());
  const allowed = roots.map(r => real(expand(r)));
  const own = blocked.map(real);

  // Returns the canonical path, or throws with the reason.
  function resolve(input) {
    const p = expand(input);
    if (!path.isAbsolute(p)) throw new Error(`${input}: use an absolute path or ~/…`);
    let dir;
    try { dir = fs.realpathSync(p); } catch { throw new Error(`${input}: no such directory`); }
    const st = fs.statSync(dir);
    if (!st.isDirectory()) throw new Error(`${input}: not a directory`);
    if (st.uid !== process.getuid()) throw new Error(`${input}: not owned by you`);
    const root = allowed.filter(r => inside(r, dir)).sort((a, b) => b.length - a.length)[0];
    if (!root) throw new Error(`${input}: outside the allowed roots (config.json sandbox.hostRoots)`);
    if (inside(dir, home)) throw new Error(`${input}: the home directory itself is off limits`);
    if (path.relative(root, dir).split('/').some(c => c.startsWith('.') && c !== '')) throw new Error(`${input}: hidden directories are off limits`);
    if (own.some(o => overlap(o, dir))) throw new Error(`${input}: contains or belongs to the bot's own files`);
    return dir;
  }

  // Directory names for autocomplete; `recent` first when nothing is typed.
  function complete(typed, recent = [], limit = 25) {
    const out = [];
    const add = p => {
      if (out.length >= limit) return;
      let name = tilde(p);
      try { resolve(p); } catch {
        // Not allowed itself, but the way to directories that are.
        if (!own.some(o => o !== real(p) && inside(real(p), o))) return;
        name += '/';
      }
      if (!out.includes(name)) out.push(name);
    };
    if (!typed.trim()) recent.forEach(add);
    const p = expand(typed.trim() || '~/');
    const dir = p.endsWith('/') ? p : path.dirname(p);
    const part = p.endsWith('/') ? '' : path.basename(p).toLowerCase();
    if (!path.isAbsolute(dir) || !allowed.some(r => inside(r, real(dir)))) return out;
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    names.filter(e => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.') && e.name.toLowerCase().includes(part))
      .sort((a, b) => b.name.toLowerCase().startsWith(part) - a.name.toLowerCase().startsWith(part) || a.name.localeCompare(b.name))
      .slice(0, 100).forEach(e => add(path.join(dir, e.name)));
    return out;
  }

  return { resolve, complete };
}

module.exports = { createHostPaths, overlap, tilde, expand, SECRETS, NOT_SECRET };
