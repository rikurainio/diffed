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
let port = 4455, launch = true, dir = '.', mcpMode = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === 'mcp' && !i) { mcpMode = true; continue; }
  if (argv[i] === '--port' || argv[i] === '-p') port = +argv[++i];
  else if (argv[i] === '--no-open') launch = false;
  else if (argv[i] === '--help' || argv[i] === '-h') {
    console.log('usage: diffed [path] [--port 4455] [--no-open]\n       diffed mcp [path]    MCP server for AI agents, on stdin/stdout');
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

const V = 9; // bumped with the page, so a stale server can be told apart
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
  // Lines added and removed per changed file, for the little bars in the changes list. Binary files have none.
  const stats = {};
  if (base) {
    const ns = z(await git(root, ['diff', '--numstat', '--no-renames', '-z', base, '--']).catch(() => Buffer.alloc(0)));
    for (const l of ns) { const m = /^(\d+)\t(\d+)\t(.*)$/s.exec(l); if (m) stats[m[3]] = [+m[1], +m[2]]; }
  }
  await Promise.all(untracked.slice(0, 300).map(async f => {
    const b = await fsp.readFile(path.join(root, f)).catch(() => null);
    if (!b || isBinary(b)) return;
    let n = b.length && b[b.length - 1] !== 10 ? 1 : 0;
    for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) n++;
    stats[f] = [n, 0];
  }));
  // A fingerprint of each changed file's diff (the base commit and the file's content), so the page can
  // forget a file was reviewed once it changes.
  const bsha = base ? await git(root, ['rev-parse', base]).then(b => b.toString().trim(), () => base) : '';
  const ver = {}, here = Object.keys(status).filter(f => status[f] !== 'D');
  for (const f in status) if (status[f] === 'D') ver[f] = bsha.slice(0, 12) + ':gone';
  for (let i = 0; i < here.length; i += 500) {
    const chunk = here.slice(i, i + 500);
    const out = await git(root, ['hash-object', '--', ...chunk]).then(b => b.toString().trim().split('\n'), () => []);
    chunk.forEach((f, j) => { ver[f] = bsha.slice(0, 12) + ':' + (out[j] || '?').slice(0, 12); });
  }
  return { v: V, root, branch, upstream, ahead: counts[0], behind: counts[1], stash, bad, files, status, dirty: Object.keys(dirty), web, ver, stats };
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

// Open browser tabs, so an agent (see `diffed mcp`) can see what the user is looking at and show them things.
// Each tab reports its view; a message for a repo goes to the tab of that repo used most recently.
const tabs = new Map(); // id -> { root, res, view }
const pending = new Map(); // root -> message waiting for a tab that is still opening
const latest = root => [...tabs.values()].filter(t => !root || t.root === root).sort((a, b) => (b.view?.at || 0) - (a.view?.at || 0))[0];
const send = (res, m) => res.write(`event: show\ndata: ${JSON.stringify(m)}\n\n`);
function showInTab(root, m) {
  const t = latest(root);
  if (t) { send(t.res, m); return { ok: true, tab: true }; }
  pending.set(root, { m, at: Date.now() });
  openBrowser(`http://localhost:${port}/?r=${encodeURIComponent(root)}`);
  return { ok: true, tab: false };
}
function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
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
    if (url.pathname === '/api/ping') return json(res, 200, { app: 'diffed', v: V });
    if (url.pathname === '/api/view' && req.method === 'GET') {
      const t = latest(await repoOf(q.get('r')) || (q.get('r') ? '-' : ''));
      return json(res, 200, t ? { root: t.root, ...t.view } : { none: true });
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
      const id = q.get('id'), stop = watch(root, res);
      if (id) tabs.set(id, { root, res, view: tabs.get(id)?.view || null });
      const p = pending.get(root);
      if (p) { pending.delete(root); if (Date.now() - p.at < 60000) send(res, p.m); }
      return void req.on('close', () => { stop(); if (tabs.get(id)?.res === res) tabs.delete(id); });
    }
    if (url.pathname === '/api/view' && req.method === 'POST') {
      if (req.headers['x-diffed'] !== '1') return json(res, 403, { error: 'forbidden' });
      const t = tabs.get(q.get('id'));
      if (t && t.root === root) t.view = { ...JSON.parse((await body(req, 1 << 20)).toString()), at: Date.now() };
      return json(res, 200, { ok: !!t });
    }
    if (url.pathname === '/api/show') {
      if (req.method !== 'POST' || req.headers['x-diffed'] !== '1') return json(res, 403, { error: 'forbidden' });
      const m = JSON.parse((await body(req, 1 << 20)).toString() || '{}');
      if (m.path && !await locate(root, m.path)) return json(res, 400, { error: 'bad path' });
      return json(res, 200, showInTab(root, m));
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

function serve() {
server.on('error', e => {
  if (e.code === 'EADDRINUSE' && port < 4500) server.listen(++port, '127.0.0.1');
  else { console.error('diffed: ' + e.message); process.exit(1); }
});
server.on('listening', () => {
  const url = `http://localhost:${port}`;
  console.log(`diffed  ${home || '(no repo)'}\n        ${url}`);
  if (launch) openBrowser(url);
});
server.listen(port, '127.0.0.1');
}
if (mcpMode) mcp(); else serve();


// ---- `diffed mcp`: a Model Context Protocol server on stdin/stdout, so an AI agent can work alongside the user.
// It talks to the diffed already running on this machine (starting one when needed) to see and steer the open tab.
function mcp() {
  const TOOLS = [
    { name: 'show', description: "Show the user something in diffed, their git diff viewer: open a file, scroll to a line or range, pick the edit / diff / split view, compare against a branch or commit, and leave a short note at the top. Opens diffed in the browser when it isn't open yet. Use it to point the user at code you are talking about or have just changed.",
      inputSchema: { type: 'object', properties: {
        path: { type: 'string', description: 'File to open, relative to the repository root.' },
        line: { type: 'integer', minimum: 1, description: 'Line to show (1-based, in the current version of the file).' },
        end_line: { type: 'integer', minimum: 1, description: 'Last line of a range to select.' },
        view: { type: 'string', enum: ['edit', 'diff', 'split'], description: 'edit: the file; diff: only the changes; split: both side by side.' },
        base: { type: 'string', description: 'Branch, tag or commit to compare against (like a pull request: from where the branch forked off). HEAD shows uncommitted changes.' },
        message: { type: 'string', description: 'A short note shown to the user for a few seconds, e.g. "here is the bug".' },
        repo: { type: 'string', description: 'Path inside the repository. Defaults to the one diffed mcp was started in.' },
      } } },
    { name: 'view', description: "What the user is looking at in diffed right now: the repository, open file, cursor line, selected text, view mode, the branch or commit they compare against, and whether the file has edits they haven't saved yet. Use it when the user says 'this', 'here' or 'the selected code'.",
      inputSchema: { type: 'object', properties: { repo: { type: 'string', description: 'Only look at tabs of this repository. Default: whichever tab the user used last.' } } } },
    { name: 'changes', description: "The changed files the user sees in diffed, compared against the same base as their open tab (or the given one), with the branch and how far it is ahead of or behind its upstream. Set patch to also get the unified diff.",
      inputSchema: { type: 'object', properties: {
        base: { type: 'string', description: "Branch, tag or commit to compare against. Default: what the user's tab compares against, else HEAD." },
        patch: { type: 'boolean', description: 'Include the unified diff of tracked files.' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Limit the patch to these files.' },
        repo: { type: 'string', description: 'Path inside the repository. Defaults to the one diffed mcp was started in.' },
      } } },
  ];

  let url = null;
  const call = (u, o = {}) => fetch(url + u, { ...o, headers: { 'x-diffed': '1', ...o.headers }, signal: AbortSignal.timeout(o.timeout || 5000) }).then(r => r.json());
  async function find() {
    const ports = Array.from({ length: 46 }, (_, i) => 4455 + i);
    const ok = await Promise.all(ports.map(p => fetch(`http://localhost:${p}/api/ping`, { signal: AbortSignal.timeout(400) })
      .then(r => r.json()).then(j => j.app === 'diffed' && j.v === V, () => false)));
    const i = ok.indexOf(true);
    return url = i < 0 ? null : `http://localhost:${ports[i]}`;
  }
  async function server(start) {
    if (url && await call('/api/ping').then(() => true, () => false)) return url;
    if (await find() || !start) return url;
    spawn(process.execPath, [fileURLToPath(import.meta.url), '--no-open', ...(home ? [home] : [])], { stdio: 'ignore', detached: true, cwd: home || os.homedir() }).unref();
    for (let i = 0; i < 40 && !url; i++) { await new Promise(r => setTimeout(r, 150)); await find(); }
    if (!url) throw new Error('could not start diffed');
    return url;
  }
  async function repo(p) {
    const root = p ? await repoOf(path.resolve(p)) : home;
    if (!root) throw new Error(p ? `${p} is not inside a git repository` : 'diffed mcp was not started inside a git repository: pass repo');
    return root;
  }

  const tools = {
    async show(a) {
      const root = await repo(a.repo);
      if (a.path && !await locate(root, a.path)) throw new Error('path must be inside the repository');
      await server(true);
      const m = { path: a.path, line: a.line, end: a.end_line, view: a.view, base: a.base, message: a.message };
      const j = await call('/api/show?r=' + encodeURIComponent(root), { method: 'POST', body: JSON.stringify(m) });
      if (j.error) throw new Error(j.error);
      return j.tab ? `shown in the user's diffed tab (${url})` : `opened diffed in the browser at ${url}; it will show this as soon as it loads`;
    },
    async view(a) {
      const root = a.repo ? await repo(a.repo) : '';
      if (!await server(false)) return 'diffed is not running, so the user is not looking at anything in it.';
      const v = await call('/api/view' + (root ? '?r=' + encodeURIComponent(root) : ''));
      if (v.none) return `no diffed tab is open${root ? ' for ' + root : ''}.`;
      const out = [`repository: ${v.root}`, `branch: ${v.branch || '(detached)'}, comparing against ${v.base}`, `view: ${v.view}`];
      if (v.path) out.push(`file: ${v.path}${v.unsaved ? ' (has unsaved edits in diffed, so the file on disk differs)' : ''}`, `cursor: line ${v.line}`);
      else out.push('no file open');
      if (v.sel) out.push(`selected (lines ${v.sel.from}-${v.sel.to}):`, '```', v.sel.text, '```');
      out.push(`last active ${Math.round((Date.now() - v.at) / 1000)}s ago${v.focused ? '' : ', tab not focused'}`);
      return out.join('\n');
    },
    async changes(a) {
      const root = await repo(a.repo);
      let want = a.base;
      if (!want && await server(false)) want = (await call('/api/view?r=' + encodeURIComponent(root)).catch(() => ({}))).base;
      const s = await state(root, want || 'HEAD'), { base } = await resolveBase(root, want || 'HEAD');
      const names = { M: 'modified', A: 'added', D: 'deleted', '?': 'untracked', T: 'type changed' };
      const files = Object.keys(s.status).sort();
      const out = [`repository: ${root}`, `branch: ${s.branch || '(detached)'}${s.upstream ? `, ${s.ahead} ahead / ${s.behind} behind ${s.upstream}` : ''}`,
        `compared against: ${want || 'HEAD'}${s.bad ? ' (unknown ref, used HEAD)' : ''}`, '',
        files.length ? files.map(f => `${names[s.status[f]] || s.status[f]}\t${f}`).join('\n') : 'no changes'];
      if (a.patch && base && files.length) {
        const rels = [];
        for (const p of a.paths || []) if (await locate(root, p)) rels.push(p);
        const d = (await git(root, ['diff', '--no-color', '--no-ext-diff', base, '--', ...rels])).toString();
        out.push('', d.length > 200000 ? d.slice(0, 200000) + '\n… (cut off: ask for fewer paths)' : d || '(no changes in tracked files)');
      }
      return out.join('\n');
    },
  };

  const write = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  async function handle(m) {
    const { id, method, params = {} } = m;
    if (method === 'initialize') return write({ id, result: {
      protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'diffed', version: '0.1.0' },
      instructions: "diffed is the user's local git diff viewer, open in their browser. Use view to see what they are looking at, show to point them at code, changes for what differs from their compare target." } });
    if (method === 'tools/list') return write({ id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      const f = tools[params.name];
      if (!f) return write({ id, error: { code: -32602, message: 'unknown tool ' + params.name } });
      try { return write({ id, result: { content: [{ type: 'text', text: await f(params.arguments || {}) }] } }); }
      catch (e) { return write({ id, result: { isError: true, content: [{ type: 'text', text: String(e.message || e) }] } }); }
    }
    if (method === 'ping') return write({ id, result: {} });
    if (id != null) write({ id, error: { code: -32601, message: 'method not found: ' + method } });
  }
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => {
    buf += c;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!l) continue;
      let m; try { m = JSON.parse(l); } catch { write({ id: null, error: { code: -32700, message: 'parse error' } }); continue; }
      handle(m).catch(e => m.id != null && write({ id: m.id, error: { code: -32603, message: String(e.message || e) } }));
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
