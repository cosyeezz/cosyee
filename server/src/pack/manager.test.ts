import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPackAdapter } from './adapter.js';
import { commandName, type PackDef, PackManager } from './manager.js';
import type { DepContext, DepInstaller, DepState } from './types.js';

// 快照下载与语言运行时由别处实现，这里全部用替身
const world = vi.hoisted(() => ({
  /** 记录发生过的安装动作，按顺序 */
  actions: [] as string[],
  /** path → 最新提交 */
  commits: new Map<string, { sha: string; date: string }>(),
  failCommits: new Set<string>(),
  failDownloads: new Set<string>(),
  downloads: [] as Array<Record<string, unknown>>,
  /** prefix → 快照里的文件 */
  files: new Map<string, Record<string, string>>(),
  deps: new Map<string, { installed: boolean; version: string | null; system?: boolean }>(),
  pip: new Set<string>(),
  npm: new Set<string>(),
  pkgName: (spec: string) => spec.replace(/[[<>=@].*$/, ''),
}));

vi.mock('../components/githubSnapshot.js', async () => {
  const nfs = await import('node:fs');
  const npath = await import('node:path');
  return {
    async latestCommitForPath(o: { path: string }) {
      const c = world.commits.get(o.path);
      if (!c || world.failCommits.has(o.path)) throw new Error(`查不到 ${o.path}`);
      return { sha: c.sha, short: c.sha.slice(0, 7), date: c.date };
    },
    async downloadSnapshot(o: { dest: string; version: string; prefix: string }) {
      world.downloads.push(o);
      if (world.failDownloads.has(o.prefix)) throw new Error('下载失败（HTTP 500）');
      // 与真实实现一样：整体换掉 dest
      nfs.rmSync(o.dest, { recursive: true, force: true });
      nfs.mkdirSync(o.dest, { recursive: true });
      for (const [rel, text] of Object.entries(world.files.get(o.prefix) ?? {})) {
        const file = npath.join(o.dest, rel);
        nfs.mkdirSync(npath.dirname(file), { recursive: true });
        nfs.writeFileSync(file, text);
      }
      nfs.writeFileSync(npath.join(o.dest, '.version'), o.version + '\n');
      world.actions.push(`snapshot:${o.prefix}`);
      return { files: 1 };
    },
    readSnapshotVersion(dest: string) {
      try {
        return nfs.readFileSync(npath.join(dest, '.version'), 'utf8').trim() || null;
      } catch {
        return null;
      }
    },
  };
});

vi.mock('./deps/runtime.js', async () => {
  const npath = await import('node:path');
  const runtimeDep = (id: string) => ({
    id,
    name: id,
    managed: () => true,
    detect: () => ({ ...(world.deps.get(id) ?? { installed: false, version: null }) }),
    async install() {
      world.actions.push(`dep:${id}`);
      world.deps.set(id, { installed: true, version: '1.0.0' });
    },
    binDirs: () => [],
  });
  return {
    uvDep: runtimeDep('uv'),
    pythonDep: runtimeDep('python'),
    nodeDep: runtimeDep('node'),
    async pipInstall(_ctx: unknown, pkgs: string[]) {
      world.actions.push(`pip:${pkgs.join(',')}`);
      for (const p of pkgs) world.pip.add(world.pkgName(p));
    },
    pipInstalled: (_root: string, p: string) => world.pip.has(world.pkgName(p)),
    async npmInstall(_ctx: unknown, pkgs: string[]) {
      world.actions.push(`npm:${pkgs.join(',')}`);
      for (const p of pkgs) world.npm.add(world.pkgName(p));
    },
    npmInstalled: (_root: string, p: string) => world.npm.has(world.pkgName(p)),
    runtimeEnv(root: string, platform: string, base: NodeJS.ProcessEnv) {
      const env: NodeJS.ProcessEnv = { ...base };
      env.PATH = [npath.join(root, 'bin'), env.PATH].filter(Boolean).join(platform === 'win32' ? ';' : ':');
      env.VIRTUAL_ENV = npath.join(root, 'venv');
      delete env.PYTHONHOME;
      return env;
    },
  };
});

const { uvDep, pythonDep, nodeDep } = await import('./deps/runtime.js');

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

interface FakeDepOptions {
  latest?: string | (() => Promise<string>);
  managed?: boolean;
  binDirs?: (root: string) => string[];
  pathLast?: boolean;
  env?: Record<string, string>;
  install?: (ctx: DepContext) => Promise<void>;
}

function fakeDep(id: string, o: FakeDepOptions = {}): DepInstaller {
  const latest = o.latest;
  return {
    id,
    name: id.toUpperCase(),
    managed: () => o.managed ?? true,
    detect: (): DepState => ({ ...(world.deps.get(id) ?? { installed: false, version: null }) }),
    async install(ctx) {
      world.actions.push(`dep:${id}`);
      if (o.install) return o.install(ctx);
      if (o.managed === false) throw new Error(`请用系统包管理器安装 ${id}`);
      const version = typeof latest === 'string' ? latest : '1.0.0';
      world.deps.set(id, { installed: true, version });
    },
    ...(latest !== undefined ? { latest: async () => (typeof latest === 'string' ? latest : latest()) } : {}),
    binDirs: (root) => o.binDirs?.(root) ?? [],
    ...(o.pathLast ? { pathLast: true } : {}),
    ...(o.env ? { env: () => o.env! } : {}),
  };
}

let tmp: string;
let managers: PackManager[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pack-'));
  managers = [];
  world.actions.length = 0;
  world.downloads.length = 0;
  world.files.clear();
  world.failCommits.clear();
  world.failDownloads.clear();
  world.deps.clear();
  world.pip.clear();
  world.npm.clear();
  world.commits.clear();
  world.commits.set('skills/docx', { sha: SHA_A, date: '2026-03-01T10:00:00Z' });
  world.commits.set('skills/xlsx', { sha: SHA_B, date: '2026-05-20T23:00:00Z' });
});
afterEach(() => {
  for (const m of managers) m.dispose();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeDef(over: Partial<PackDef> = {}): PackDef {
  return {
    id: 'offices',
    name: '办公',
    skills: [
      { id: 'docx', name: 'Word', repo: 'o/r', dir: 'skills/docx', pip: ['python-docx'], npm: ['docx'] },
      { id: 'xlsx', name: 'Excel', repo: 'o/r', dir: 'skills/xlsx', ref: 'v2', required: ['SKILL.md', 'a.py'], deps: ['office'] },
    ],
    deps: [uvDep, pythonDep, nodeDep, fakeDep('rtk', { latest: '2.0.0' }), fakeDep('office', { managed: false })],
    tools: [
      { id: 'rtk', name: 'rtk', deps: ['rtk'], defaultEnabled: true },
      { id: 'md', name: '转 Markdown', pip: ['markitdown[all]'], defaultEnabled: false },
    ],
    baseDeps: ['rtk'],
    commands: { soffice: { deps: ['office'] }, markitdown: { deps: ['python'], pip: ['markitdown[all]'] } },
    ...over,
  };
}

function make(
  over: Partial<PackDef> = {},
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; now?: () => number; cliPath?: () => string; onToolChange?: (id: string) => void } = {},
) {
  const m = new PackManager({
    def: makeDef(over),
    root: () => path.join(tmp, 'data', 'offices'),
    packsDir: () => path.join(tmp, 'plugin', 'packs', 'offices'),
    platform: opts.platform ?? 'linux',
    arch: 'x64',
    env: opts.env ?? { PATH: '/usr/bin' },
    now: opts.now ?? (() => 1_000),
    ...(opts.cliPath ? { cliPath: opts.cliPath } : {}),
    ...(opts.onToolChange ? { onToolChange: opts.onToolChange } : {}),
  });
  managers.push(m);
  return m;
}

const part = (m: PackManager, kind: string, id: string) => m.status().parts.find((p) => p.kind === kind && p.id === id)!;

async function finish(m: PackManager, id: string) {
  const job = await m.wait(id, 5_000);
  expect(job?.state).not.toBe('running');
  return job!;
}

/** 让依赖安装停住，直到调用 release */
function gate() {
  let release!: () => void;
  const opened = new Promise<void>((r) => (release = r));
  return { opened, release };
}

describe('status', () => {
  it('空目录：未安装，部件按子 skill、工具、依赖排列；状态文件损坏也不抛错', () => {
    fs.mkdirSync(path.join(tmp, 'data', 'offices'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'data', 'offices', 'state.json'), '{坏的');
    const m = make();
    const s = m.status();
    expect(s).toMatchObject({ installed: false, version: null, latest: null, updateAvailable: false, checkedAt: null, job: null });
    expect(s.parts.map((p) => `${p.kind}:${p.id}`)).toEqual([
      'skill:docx', 'skill:xlsx', 'tool:rtk', 'tool:md', 'dep:uv', 'dep:python', 'dep:node', 'dep:rtk', 'dep:office',
    ]);
    expect(part(m, 'tool', 'rtk')).toMatchObject({ enabled: true, installed: false, job: null });
    expect(part(m, 'tool', 'md').enabled).toBe(false);
    expect(part(m, 'dep', 'office').note).toContain('系统包管理器');
    expect(part(m, 'dep', 'rtk').note).toBeUndefined();
  });

  it('系统自带的依赖标记 system，且不提示更新', async () => {
    world.deps.set('rtk', { installed: true, version: '0.1.0', system: true });
    const m = make();
    fs.mkdirSync(path.join(tmp, 'data', 'offices'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'data', 'offices', 'state.json'), JSON.stringify({ deps: { rtk: { latest: '2.0.0' } } }));
    expect(part(m, 'dep', 'rtk')).toMatchObject({ system: true, updateAvailable: false, latest: '2.0.0' });
  });
});

describe('组件级安装 / 更新', () => {
  it('下载全部子 skill（按提交 sha 钉版本）并安装 baseDeps', async () => {
    const m = make();
    await m.update();
    expect(world.actions).toEqual(['snapshot:skills/docx', 'snapshot:skills/xlsx', 'dep:rtk']);
    expect(world.downloads[0]).toMatchObject({
      repo: 'o/r', ref: SHA_A, version: SHA_A, prefix: 'skills/docx', required: ['SKILL.md'],
      dest: path.join(tmp, 'plugin', 'packs', 'offices', 'docx'),
    });
    expect(world.downloads[1]).toMatchObject({ required: ['SKILL.md', 'a.py'] });
    const s = m.status();
    expect(s).toMatchObject({ installed: true, version: '2026.05.20', latest: '2026.05.20', updateAvailable: false, job: null });
    expect(part(m, 'skill', 'docx')).toMatchObject({ installed: true, version: 'aaaaaaa', latest: 'aaaaaaa' });
    expect(part(m, 'skill', 'docx').note).toContain('依赖未装齐');
    const state = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'offices', 'state.json'), 'utf8'));
    expect(state.skills.docx).toEqual({ sha: SHA_A, date: '2026-03-01T10:00:00Z', latestSha: SHA_A, latestDate: '2026-03-01T10:00:00Z' });
    expect(state.deps.rtk).toEqual({ latest: '2.0.0' });
    expect(m.log(0).lines).toContain('完成');
    // 新实例读到同样的结果
    expect(make().status().version).toBe('2026.05.20');
  });

  it('check 记下最新版；update 只更新过期的子 skill 和有新版的托管依赖', async () => {
    let rtkLatest = '2.0.0';
    const deps = [fakeDep('rtk', { latest: async () => rtkLatest }), fakeDep('office', { managed: false })];
    const m = make({ deps }, { now: () => 5_000 });
    await m.update();
    world.actions.length = 0;
    world.commits.set('skills/docx', { sha: SHA_C, date: '2026-07-04T00:00:00Z' });
    rtkLatest = '2.1.0';
    await m.check();
    expect(m.status()).toMatchObject({ updateAvailable: true, version: '2026.05.20', latest: '2026.07.04', checkedAt: 5_000 });
    expect(part(m, 'skill', 'docx')).toMatchObject({ updateAvailable: true, version: 'aaaaaaa', latest: 'ccccccc' });
    expect(part(m, 'skill', 'xlsx').updateAvailable).toBe(false);
    expect(part(m, 'dep', 'rtk')).toMatchObject({ updateAvailable: true, latest: '2.1.0' });
    await m.update();
    expect(world.actions).toEqual(['snapshot:skills/docx', 'dep:rtk']);
    // 装完以装上的版本为准，不再提示更新
    expect(m.status()).toMatchObject({ updateAvailable: false, version: '2026.07.04' });
  });

  it('check 部分失败：成功的照样写下，最后汇总抛错', async () => {
    world.failCommits.add('skills/docx');
    world.deps.set('rtk', { installed: true, version: '1.0.0' });
    const m = make();
    await expect(m.check()).rejects.toThrow('Word：查不到 skills/docx');
    expect(m.status().checkedAt).toBe(1_000);
    expect(part(m, 'skill', 'xlsx').latest).toBe('bbbbbbb');
    expect(part(m, 'dep', 'rtk')).toMatchObject({ latest: '2.0.0', updateAvailable: true });
  });

  it('一项失败不影响其它项，任务记为失败', async () => {
    world.failDownloads.add('skills/docx');
    const m = make();
    await expect(m.update()).rejects.toThrow('Word：下载失败');
    expect(world.actions).toEqual(['snapshot:skills/xlsx', 'dep:rtk']);
    expect(m.status().job).toMatchObject({ kind: 'install', state: 'failed' });
    expect(m.status().installed).toBe(false);
    world.failDownloads.clear();
    await m.update();
    expect(m.status()).toMatchObject({ installed: true, job: null });
  });

  it('同一时刻只有一个组件级任务', async () => {
    const m = make();
    const a = m.update();
    const b = m.update();
    expect(b).toBe(a);
    expect(m.status().job).toEqual({ kind: 'install', state: 'running', error: null });
    await a;
    expect(world.actions.filter((x) => x === 'dep:rtk')).toHaveLength(1);
  });
});

describe('子 skill 改写', () => {
  const FILES = {
    'SKILL.md': '# Word\n运行 npx ctx7@latest docs\n',
    'references/deep/NOTES.MD': 'npx ctx7@latest library\n',
    'scripts/run.py': 'print("npx ctx7@latest")\n',
  };
  const packsRoot = () => path.join(tmp, 'plugin', 'packs', 'offices');
  const dest = () => path.join(packsRoot(), 'docx');
  const read = (rel: string) => fs.readFileSync(path.join(dest(), rel), 'utf8');
  type Transform = NonNullable<PackDef['skills'][number]['transform']>;
  const only = (transform: Transform): Partial<PackDef> => ({
    skills: [{ id: 'docx', name: 'Word', repo: 'o/r', dir: 'skills/docx', transform }],
    baseDeps: [],
  });
  const rewrite: Transform = (_rel, text, ctx) => text.replaceAll('npx ctx7@latest', `${ctx.cli} run ctx7`);

  it('换到正式目录之前改写每个 .md，其它文件不动', async () => {
    world.files.set('skills/docx', FILES);
    const seen: Array<[string, boolean]> = [];
    const m = make(
      only((rel, text, ctx) => {
        // 改写时正式目录还不存在
        seen.push([rel, fs.existsSync(dest())]);
        return rewrite(rel, text, ctx);
      }),
      { cliPath: () => '/opt/p/bin/cosyee-offices' },
    );
    await m.update();
    expect(seen.sort()).toEqual([
      ['SKILL.md', false],
      ['references/deep/NOTES.MD', false],
    ]);
    expect(read('SKILL.md')).toBe('# Word\n运行 node "/opt/p/bin/cosyee-offices.mjs" run ctx7 docs\n');
    expect(read('references/deep/NOTES.MD')).toBe('node "/opt/p/bin/cosyee-offices.mjs" run ctx7 library\n');
    expect(read('scripts/run.py')).toBe(FILES['scripts/run.py']);
    expect(read('.version').trim()).toBe(SHA_A);
    expect(part(m, 'skill', 'docx')).toMatchObject({ installed: true, version: 'aaaaaaa' });
    expect(fs.readdirSync(packsRoot())).toEqual(['docx']);
  });

  it('改写抛错：旧快照原样保留，不留暂存目录；修好后能更新', async () => {
    world.files.set('skills/docx', FILES);
    let broken = false;
    const m = make(
      only((rel, text, ctx) => {
        if (broken && rel === 'references/deep/NOTES.MD') throw new Error('找不到要剔除的段落');
        return rewrite(rel, text, ctx);
      }),
      { cliPath: () => '/cli' },
    );
    await finish(m, m.install('docx').id);
    const before = read('SKILL.md');

    world.commits.set('skills/docx', { sha: SHA_C, date: '2026-07-04T00:00:00Z' });
    world.files.set('skills/docx', { ...FILES, 'SKILL.md': '新版 npx ctx7@latest\n' });
    await m.check();
    broken = true;
    await expect(m.update()).rejects.toThrow('改写 references/deep/NOTES.MD 失败：找不到要剔除的段落');
    expect(read('SKILL.md')).toBe(before);
    expect(read('.version').trim()).toBe(SHA_A);
    expect(part(m, 'skill', 'docx')).toMatchObject({ version: 'aaaaaaa', updateAvailable: true });
    expect(fs.readdirSync(packsRoot())).toEqual(['docx']);

    broken = false;
    await m.update();
    expect(read('SKILL.md')).toBe('新版 node "/cli.mjs" run ctx7\n');
    expect(read('.version').trim()).toBe(SHA_C);
    expect(fs.readdirSync(packsRoot())).toEqual(['docx']);
  });

  it('首次下载时改写失败：正式目录不出现', async () => {
    world.files.set('skills/docx', FILES);
    const m = make(
      only(() => {
        throw new Error('坏了');
      }),
    );
    const job = await finish(m, m.install('docx').id);
    expect(job.state).toBe('error');
    expect(job.error).toMatch(/^改写 .+ 失败：坏了$/);
    expect(part(m, 'skill', 'docx').installed).toBe(false);
    expect(fs.readdirSync(packsRoot())).toEqual([]);
  });

  it('没给 cliPath 时按插件目录布局推出包装脚本路径', async () => {
    world.files.set('skills/docx', { 'SKILL.md': 'x' });
    const m = make(only((_rel, _text, ctx) => ctx.cli));
    await m.update();
    expect(read('SKILL.md')).toBe(`node "${tmp.replace(/\\/g, '/')}/plugin/bin/cosyee-offices.mjs"`);
  });

  it('Windows 上 ctx.cli 换成正斜杠', async () => {
    world.files.set('skills/docx', { 'SKILL.md': 'x' });
    const m = make(only((_rel, _text, ctx) => ctx.cli), { platform: 'win32', cliPath: () => 'C:\\a b\\bin\\cosyee-offices' });
    await m.update();
    expect(read('SKILL.md')).toBe('node "C:/a b/bin/cosyee-offices.mjs"');
  });

  it('rev 变化时即使 sha 没变也视为可更新，并在 update / install 时重新下载应用新改写', async () => {
    world.files.set('skills/docx', { 'SKILL.md': 'v0' });
    const m1 = make({
      skills: [{ id: 'docx', name: 'Word', repo: 'o/r', dir: 'skills/docx', rev: 1, transform: (_r, t) => `${t}:r1` }],
      baseDeps: [],
    });
    await m1.update();
    expect(read('SKILL.md')).toBe('v0:r1');
    expect(part(m1, 'skill', 'docx').updateAvailable).toBe(false);

    // 同一 sha，但 rev 升到 2：状态显示可更新，update 会重新下载并应用新改写
    world.actions.length = 0;
    const m2 = make({
      skills: [{ id: 'docx', name: 'Word', repo: 'o/r', dir: 'skills/docx', rev: 2, transform: (_r, t) => `${t}:r2` }],
      baseDeps: [],
    });
    expect(part(m2, 'skill', 'docx').updateAvailable).toBe(true);
    expect(m2.status().updateAvailable).toBe(true);
    await m2.update();
    expect(world.actions).toEqual(['snapshot:skills/docx']);
    expect(read('SKILL.md')).toBe('v0:r2');
    expect(part(m2, 'skill', 'docx').updateAvailable).toBe(false);

    // rev 升到 3：单独 install 该子 skill 也会重新下载
    world.actions.length = 0;
    const m3 = make({
      skills: [{ id: 'docx', name: 'Word', repo: 'o/r', dir: 'skills/docx', rev: 3, transform: (_r, t) => `${t}:r3` }],
      baseDeps: [],
    });
    expect(part(m3, 'skill', 'docx').updateAvailable).toBe(true);
    await finish(m3, m3.install('docx').id);
    expect(world.actions).toEqual(['snapshot:skills/docx']);
    expect(read('SKILL.md')).toBe('v0:r3');
    expect(part(m3, 'skill', 'docx').updateAvailable).toBe(false);
  });
});

describe('部件任务', () => {
  it('装子 skill：补下载快照，按 uv → python → pip、node → npm 的顺序装', async () => {
    const m = make();
    const job = m.install('docx');
    expect(job).toMatchObject({ target: 'docx', state: 'running', error: null, startedAt: 1_000 });
    expect(part(m, 'skill', 'docx').job).toEqual({ kind: 'install', state: 'running', error: null });
    expect(m.install('docx').id).toBe(job.id);
    expect((await finish(m, job.id)).state).toBe('done');
    expect(world.actions).toEqual(['snapshot:skills/docx', 'dep:uv', 'dep:python', 'pip:python-docx', 'dep:node', 'npm:docx']);
    expect(part(m, 'skill', 'docx')).toMatchObject({ installed: true, job: null });
    expect(part(m, 'skill', 'docx').note).toBeUndefined();
    expect(m.job(job.id)?.state).toBe('done');
    // 已经装齐：再装一次什么都不做
    world.actions.length = 0;
    await finish(m, m.install('docx').id);
    expect(world.actions).toEqual([]);
  });

  it('系统 Node 可用时不装托管 Node', async () => {
    world.deps.set('node', { installed: true, version: '22.0.0', system: true });
    const m = make();
    await finish(m, m.install('docx').id);
    expect(world.actions).not.toContain('dep:node');
    expect(world.actions).toContain('npm:docx');
  });

  it('def.deps 没列语言运行时也能装 pip 包', async () => {
    const m = make({ deps: [] , baseDeps: []});
    expect((await finish(m, m.install('md').id)).state).toBe('done');
    expect(world.actions).toEqual(['dep:uv', 'dep:python', 'pip:markitdown[all]']);
    expect(m.toolInstalled('md')).toBe(true);
  });

  it('并发任务共用同一个依赖安装，依赖部件显示进行中', async () => {
    const g = gate();
    const slow = fakeDep('slow', {
      install: async () => {
        await g.opened;
        world.deps.set('slow', { installed: true, version: '1' });
      },
    });
    const m = make({
      deps: [slow],
      tools: [
        { id: 'one', name: '一', deps: ['slow'], defaultEnabled: true },
        { id: 'two', name: '二', deps: ['slow'], defaultEnabled: true },
      ],
    });
    const a = m.install('one');
    const b = m.install('two');
    expect((await m.wait(a.id, 20))?.state).toBe('running');
    expect(part(m, 'dep', 'slow').job).toMatchObject({ state: 'running' });
    g.release();
    await finish(m, a.id);
    await finish(m, b.id);
    expect(world.actions).toEqual(['dep:slow']);
    expect(part(m, 'dep', 'slow').job).toBeNull();
  });

  it('依赖部件有新版时 install 会更新（同名工具也一样）', async () => {
    world.deps.set('rtk', { installed: true, version: '1.0.0' });
    const m = make();
    await m.check().catch(() => {});
    expect(part(m, 'dep', 'rtk').updateAvailable).toBe(true);
    const job = m.install('rtk');
    expect(part(m, 'dep', 'rtk').job).toMatchObject({ kind: 'update', state: 'running' });
    await finish(m, job.id);
    expect(part(m, 'dep', 'rtk')).toMatchObject({ version: '2.0.0', updateAvailable: false, job: null });
  });

  it('失败体现在部件 job 上，装成功后清掉；未知目标 404', async () => {
    const m = make();
    const job = m.install('office');
    expect(await finish(m, job.id)).toMatchObject({ state: 'error', error: '请用系统包管理器安装 office' });
    expect(part(m, 'dep', 'office').job).toEqual({ kind: 'install', state: 'failed', error: '请用系统包管理器安装 office' });
    // 用户自己装好后，组件级更新会清掉旧的失败记录
    world.deps.set('office', { installed: true, version: '7', system: true });
    await m.update();
    expect(part(m, 'dep', 'office').job).toBeNull();
    expect(() => m.install('nope')).toThrow('未知的安装目标');
    expect(m.job('nope')).toBeNull();
    expect(await m.wait('nope', 10)).toBeNull();
  });

  it('任务进度行去掉安装器的来源前缀', async () => {
    const chatty = fakeDep('chatty', {
      install: async (ctx) => {
        ctx.log('[cosyee] 下载中');
      },
    });
    const m = make({ deps: [chatty] });
    const job = m.install('chatty');
    await finish(m, job.id);
    expect(m.jobDetail(job.id)).toBe('下载中');
  });

  it('dispose 中止进行中的任务', async () => {
    const hang = fakeDep('hang', {
      install: (ctx) => new Promise<void>((_r, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('已取消')))),
    });
    const m = make({ deps: [hang] });
    const job = m.install('hang');
    await m.wait(job.id, 20);
    m.dispose();
    expect(await finish(m, job.id)).toMatchObject({ state: 'error', error: '已取消' });
    await expect(m.update()).rejects.toThrow('已取消');
  });
});

describe('prepare', () => {
  it('命令名去掉可执行扩展名并转小写；带路径的不处理', () => {
    expect(commandName('SOffice.EXE')).toBe('soffice');
    expect(commandName('python3.12')).toBe('python3.12');
    expect(commandName('/usr/bin/soffice')).toBeNull();
    expect(commandName('C:\\x\\soffice.exe')).toBeNull();
  });

  it('命中 commands 且缺东西时发起任务，装齐后返回 null', async () => {
    const m = make();
    const job = m.prepare('MarkItDown.exe')!;
    expect(job).toMatchObject({ target: 'cmd:markitdown', state: 'running' });
    expect(m.prepare('markitdown')?.id).toBe(job.id);
    await finish(m, job.id);
    expect(world.actions).toEqual(['dep:uv', 'dep:python', 'pip:markitdown[all]']);
    expect(m.prepare('markitdown')).toBeNull();
  });

  it('命令名就是依赖 id 时按依赖安装；无关命令返回 null', async () => {
    const m = make();
    const job = m.prepare('rtk')!;
    expect(job.target).toBe('rtk');
    await finish(m, job.id);
    expect(m.prepare('rtk')).toBeNull();
    expect(m.prepare('ls')).toBeNull();
    expect(m.prepare('constructor')).toBeNull();
    // 没发起任务的缺失依赖：装不了时把提示带回来
    expect(await finish(m, m.prepare('soffice')!.id)).toMatchObject({ state: 'error' });
  });

  it('依赖还在装时即使探测已经通过也继续等', async () => {
    const g = gate();
    const half = fakeDep('half', {
      install: async () => {
        world.deps.set('half', { installed: true, version: '1' });
        await g.opened;
      },
    });
    const m = make({ deps: [half] });
    const job = m.prepare('half')!;
    await m.wait(job.id, 20);
    expect(m.prepare('half')?.id).toBe(job.id);
    g.release();
    await finish(m, job.id);
    expect(m.prepare('half')).toBeNull();
  });

  it('工具关闭时拒绝运行它对应的命令', () => {
    const m = make({
      tools: [{ id: 'context7', name: '文档检索', npm: ['ctx7'], defaultEnabled: true, commands: ['ctx7'] }],
      commands: { ctx7: { npm: ['ctx7'] } },
    });
    m.setToolEnabled('context7', false);
    expect(() => m.prepare('ctx7')).toThrow('工具「文档检索」已在组件面板关闭');
    expect(() => m.prepare('CTX7.cmd')).toThrow('工具「文档检索」已在组件面板关闭');
    m.setToolEnabled('context7', true);
    expect(m.prepare('ctx7')).not.toBeNull();
  });
});

describe('运行环境、工具开关与诊断', () => {
  it('runEnv 只返回有变化的键；只加存在的依赖目录；pathLast 目录拼在原 PATH 之后；去掉的变量给空串', () => {
    const present = path.join(tmp, 'present');
    const tail = path.join(tmp, 'libreoffice-program');
    fs.mkdirSync(present);
    fs.mkdirSync(tail);
    const dep = fakeDep('x', { binDirs: () => [present, path.join(tmp, 'absent')], env: { X_HOME: '/x' } });
    const lo = fakeDep('lo', { binDirs: () => [tail], pathLast: true });
    const m = make({ deps: [lo, dep] }, { env: { PATH: '/usr/bin', KEEP: '1', PYTHONHOME: '/py' } });
    const root = path.join(tmp, 'data', 'offices');
    expect(m.runEnv()).toEqual({
      PATH: [present, path.join(root, 'bin'), '/usr/bin', tail].join(':'),
      VIRTUAL_ENV: path.join(root, 'venv'),
      X_HOME: '/x',
      PYTHONHOME: '',
      PYTHONUTF8: '1',
      NO_COLOR: '1',
    });
  });

  it('服务进程已经带着 PYTHONUTF8 / NO_COLOR 时 runEnv 照样给出', () => {
    const m = make({ deps: [] }, { env: { PATH: '/usr/bin', PYTHONUTF8: '1', NO_COLOR: '1' } });
    expect(m.runEnv()).toMatchObject({ PYTHONUTF8: '1', NO_COLOR: '1' });
  });

  it('PackDef.env 合并进 runEnv() 与依赖安装环境', async () => {
    let seen: NodeJS.ProcessEnv = {};
    const spy = fakeDep('spy', {
      install: async (ctx) => {
        seen = ctx.env;
      },
    });
    const m = make(
      {
        deps: [spy],
        env: (root) => ({ MINERU_MODEL_SOURCE: 'modelscope', MINERU_HOME: path.join(root, 'mineru') }),
      },
      { env: { PATH: '/usr/bin', MINERU_MODEL_SOURCE: 'modelscope' } },
    );
    const root = path.join(tmp, 'data', 'offices');
    expect(m.runEnv()).toMatchObject({
      MINERU_MODEL_SOURCE: 'modelscope',
      MINERU_HOME: path.join(root, 'mineru'),
    });
    await finish(m, m.install('spy').id);
    expect(seen.MINERU_MODEL_SOURCE).toBe('modelscope');
    expect(seen.MINERU_HOME).toBe(path.join(root, 'mineru'));
  });

  it('依赖安装的环境带 PYTHONUTF8 / NO_COLOR，不改服务进程的环境', async () => {
    let seen: NodeJS.ProcessEnv = {};
    const spy = fakeDep('spy', {
      install: async (ctx) => {
        seen = ctx.env;
      },
    });
    const base = { PATH: '/usr/bin', KEEP: '1', NO_COLOR: '0' };
    const m = make({ deps: [spy] }, { env: base });
    await finish(m, m.install('spy').id);
    expect({ ...seen }).toEqual({ PATH: '/usr/bin', KEEP: '1', PYTHONUTF8: '1', NO_COLOR: '1' });
    expect(base).toEqual({ PATH: '/usr/bin', KEEP: '1', NO_COLOR: '0' });
  });

  it('Windows 上安装环境读变量仍不分大小写', async () => {
    let seen: NodeJS.ProcessEnv = {};
    const spy = fakeDep('spy', {
      install: async (ctx) => {
        seen = ctx.env;
      },
    });
    const m = make({ deps: [spy] }, { platform: 'win32', env: { PROGRAMFILES: 'C:\\PF', Path: 'C:\\bin' } });
    await finish(m, m.install('spy').id);
    expect(seen.ProgramFiles).toBe('C:\\PF');
    expect(seen.PATH).toBe('C:\\bin');
    expect(seen.MISSING).toBeUndefined();
    // 展开或传给子进程时不多出别名
    expect(Object.keys({ ...seen }).sort()).toEqual(['NO_COLOR', 'PROGRAMFILES', 'PYTHONUTF8', 'Path']);
  });

  it('工具开关持久化；没有的工具 404', () => {
    const m = make();
    m.setToolEnabled('md', true);
    m.setToolEnabled('rtk', false);
    const again = make();
    expect(again.toolEnabled('md')).toBe(true);
    expect(again.toolEnabled('rtk')).toBe(false);
    expect(again.toolEnabled('nope')).toBe(false);
    expect(again.toolInstalled('nope')).toBe(false);
    expect(() => again.setToolEnabled('docx', true)).toThrow('没有这个工具');
  });

  it('工具档位：默认值、持久化、非法值丢弃、404/400、status/doctor/adapter 透传与 onToolChange', async () => {
    const changed: string[] = [];
    const levelTool = {
      id: 'caveman',
      name: '回复精简',
      defaultEnabled: false,
      levels: {
        options: [
          { id: 'lite', name: '精简' },
          { id: 'full', name: '极简' },
        ],
        default: 'lite',
      },
    };
    const tools = [
      { id: 'rtk', name: 'rtk', deps: ['rtk'], defaultEnabled: true, commands: ['rtk'] },
      levelTool,
    ];
    const m = make({ tools }, { onToolChange: (id) => changed.push(id) });

    // 默认值与无档位工具
    expect(m.toolLevel('caveman')).toBe('lite');
    expect(m.toolLevel('rtk')).toBeNull();
    expect(m.toolLevel('nope')).toBeNull();
    expect(m.toolInstalled('caveman')).toBe(true);
    expect(part(m, 'tool', 'caveman')).toMatchObject({
      enabled: false,
      installed: true,
      levels: [
        { id: 'lite', name: '精简' },
        { id: 'full', name: '极简' },
      ],
      level: 'lite',
    });
    expect(part(m, 'tool', 'rtk')).not.toHaveProperty('levels');
    expect(part(m, 'tool', 'rtk')).not.toHaveProperty('level');

    // 设置档位并持久化，同时触发 onToolChange
    m.setToolLevel('caveman', 'full');
    m.setToolEnabled('caveman', true);
    expect(changed).toEqual(['caveman', 'caveman']);
    const again = make({ tools });
    expect(again.toolLevel('caveman')).toBe('full');
    expect(part(again, 'tool', 'caveman').level).toBe('full');
    expect(again.doctor().tools).toContainEqual({
      id: 'caveman',
      name: '回复精简',
      enabled: true,
      installed: true,
      level: 'full',
    });

    // 工具不存在 404，工具无档位或档位不合法 400
    expect(() => again.setToolLevel('nope', 'lite')).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => again.setToolLevel('rtk', 'lite')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => again.setToolLevel('caveman', 'ultra')).toThrow(expect.objectContaining({ status: 400 }));

    // state.json 中非字符串或定义里不存在的档位值读取时丢弃，回退默认
    const statePath = path.join(tmp, 'data', 'offices', 'state.json');
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    raw.toolLevels = { caveman: 'invalid', rtk: 'lite', ghost: 'full', bad: 123 };
    fs.writeFileSync(statePath, JSON.stringify(raw, null, 2));
    const reloaded = make({ tools });
    expect(reloaded.toolLevel('caveman')).toBe('lite');

    // adapter 透传 setLevel
    const adapter = createPackAdapter(reloaded);
    await adapter.parts!.setLevel!('caveman', 'full');
    expect((await adapter.info()).parts!.find((p) => p.id === 'caveman')?.level).toBe('full');
    await expect(adapter.parts!.setLevel!('nope', 'lite')).rejects.toMatchObject({ status: 404 });
    await expect(adapter.parts!.setLevel!('caveman', 'bad')).rejects.toMatchObject({ status: 400 });
  });

  it('doctor 给出路径、版本、依赖与平台提示', async () => {
    const m = make();
    await m.update();
    const d = m.doctor();
    expect(d).toMatchObject({ pack: 'offices', platform: 'linux', arch: 'x64', installed: true });
    expect(d.skills[0]).toMatchObject({ id: 'docx', installed: true, version: 'aaaaaaa', depsReady: false });
    expect(d.skills[0]!.path.endsWith('docx')).toBe(true);
    expect(d.tools).toContainEqual({ id: 'rtk', name: 'rtk', enabled: true, installed: true });
    expect(d.deps.find((x) => x.id === 'office')).toMatchObject({ installed: false, managed: false });
    expect(d.hints).toEqual([expect.stringContaining('OFFICE')]);
  });
});

describe('组件适配器', () => {
  it('透传状态与部件操作', async () => {
    const m = make();
    const a = createPackAdapter(m);
    expect(a).toMatchObject({ id: 'offices', name: '办公', updatedBy: 'server', installable: true });
    expect(await a.info()).toMatchObject({ installed: false, custom: false, busy: 0, checkError: null, job: null });
    await a.parts!.setEnabled('md', true);
    expect((await a.info()).parts!.find((p) => p.id === 'md')?.enabled).toBe(true);
    await a.parts!.install('rtk');
    expect((await a.info()).parts!.find((p) => p.kind === 'tool' && p.id === 'rtk')?.job?.state).toBe('running');
    await expect(a.parts!.install('nope')).rejects.toMatchObject({ status: 404 });
    await expect(a.parts!.setEnabled('docx', true)).rejects.toMatchObject({ status: 404 });
    await a.update();
    expect((await a.info()).installed).toBe(true);
    expect(a.log(0).lines.length).toBeGreaterThan(0);
  });
});
