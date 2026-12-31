// node server/scripts/vm-compat.mjs — offline, no checkout or server startup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, stop } from 'esbuild';

const repo = path.resolve(import.meta.dirname, '../..');
const main = 'c40b03726acc07f26a5d955c42cd7fb0bef58d8e';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-compat-'));
const home = path.join(tmp, 'home');
const data = path.join(home, '.cosyee');
const cwd = path.join(home, 'host workspace');
const archive = path.join(tmp, 'main');

// Resolve both server and shared from the selected revision, never the workspace package link.
async function load(root, modules) {
  const outfile = path.join(tmp, root === repo ? 'writer.mjs' : 'reader.mjs');
  const contents = Object.entries(modules).map(([name, file]) =>
    `export { ${name} } from './server/src/${file}.ts';`).join('\n');
  await build({ stdin: { contents, resolveDir: root }, outfile, bundle: true, format: 'esm',
    platform: 'node', target: 'node22', nodePaths: [path.join(repo, 'node_modules')],
    alias: { '@cosyee/shared': path.join(root, 'shared/src/index.ts') } });
  return import(pathToFileURL(outfile).href);
}

function fingerprint() {
  return fs.readdirSync(home, { recursive: true }).sort().map(name => {
    const file = path.join(home, name);
    const st = fs.lstatSync(file);
    if (st.isDirectory()) return name;
    assert(st.isFile());
    return [name, createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  });
}

async function write() {
  const { StateStore, SessionStore, TranscriptStore, isolatedAccountsRoot } = await load(repo, {
    StateStore: 'workspaces', SessionStore: 'session/store', TranscriptStore: 'engine/kit/transcript',
    isolatedAccountsRoot: 'accounts/isolated',
  });
  const state = new StateStore();
  const samples = [];
  try {
    const sessions = new SessionStore({ state, enginesFile: path.join(data, 'session-engines.json') });
    for (const engine of ['codex', 'claude', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli']) {
      const family = engine === 'kirocli' ? 'claude' : engine;
      for (const location of ['host', 'vm-a', 'vm-b']) {
        const id = engine + location.replace('-', '');
        const host = location === 'host';
        const dir = path.join(host ? path.join(data, `${family}-accounts`) : isolatedAccountsRoot(engine), id);
        fs.mkdirSync(dir, { recursive: true });
        const account = { id, dir, label: `合成 ${id}`, createdAt: 1 };
        if (engine === 'pi') Object.assign(account, { provider: 'synthetic', authType: 'oauth' });
        state.accountDb.write([{ op: 'add', family, account, place: host ? 'host' : 'vm',
          ...(!host && { vmId: location }), ...(engine === 'kirocli' && { api: { kind: 'kiro' } }) }]);
        const row = state.accountDb.get({ family, id });
        assert.equal(row.place, host ? 'host' : 'vm');
        assert.equal(row.vmId, host ? undefined : location);
        const sid = randomUUID();
        const binding = { engine, accountId: id, ...(engine !== 'claude' && { nativeId: randomUUID() }) };
        sessions.bind(sid, binding);
        const transcript = new TranscriptStore(sid, cwd);
        const title = `标题 ${id}`;
        await transcript.user(`问题 ${id}`);
        await transcript.append({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `回答 ${id}` }] } });
        await transcript.title(title);
        samples.push({ family, account, sid, binding, title, file: transcript.file });
      }
    }
    await state.idle();
    return samples;
  } finally { state.closeAccounts(); }
}

async function read(samples) {
  const { StateStore, SessionEngines, Sessions } = await load(archive, {
    StateStore: 'workspaces', SessionEngines: 'engine/sessionEngines', Sessions: 'sessions',
  });
  const state = new StateStore();
  const sessions = new Sessions({ dot: () => null, isRunning: () => false });
  // main keeps module-level locate watchers. Close them before removing the watched Windows directories.
  const watch = fs.watch;
  const watchers = [];
  fs.watch = (...args) => {
    const watcher = watch(...args);
    watchers.push(watcher);
    return watcher;
  };
  try {
    const accounts = state.accountDb.snapshot().accounts.filter(a => a.id !== 'default');
    assert.equal(accounts.length, samples.length);
    const engines = new SessionEngines();
    const list = await sessions.list(cwd);
    assert.deepEqual(list.map(s => s.id).sort(), samples.map(s => s.sid).sort());
    for (const { family, account, sid, binding, title, file } of samples) {
      const { id, label, dir } = account;
      const row = accounts.find(a => a.id === id && a.family === family);
      assert.equal(row?.dir, dir);
      assert.equal(row.label, label);
      if (binding.engine === 'claude') {
        assert.equal(state.state.accounts.sessions[sid], id);
        assert.deepEqual(engines.get(sid), { engine: 'claude' });
      } else assert.deepEqual(engines.get(sid), binding);
      const summary = list.find(s => s.id === sid);
      assert.equal(summary.title, title);
      assert.equal(summary.cwd, cwd);
      assert.equal(await sessions.findCwd(sid), cwd);
      const raw = fs.readFileSync(file, 'utf8');
      assert(!raw.includes('/mnt/'));
      const rows = raw.trim().split('\n').map(line => JSON.parse(line));
      assert.deepEqual(rows.filter(r => r.message).map(r => r.cwd), [cwd, cwd]);
      const history = await sessions.history(sid, cwd);
      assert.deepEqual(history.filter(r => r.message).map(r => r.message), [
        { role: 'user', content: `问题 ${id}` },
        { role: 'assistant', content: [{ type: 'text', text: `回答 ${id}` }] },
      ]);
    }
  } finally {
    fs.watch = watch;
    for (const watcher of watchers) watcher.close();
    sessions.titles.close();
    state.closeAccounts();
  }
}

try {
  const tar = path.join(tmp, 'main.tar');
  fs.mkdirSync(archive);
  execFileSync('git', ['-C', repo, 'archive', '--output', tar, main, 'server/src', 'shared/src']);
  execFileSync('tar', ['-xf', '-'], { cwd: archive, input: fs.readFileSync(tar) });
  fs.mkdirSync(cwd, { recursive: true });
  for (const key of Object.keys(process.env)) {
    if (/^(COSYEE_|CLAUDE_|CODEX_|PI_|XDG_|AGY_)/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: home, USERPROFILE: home, COSYEE_HOME: data,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), APPDATA: home, LOCALAPPDATA: home });
  assert.equal(os.homedir(), home);
  const samples = await write();
  const before = fingerprint();
  try { await read(samples); } finally { assert.deepEqual(fingerprint(), before, 'main changed persistent data'); }
  console.log(`PASS ${process.platform} ${process.version} main=${main} accounts/bindings/list/titles/history/cwd=${samples.length} unchanged`);
} finally {
  await stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
