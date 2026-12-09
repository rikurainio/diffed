#!/usr/bin/env node
// diffed — a tiny local git diff viewer and editor. Zero dependencies.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
let port = 4455, launch = true, dir = '.';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--port' || argv[i] === '-p') port = +argv[++i];
  else if (argv[i] === '--no-open') launch = false;
  else if (argv[i] === '--help' || argv[i] === '-h') {
    console.log('usage: diffed [path] [--port 4455] [--no-open]');
    process.exit(0);
  } else dir = argv[i];
}

// The repo to open when the page is loaded without one. Every request names its repo, so tabs are independent.
let home = null;
try {
  home = fs.realpathSync(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim());
} catch { /* not in a repo: the page starts on the repo picker */ }

// Resolve any path to the root of the git repository containing it (cached), or null.
const repos = new Map();
function repoOf(p) {
  if (!p || !path.isAbsolute(p)) return Promise.resolve(null);
  if (!repos.has(p)) repos.set(p, new Promise(res =>
    execFile('git', ['rev-parse', '--show-toplevel'], { cwd: p }, (e, out) => {
      if (e) { repos.delete(p); return res(null); }
      try { res(fs.realpathSync(out.toString().trim())); } catch { res(null); }
    })));
  return repos.get(p);
}

const V = 7; // bumped with the page, so a stale server can be told apart
const MAX = 4 << 20; // largest file we open as text
const git = (root, args) => new Promise((res, rej) =>
  execFile('git', ['--no-optional-locks', ...args], { cwd: root, maxBuffer: 1 << 28, encoding: 'buffer' }, (e, out) => e ? rej(e) : res(out)));
const z = buf => buf.toString().split('\0').filter(Boolean);
const isCommit = (root, ref) => !ref.startsWith('-') && git(root, ['rev-parse', '--verify', '--quiet', ref + '^{commit}']).then(() => true, () => false);
const isBinary = buf => buf.length > MAX || buf.subarray(0, 8000).includes(0);

// Resolve the ref to diff against. Falls back to HEAD; null when the repo has no commits.
// Like a pull request, another branch is compared from where this one forked off it (the merge base),
// so commits that landed on that branch since do not show up as changes here.
async function resolveBase(root, want) {
  if (want && want !== 'HEAD' && await isCommit(root, want)) {
    const mb = await git(root, ['merge-base', want, 'HEAD']).then(b => b.toString().trim(), () => '');
    return { base: mb || want, bad: false };
  }
  return { base: await isCommit(root, 'HEAD') ? 'HEAD' : null, bad: !!want && want !== 'HEAD' };
}

// The browser address of a remote: git@host:owner/repo.git and friends become https://host/owner/repo.
function webURL(remote) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/.exec(remote);
  return m && !remote.startsWith('/') ? `https://${m[1]}/${m[2]}` : '';
}

async function state(root, want) {
  const [{ base, bad }, all, untracked, branch, upstream, counts, stash, web] = await Promise.all([
    resolveBase(root, want),
    git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).then(z),
    git(root, ['ls-files', '-z', '--others', '--exclude-standard']).then(z),
    git(root, ['branch', '--show-current']).then(b => b.toString().trim(), () => ''),
    git(root, ['rev-parse', '--abbrev-ref', '@{upstream}']).then(b => b.toString().trim(), () => ''),
    git(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']).then(b => b.toString().trim().split(/\s+/).map(Number), () => [0, 0]),
    git(root, ['rev-list', '--walk-reflogs', '--count', 'refs/stash']).then(b => +b.toString() || 0, () => 0),
    git(root, ['remote', 'get-url', 'origin']).then(b => webURL(b.toString().trim()), () => ''),
  ]);
  const status = {};
  if (base) {
    const d = z(await git(root, ['diff', '--name-status', '--no-renames', '-z', base, '--']));
    for (let i = 0; i < d.length; i += 2) status[d[i + 1]] = d[i][0];
  } else for (const f of all) status[f] = 'A';
  for (const f of untracked) status[f] = '?';
  // What a commit would pick up: always relative to HEAD, whatever the page is comparing against.
  let dirty = status;
  if (base && base !== 'HEAD') {
    dirty = {};
    const d = z(await git(root, ['diff', '--name-status', '--no-renames', '-z', 'HEAD', '--']));
    for (let i = 0; i < d.length; i += 2) dirty[d[i + 1]] = d[i][0];
    for (const f of untracked) dirty[f] = '?';
  }
  const files = [...new Set(all)].filter(f => status[f] !== 'D').sort();
  return { v: V, root, branch, upstream, ahead: counts[0], behind: counts[1], stash, bad, files, status, dirty: Object.keys(dirty), web };
}

// Map a repo-relative path to an absolute one, refusing anything outside the repo or inside .git.
async function locate(root, rel) {
  if (!rel || rel.includes('\0')) return null;
  const abs = path.resolve(root, rel);
  if (!abs.startsWith(root + path.sep)) return null;
  const r = path.relative(root, abs);
  if (r === '.git' || r.startsWith('.git' + path.sep)) return null;
  try {
    const parent = await fsp.realpath(path.dirname(abs));
    if (parent !== root && !parent.startsWith(root + path.sep)) return null;
  } catch { /* parent missing: fine for reads of deleted files */ }
  return abs;
}

async function readFile(root, rel, want) {
  const abs = await locate(root, rel);
  if (!abs) return null;
  const { base } = await resolveBase(root, want);
  const [disk, head] = await Promise.all([
    fsp.readFile(abs).catch(() => null),
    base ? git(root, ['show', `${base}:${rel}`]).catch(() => null) : null,
  ]);
  if ((disk && isBinary(disk)) || (head && isBinary(head))) return { text: null, head: null, binary: true };
  return { text: disk && disk.toString(), head: head && head.toString(), binary: false };
}

function body(req, limit = 16 << 20) {
  return new Promise((res, rej) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { rej(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => res(Buffer.concat(chunks)));
    req.on('error', rej);
  });
}

// Directory completion for the repo picker: subdirectories of the typed path, flagged when they are repos.
async function dirs(input) {
  let p = input || '~/';
  if (p === '~' || p.startsWith('~/')) p = os.homedir() + p.slice(1);
  if (!path.isAbsolute(p)) return { dir: '', items: [] };
  const i = p.lastIndexOf('/'), dir = p.slice(0, i + 1), pre = p.slice(i + 1).toLowerCase();
  const items = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const low = e.name.toLowerCase();
    if (!low.startsWith(pre) || (low.startsWith('.') && !pre.startsWith('.'))) continue;
    if (!e.isDirectory() && !(e.isSymbolicLink() && fs.statSync(dir + e.name, { throwIfNoEntry: false })?.isDirectory())) continue;
    items.push({ name: e.name, git: fs.existsSync(dir + e.name + '/.git') });
    if (items.length === 200) break;
  }
  return { dir, items: items.sort((a, b) => a.name.localeCompare(b.name)) };
}

// Branches and recent commits for the pickers, most recent first.
async function refs(root) {
  const fmt = '%(refname)%09%(committerdate:relative)%09%(upstream:track,nobracket)';
  const [heads, log] = await Promise.all([
    git(root, ['for-each-ref', '--sort=-committerdate', '--format=' + fmt, 'refs/heads', 'refs/remotes']).then(b => b.toString(), () => ''),
    git(root, ['log', '-n', '50', '--format=%h%x09%cr%x09%s']).then(b => b.toString(), () => ''),
  ]);
  const rows = heads.split('\n').filter(Boolean).map(l => l.split('\t'));
  return {
    branches: rows.filter(r => r[0].startsWith('refs/heads/')).map(r => ({ name: r[0].slice(11), when: r[1], track: r[2] })),
    remotes: rows.filter(r => r[0].startsWith('refs/remotes/') && !r[0].endsWith('/HEAD')).map(r => ({ name: r[0].slice(13), when: r[1] })),
    commits: log.split('\n').filter(Boolean).map(l => { const [sha, when, ...rest] = l.split('\t'); return { sha, when, subject: rest.join('\t') }; }),
  };
}

// Text search across tracked and untracked files (ignored files stay out), case-insensitive, literal.
async function grep(root, query, dir) {
  if (!query || query.length < 2) return { hits: [] };
  if (dir && !await locate(root, dir)) return { hits: [] };
  const out = await new Promise(res => execFile('git', ['--no-optional-locks', 'grep', '-n', '-z', '-I', '-i', '-F', '--untracked', '--max-count', '20', '-e', query, '--', ...(dir ? [dir] : [])],
    { cwd: root, maxBuffer: 1 << 26, timeout: 8000, env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' } }, (e, o) => res(o || '')));
  const hits = [], low = query.toLowerCase();
  for (const l of out.split('\n')) {
    const [file, line, ...rest] = l.split('\0');
    if (!line) continue;
    if (hits.length === 200) return { hits, more: true };
    let text = rest.join('').trimStart();
    const at = text.toLowerCase().indexOf(low);
    if (at > 60) text = '…' + text.slice(at - 40); // keep the match in view on long lines
    hits.push({ path: file, line: +line, text: text.slice(0, 240) });
  }
  return { hits };
}

// Everything that changes the repository. Never prompts: a missing credential fails instead of hanging.
async function gitOp(root, op, { ref = '', message = '', paths = [] }) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' };
  if (op === 'autofetch') env.GIT_SSH_COMMAND ||= 'ssh -o BatchMode=yes';
  const run = args => new Promise(res => execFile('git', args, { cwd: root, timeout: 120000, maxBuffer: 1 << 26, env },
    (e, out, err) => res({ ok: !e, out: (err + out).split('\n').filter(l => l.trim() && !l.startsWith('hint:')).join('\n') })));
  const fail = out => ({ ok: false, out });
  // Run steps in order, stopping at the first failure.
  const seq = async (...steps) => { let r = { ok: true, out: '' }; for (const a of steps) { r = await run(a); if (!r.ok) break; } return r; };
  const target = async () => {
    const { branches, remotes } = await refs(root);
    if (branches.some(b => b.name === ref)) return ref;
    if (remotes.some(b => b.name === ref)) return ref.slice(ref.indexOf('/') + 1); // git creates the tracking branch
    return null;
  };
  const rels = [];
  for (const p of Array.isArray(paths) ? paths : []) { if (!await locate(root, p)) return fail('bad path'); rels.push(p); }

  switch (op) {
    case 'fetch': return run(['fetch', '--prune']);
    case 'autofetch': return (await run(['remote'])).out ? run(['fetch', '--prune', '--quiet']) : { ok: true, out: '' };
    case 'pull': return run(['pull', '--ff-only', '--no-rebase']); // only ever fast-forwards: never merges, rebases or leaves conflicts
    case 'push': {
      const branch = (await run(['branch', '--show-current'])).out;
      if (!branch) return fail('not on a branch');
      return (await run(['rev-parse', '--abbrev-ref', '@{upstream}'])).ok ? run(['push']) : run(['push', '--set-upstream', 'origin', branch]);
    }
    case 'checkout': { const t = await target(); return t ? run(['switch', t]) : fail('unknown branch'); }
    case 'stashswitch': {
      const t = await target();
      return t ? seq(['stash', 'push', '--include-untracked', '-m', 'diffed: before switching to ' + t], ['switch', t]) : fail('unknown branch');
    }
    case 'unstash': return run(['stash', 'pop']);
    case 'stash': return run(['stash', 'push', '--include-untracked', '-m', 'diffed']);
    case 'rename': {
      if (rels.length !== 2) return fail('bad path');
      const [from, to] = rels.map(r => path.join(root, r));
      if (await fsp.lstat(to).then(() => true, () => false)) return fail(rels[1] + ' already exists');
      await fsp.mkdir(path.dirname(to), { recursive: true });
      // Tracked files move with git so the history follows; anything else is just renamed.
      if ((await run(['ls-files', '--error-unmatch', '--', rels[0]])).ok) return run(['mv', '--', ...rels]);
      return fsp.rename(from, to).then(() => ({ ok: true, out: '' }), e => fail(e.message));
    }
    case 'remove': {
      for (const rel of rels) await fsp.rm(path.join(root, rel), { force: true });
      return rels.length ? { ok: true, out: '' } : fail('nothing to delete');
    }
    case 'create': return ref.startsWith('-') || !(await run(['check-ref-format', '--branch', ref])).ok ? fail('not a valid branch name') : run(['switch', '-c', ref]);
    case 'commit':
      if (!message.trim()) return fail('write a commit message first');
      if (!rels.length) return fail('nothing to commit');
      return seq(['add', '-A', '--', ...rels], ['commit', '-m', message.trim(), '--', ...rels]);
    case 'discard': {
      let r = fail('nothing to discard');
      for (const rel of rels) {
        if ((await run(['cat-file', '-e', 'HEAD:' + rel])).ok) r = await run(['checkout', 'HEAD', '--', rel]);
        else { r = await run(['rm', '-q', '-f', '--cached', '--ignore-unmatch', '--', rel]); await fsp.rm(path.join(root, rel), { force: true }); }
        if (!r.ok) break;
      }
      return r;
    }
  }
  return fail('unknown operation');
}

// Show the operating system's own folder dialog. Resolves to a path, '' when cancelled, or null when unavailable.
function chooseFolder() {
  const run = (cmd, args) => new Promise(res =>
    execFile(cmd, args, (e, out) => res(e ? (e.code === 'ENOENT' ? null : '') : out.toString().trim().replace(/(.)\/$/, '$1'))));
  if (process.platform === 'darwin') return run('osascript', ['-l', 'JavaScript', '-e',
    "const a = Application.currentApplication(); a.includeStandardAdditions = true; a.activate(); a.chooseFolder({ withPrompt: 'Open a repository' }).toString()"]);
  if (process.platform === 'linux') return run('zenity', ['--file-selection', '--directory', '--title=Open a repository']);
  return Promise.resolve(null);
}

// Hand a repo file or folder to another app. Only ever with fixed programs and paths inside the repo.
function reveal(root, what, abs, line) {
  const mac = process.platform === 'darwin';
  let dir = root;
  try { if (fs.statSync(abs).isDirectory()) dir = abs; } catch { /* gone: fall back to the repo */ }
  const [cmd, args] = {
    folder: [mac ? 'open' : 'xdg-open', [root]],
    file: mac ? ['open', ['-R', abs]] : ['xdg-open', [path.dirname(abs)]],
    code: ['code', [root, '-g', abs + (line ? ':' + line : '')]],
    terminal: mac ? ['open', ['-a', 'Terminal', dir]] : ['x-terminal-emulator', ['--working-directory=' + dir]],
  }[what] || [];
  if (!cmd) return Promise.resolve({ ok: false, out: 'unknown target' });
  return new Promise(res => {
    const p = spawn(cmd, args, { stdio: 'ignore', detached: true, cwd: root });
    p.on('error', e => res({ ok: false, out: e.code === 'ENOENT' ? `${cmd} was not found on this machine` : e.message }));
    p.on('spawn', () => { p.unref(); res({ ok: true, out: '' }); });
  });
}

// Live updates: one recursive watcher per open repo, debounced, fanned out over server-sent events.
const watched = new Map();
function watch(root, res) {
  let w = watched.get(root);
  if (!w) {
    watched.set(root, w = { clients: new Set(), timer: null, fs: null });
    try {
      w.fs = fs.watch(root, { recursive: true }, (_, name) => {
        if (!name) return;
        const f = name.split(path.sep).join('/');
        if (f.includes('node_modules/')) return;
        if (f.startsWith('.git/') && !/^\.git\/(HEAD|index|refs\/)/.test(f)) return;
        clearTimeout(w.timer);
        w.timer = setTimeout(() => { for (const c of w.clients) c.write('data: 1\n\n'); }, 120);
      }).on('error', () => {});
    } catch { /* no recursive watch on this platform: the UI still works, just without live refresh */ }
  }
  w.clients.add(res);
  return () => { w.clients.delete(res); if (!w.clients.size) { w.fs?.close(); clearTimeout(w.timer); watched.delete(root); } };
}

const json = (res, code, data) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
};

const server = http.createServer(async (req, res) => {
  try {
    // Only answer requests addressed to localhost, so other sites can't reach us via DNS rebinding.
    if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(req.headers.host || '')) return json(res, 403, { error: 'forbidden' });
    const url = new URL(req.url, 'http://localhost');
    const q = url.searchParams;
    if (url.pathname === '/') {
      if (!q.has('r') && home) { res.writeHead(302, { location: '/?r=' + encodeURIComponent(home) }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(await fsp.readFile(path.join(here, 'index.html')));
    }
    if (url.pathname === '/icon.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end(await fsp.readFile(path.join(here, 'assets/icon.svg')));
    }
    if (url.pathname === '/api/dirs') return json(res, 200, await dirs(q.get('path')));
    if (url.pathname === '/api/choose') {
      if (req.method !== 'POST' || req.headers['x-diffed'] !== '1') return json(res, 403, { error: 'forbidden' });
      const p = await chooseFolder();
      return json(res, 200, p == null ? { unsupported: true } : { path: p });
    }
    const root = await repoOf(q.get('r'));
    if (!root) return json(res, 404, { error: 'not a git repository' });
    if (url.pathname === '/api/grep') return json(res, 200, await grep(root, q.get('q'), q.get('dir')));
    if (url.pathname === '/api/refs') return json(res, 200, await refs(root));
    if (url.pathname === '/api/git') {
      if (req.method !== 'POST' || req.headers['x-diffed'] !== '1') return json(res, 403, { error: 'forbidden' });
      let args = {};
      try { args = JSON.parse((await body(req)).toString() || '{}'); } catch { /* no body */ }
      return json(res, 200, await gitOp(root, q.get('op'), args));
    }
    if (url.pathname === '/api/reveal') {
      if (req.method !== 'POST' || req.headers['x-diffed'] !== '1') return json(res, 403, { error: 'forbidden' });
      const what = q.get('what'), rel = q.get('path');
      const abs = rel ? await locate(root, rel) : root;
      if (!abs) return json(res, 400, { error: 'bad path' });
      return json(res, 200, await reveal(root, what, abs, +q.get('line') || 0));
    }
    if (url.pathname === '/api/state') return json(res, 200, await state(root, q.get('base')));
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('retry: 1000\n\n');
      return void req.on('close', watch(root, res));
    }
    if (url.pathname === '/api/file' && req.method === 'GET') {
      const f = await readFile(root, q.get('path'), q.get('base'));
      return f ? json(res, 200, f) : json(res, 400, { error: 'bad path' });
    }
    if (url.pathname === '/api/file' && req.method === 'PUT') {
      // The custom header forces a CORS preflight, which we never grant: only our own page can write.
      if (req.headers['x-diffed'] !== '1') return json(res, 403, { error: 'forbidden' });
      const abs = await locate(root, q.get('path'));
      if (!abs) return json(res, 400, { error: 'bad path' });
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, await body(req));
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: String(e.message || e) });
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE' && port < 4500) server.listen(++port, '127.0.0.1');
  else { console.error('diffed: ' + e.message); process.exit(1); }
});
server.on('listening', () => {
  const url = `http://localhost:${port}`;
  console.log(`diffed  ${home || '(no repo)'}\n        ${url}`);
  if (!launch) return;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
});
server.listen(port, '127.0.0.1');
