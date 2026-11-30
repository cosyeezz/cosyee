// gh 组件单测：位置解析、版本解析、资源名选择、custom 判定、检查 / 安装 / 更新。
// 使用临时目录与注入的 env / fetch / runCommand，不联网，也不依赖本机装没装 gh。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shq } from './browser/skill.js';
import { runComponentsCli, standaloneAdapters } from './components/cli.js';
import { createGhAdapter } from './components/gh.js';
import { ComponentUpdater } from './components/updater.js';
import { type CliCommandRunner, defaultRunCommand } from './delegate/cliCommon.js';
import { GH_RELEASE_API, GhEngine, ghAssetName, type GhEngineOptions, parseGhRelease, parseGhVersion } from './gh/engine.js';
import { GH_INSTALL_HINT, ghLoginHint, ghTerminalCommand, usableGhPath } from './gh/hints.js';
import { ghExeName, managedGhPath, resolveGh, type ResolveGhOptions } from './gh/locate.js';
import { defaultGetGhToken, ghCandidates, GitHubClient, sanitizeGitHubError } from './twofa/github.js';
import { ensureTwoFaPlugin } from './twofa/skill.js';

let home: string;
let root: string;
let sysDir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-gh-'));
  root = path.join(home, 'gh');
  sysDir = path.join(home, 'system bin');
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const sha256 = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/** 假的 gh 程序：文件内容是版本号，假的 runCommand 按内容回答 --version */
function putProgram(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
  return file;
}

const versionOutput = (v: string) => `gh version ${v} (2024-12-05)\nhttps://github.com/cli/cli/releases/tag/v${v}\n`;

type Call = { cmd: string; args: string[] };

/** tar：在 -C 目录里按平台的包结构放一个内容为 payload 的程序；--version：读程序内容当版本号 */
function makeRunner(platform: NodeJS.Platform, payload: () => string, calls: Call[] = []): CliCommandRunner {
  return async (cmd, args) => {
    calls.push({ cmd, args });
    if (args[0] === '--version') {
      const v = fs.readFileSync(cmd, 'utf8');
      return /^\d+\.\d+\.\d+$/.test(v)
        ? { code: 0, stdout: versionOutput(v), stderr: '' }
        : { code: 1, stdout: '', stderr: 'bad program' };
    }
    const out = args[args.indexOf('-C') + 1]!;
    const base = platform === 'win32' ? out : path.join(out, `gh_x_${platform}`);
    putProgram(path.join(base, 'bin', ghExeName(platform)), payload());
    return { code: 0, stdout: '', stderr: '' };
  };
}

interface FakeRelease {
  version: string;
  platform?: NodeJS.Platform;
  arch?: string;
  body?: string | Buffer;
  /** checksums.txt / digest 里写的摘要；默认按 body 计算 */
  sha?: string;
  /** 'digest'：资产自带摘要，不提供 checksums.txt */
  sums?: 'file' | 'digest' | 'none';
  assetUrl?: string;
}

function makeFetch(rel: { current: FakeRelease }, urls: string[] = [], agents: string[] = []): typeof globalThis.fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    agents.push(new Headers(init?.headers).get('user-agent') ?? '');
    const r = rel.current;
    const name = ghAssetName(r.version, r.platform ?? 'win32', r.arch ?? 'x64')!;
    const sumsName = `gh_${r.version}_checksums.txt`;
    const base = `https://github.com/cli/cli/releases/download/v${r.version}`;
    const body = r.body ?? r.version;
    const sha = r.sha ?? sha256(body);
    const assetUrl = r.assetUrl ?? `${base}/${name}`;
    const sums = r.sums ?? 'file';
    if (url === GH_RELEASE_API) {
      return new Response(JSON.stringify({
        tag_name: `v${r.version}`,
        assets: [
          { name, browser_download_url: assetUrl, size: body.length, ...(sums === 'digest' ? { digest: `sha256:${sha}` } : {}) },
          ...(sums === 'file' ? [{ name: sumsName, browser_download_url: `${base}/${sumsName}`, size: 100 }] : []),
        ],
      }));
    }
    if (url === `${base}/${sumsName}`) return new Response(`${'0'.repeat(64)}  other.deb\n${sha}  ${name}\n`);
    if (url === assetUrl) return new Response(typeof body === 'string' ? body : new Uint8Array(body));
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
}

function engine(rel: { current: FakeRelease }, extra: GhEngineOptions = {}, calls: Call[] = [], urls: string[] = []): GhEngine {
  const platform = extra.platform ?? 'win32';
  return new GhEngine({
    rootDir: () => root,
    env: () => ({ PATH: sysDir, SystemRoot: 'C:\\Windows' }),
    platform,
    arch: 'x64',
    fetch: makeFetch(rel, urls),
    runCommand: makeRunner(platform, () => rel.current.version, calls),
    ...extra,
  });
}

const leftovers = () => fs.readdirSync(root).filter((n) => n.startsWith('tmp-'));

describe('gh 位置解析', () => {
  const platform = process.platform;
  const exe = ghExeName(platform);

  it('程序名与托管路径按平台区分', () => {
    expect(ghExeName('win32')).toBe('gh.exe');
    expect(ghExeName('darwin')).toBe('gh');
    expect(ghExeName('linux')).toBe('gh');
    expect(managedGhPath(root, 'win32')).toBe(path.join(root, 'bin', 'gh.exe'));
    expect(managedGhPath(root, 'linux')).toBe(path.join(root, 'bin', 'gh'));
  });

  it('顺序：COSYEE_GH → 托管安装 → PATH；只有托管安装不算 custom', () => {
    const custom = putProgram(path.join(home, 'mine', exe), '1.0.0');
    const managed = putProgram(managedGhPath(root, platform), '2.0.0');
    const system = putProgram(path.join(sysDir, exe), '3.0.0');
    const env = { PATH: sysDir, COSYEE_GH: custom };
    expect(resolveGh({ env, rootDir: root })).toEqual({ path: custom, source: 'env', custom: true });
    expect(resolveGh({ env: { PATH: sysDir, COSYEE_GH: '  ' }, rootDir: root })).toEqual({ path: managed, source: 'managed', custom: false });
    fs.rmSync(managed);
    expect(resolveGh({ env: { PATH: sysDir }, rootDir: root })).toEqual({ path: system, source: 'path', custom: true });
    fs.rmSync(system);
    expect(resolveGh({ env: { PATH: sysDir }, rootDir: root })).toBeNull();
  });

  it('COSYEE_GH 指向不存在的文件时也只认它', () => {
    putProgram(managedGhPath(root, platform), '2.0.0');
    const missing = path.join(home, 'nope', exe);
    expect(resolveGh({ env: { COSYEE_GH: missing }, rootDir: root })).toEqual({ path: missing, source: 'env', custom: true });
  });

  it('默认托管目录是 <COSYEE_HOME>/gh；PATH 里的相对目录忽略；认 Path 写法', () => {
    const saved = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = home;
    try {
      const managed = putProgram(managedGhPath(root, platform), '2.0.0');
      expect(resolveGh({ env: {} })?.path).toBe(managed);
    } finally {
      process.env.COSYEE_HOME = saved;
    }
    const system = putProgram(path.join(sysDir, exe), '3.0.0');
    const empty = path.join(home, 'empty');
    // 相对目录要放在当前目录下才有意义（临时目录可能在另一个盘符）
    const local = fs.mkdtempSync(path.join(process.cwd(), '.tmp-gh-path-'));
    try {
      putProgram(path.join(local, exe), '4.0.0');
      expect(resolveGh({ env: { PATH: path.basename(local) }, rootDir: empty })).toBeNull();
    } finally {
      fs.rmSync(local, { recursive: true, force: true });
    }
    expect(resolveGh({ env: { Path: ['', sysDir].join(path.delimiter) }, rootDir: empty })?.path).toBe(system);
  });

  it('2FA 取 token 时优先用解析出的 gh（托管安装也能找到）', () => {
    const managed = putProgram(managedGhPath(root, platform), '2.0.0');
    expect(ghCandidates({ env: { PATH: '' }, rootDir: root }).slice(0, 2)).toEqual([managed, 'gh']);
    expect(ghCandidates({ env: { PATH: '' }, rootDir: path.join(home, 'empty') })[0]).toBe('gh');
  });
});

describe('gh 版本与资源名', () => {
  it('解析 gh --version 输出', () => {
    expect(parseGhVersion(versionOutput('2.63.2'))).toBe('2.63.2');
    expect(parseGhVersion('gh version 2.89.0 (2026-03-26)\r\n')).toBe('2.89.0');
    expect(parseGhVersion('git version 2.40.1')).toBeNull();
    expect(parseGhVersion('gh version DEV')).toBeNull();
    expect(parseGhVersion('')).toBeNull();
  });

  it.each([
    ['win32', 'x64', 'gh_2.63.2_windows_amd64.zip'],
    ['win32', 'arm64', 'gh_2.63.2_windows_arm64.zip'],
    ['darwin', 'x64', 'gh_2.63.2_macOS_universal.zip'],
    ['darwin', 'arm64', 'gh_2.63.2_macOS_universal.zip'],
    ['linux', 'x64', 'gh_2.63.2_linux_amd64.tar.gz'],
    ['linux', 'arm64', 'gh_2.63.2_linux_arm64.tar.gz'],
    ['linux', 'ia32', null],
    ['freebsd', 'x64', null],
  ] as const)('%s/%s → %s', (platform, arch, name) => {
    expect(ghAssetName('2.63.2', platform, arch)).toBe(name);
  });

  it('解析 release：去掉 v 前缀、读 digest；版本号不对时报错', () => {
    const r = parseGhRelease({
      tag_name: 'v2.63.2',
      assets: [{ name: 'a', browser_download_url: 'https://github.com/a', size: 3, digest: `sha256:${'A'.repeat(64)}` }, { name: 'b' }, null],
    });
    expect(r).toEqual({ version: '2.63.2', assets: [{ name: 'a', url: 'https://github.com/a', size: 3, sha256: 'a'.repeat(64) }] });
    expect(() => parseGhRelease({ tag_name: 'nightly' })).toThrow('版本号格式不对');
    expect(() => parseGhRelease(null)).toThrow('版本号格式不对');
  });
});

describe('GhEngine 状态与检查', () => {
  const rel = { current: { version: '2.63.2' } as FakeRelease };

  it('哪里都没有：未安装、非 custom（可安装）', async () => {
    expect(await engine(rel).status()).toMatchObject({ installed: false, custom: false, path: null, version: null, updateAvailable: false, job: null });
  });

  it('COSYEE_GH：custom，不提示更新，拒绝安装', async () => {
    const mine = putProgram(path.join(home, 'mine', 'gh.exe'), '2.0.0');
    const e = engine(rel, { env: () => ({ COSYEE_GH: mine }) });
    await e.check();
    expect(await e.status()).toMatchObject({ installed: true, custom: true, source: 'env', version: '2.0.0', latest: '2.63.2', updateAvailable: false });
    await expect(e.install()).rejects.toThrow('COSYEE_GH');
    expect(fs.existsSync(root)).toBe(false);
  });

  it('COSYEE_GH 指向不存在的文件：custom 且未安装', async () => {
    const e = engine(rel, { env: () => ({ COSYEE_GH: path.join(home, 'nope') }) });
    expect(await e.status()).toMatchObject({ installed: false, custom: true, version: null });
  });

  it('PATH 里的系统 gh：custom、不更新', async () => {
    putProgram(path.join(sysDir, 'gh.exe'), '2.10.0');
    const e = engine(rel);
    await e.check();
    expect(await e.status()).toMatchObject({ installed: true, custom: true, source: 'path', version: '2.10.0', updateAvailable: false });
    await expect(e.install()).rejects.toThrow('系统里已安装');
  });

  it('托管安装：版本读 version 文件，缺失时运行 --version；有新版提示更新', async () => {
    putProgram(managedGhPath(root, 'win32'), '2.10.0');
    const calls: Call[] = [];
    const e = engine(rel, {}, calls);
    expect(await e.status()).toMatchObject({ installed: true, custom: false, version: '2.10.0' });
    expect(calls).toHaveLength(1);
    fs.writeFileSync(path.join(root, 'version'), '2.11.0\n');
    await e.check();
    expect(await e.status()).toMatchObject({ version: '2.11.0', latest: '2.63.2', updateAvailable: true });
    expect(calls).toHaveLength(1);
  });

  it('检查失败：抛错并记 checkError，保留上次的最新版；restore 只在没查过时生效', async () => {
    let fail = false;
    const ok = makeFetch(rel);
    const e = engine(rel, {
      now: () => 5000,
      fetch: (async (u: string, i?: RequestInit) => (fail ? new Response('', { status: 403 }) : ok(u, i))) as typeof fetch,
    });
    e.restore('bad', 1);
    e.restore('2.1.0', 1);
    expect(await e.status()).toMatchObject({ latest: '2.1.0', checkedAt: 1 });
    await e.check();
    e.restore('2.2.0', 2);
    fail = true;
    await expect(e.check()).rejects.toThrow('HTTP 403');
    expect(await e.status()).toMatchObject({ latest: '2.63.2', checkedAt: 5000, checkError: expect.stringContaining('HTTP 403') });
  });
});

describe('GhEngine 安装 / 更新', () => {
  it('Windows：下载 zip、按 checksums.txt 校验、系统 tar 解压、写版本号、清临时目录', async () => {
    const rel = { current: { version: '2.63.2' } as FakeRelease };
    const calls: Call[] = [];
    const urls: string[] = [];
    const e = engine(rel, {}, calls, urls);
    await e.install();
    expect(fs.readFileSync(managedGhPath(root, 'win32'), 'utf8')).toBe('2.63.2');
    expect(fs.readFileSync(path.join(root, 'version'), 'utf8')).toBe('2.63.2\n');
    expect(leftovers()).toEqual([]);
    const tar = calls.find((c) => c.args[0] === '-xf')!;
    expect(tar.cmd).toBe(path.join('C:\\Windows', 'System32', 'tar.exe'));
    expect(path.basename(tar.args[1]!)).toBe('gh_2.63.2_windows_amd64.zip');
    expect(urls).toEqual([
      GH_RELEASE_API,
      'https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_checksums.txt',
      'https://github.com/cli/cli/releases/download/v2.63.2/gh_2.63.2_windows_amd64.zip',
    ]);
    expect(await e.status()).toMatchObject({ installed: true, custom: false, version: '2.63.2', updateAvailable: false, job: null });
    expect(e.log(0).lines.join('\n')).toContain('已安装 2.63.2');
  });

  it('请求只带通用 User-Agent', async () => {
    const rel = { current: { version: '2.63.2' } as FakeRelease };
    const agents: string[] = [];
    await engine(rel, { fetch: makeFetch(rel, [], agents) }).install();
    expect(new Set(agents)).toEqual(new Set(['cosyee']));
  });

  it('Linux：tar.gz 里带一层目录；资产自带 digest 时不下载 checksums.txt', async () => {
    const rel = { current: { version: '2.63.2', platform: 'linux', sums: 'digest' } as FakeRelease };
    const calls: Call[] = [];
    const urls: string[] = [];
    await engine(rel, { platform: 'linux' }, calls, urls).install();
    expect(fs.readFileSync(path.join(root, 'bin', 'gh'), 'utf8')).toBe('2.63.2');
    expect(calls.find((c) => c.cmd === 'tar')?.args[0]).toBe('-xzf');
    expect(urls).toHaveLength(2);
  });

  it('更新换掉旧程序；已是最新时不再下载；损坏的程序重新下载', async () => {
    const rel = { current: { version: '2.10.0' } as FakeRelease };
    const urls: string[] = [];
    const e = engine(rel, {}, [], urls);
    await e.install();
    rel.current = { version: '2.63.2' };
    await e.install();
    expect(await e.status()).toMatchObject({ version: '2.63.2', updateAvailable: false });
    expect(fs.readdirSync(path.join(root, 'bin'))).toEqual(['gh.exe']);
    urls.length = 0;
    await e.install();
    expect(urls).toEqual([GH_RELEASE_API]);
    fs.writeFileSync(managedGhPath(root, 'win32'), 'broken!');
    await e.install();
    expect(fs.readFileSync(managedGhPath(root, 'win32'), 'utf8')).toBe('2.63.2');
  });

  it.each([
    ['SHA256 对不上', { sha: 'f'.repeat(64) }, 'SHA256 校验失败'],
    ['没有任何校验值', { sums: 'none' }, '没有提供 SHA256'],
    ['下载地址不是 github.com', { assetUrl: 'https://example.com/gh.zip' }, '不是 github.com'],
  ] as const)('%s：失败、旧版本原样保留、job 记 failed', async (_t, patch, message) => {
    const rel = { current: { version: '2.10.0' } as FakeRelease };
    const e = engine(rel);
    await e.install();
    rel.current = { version: '2.63.2', ...patch };
    await expect(e.install()).rejects.toThrow(message);
    expect(fs.readFileSync(managedGhPath(root, 'win32'), 'utf8')).toBe('2.10.0');
    expect(fs.readFileSync(path.join(root, 'version'), 'utf8')).toBe('2.10.0\n');
    expect(leftovers()).toEqual([]);
    expect((await e.status()).job).toEqual({ kind: 'update', state: 'failed', error: expect.stringContaining(message) });
  });

  it('下载到的程序无法运行：不替换', async () => {
    const rel = { current: { version: '2.63.2' } as FakeRelease };
    const e = engine(rel, { runCommand: makeRunner('win32', () => 'garbage') });
    await expect(e.install()).rejects.toThrow('无法运行');
    expect(fs.existsSync(managedGhPath(root, 'win32'))).toBe(false);
    expect(await e.status()).toMatchObject({ installed: false, job: { kind: 'install', state: 'failed' } });
  });

  it('并发安装合并成一次；dispose 中止下载', async () => {
    const rel = { current: { version: '2.63.2' } as FakeRelease };
    const ok = makeFetch(rel);
    let started!: () => void;
    const downloading = new Promise<void>((r) => { started = r; });
    const e = engine(rel, {
      fetch: (async (u: string, i?: RequestInit) => {
        if (!String(u).endsWith('.zip')) return ok(u, i);
        started();
        return new Promise<Response>((_res, rej) => i!.signal!.addEventListener('abort', () => rej(new Error('aborted'))));
      }) as typeof fetch,
    });
    const a = e.install();
    const b = e.install();
    expect(b).toBe(a);
    await downloading;
    expect((await e.status()).job).toEqual({ kind: 'install', state: 'running', error: null });
    e.dispose();
    await expect(a).rejects.toThrow('安装已取消');
    expect(leftovers()).toEqual([]);
  });

  it('用本机的 tar 解开真实的压缩包', async () => {
    const platform = process.platform;
    const src = path.join(home, 'pack');
    const top = platform === 'win32' ? src : path.join(src, 'gh_2.63.2_pack');
    putProgram(path.join(top, 'bin', ghExeName(platform)), '2.63.2');
    const name = ghAssetName('2.63.2', platform, 'x64')!;
    const archive = path.join(home, name);
    const tar = platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const made = await defaultRunCommand(
      tar,
      [...(name.endsWith('.zip') ? ['-a', '-cf'] : ['-czf']), archive, '-C', src, platform === 'win32' ? 'bin' : 'gh_2.63.2_pack'],
      { env: { ...process.env } },
    );
    expect(made.code).toBe(0);
    const rel = { current: { version: '2.63.2', platform, body: fs.readFileSync(archive) } as FakeRelease };
    const fake = makeRunner(platform, () => 'unused');
    await new GhEngine({
      rootDir: () => root,
      platform,
      arch: 'x64',
      env: () => ({ ...process.env, COSYEE_GH: '', PATH: '', Path: '' }),
      fetch: makeFetch(rel),
      // 解压走真实的 tar；只有假程序的 --version 用假的
      runCommand: (cmd, args, o) => (args[0] === '--version' ? fake(cmd, args, o) : defaultRunCommand(cmd, args, { ...o, env: { ...process.env } })),
    }).install();
    expect(fs.readFileSync(managedGhPath(root, platform), 'utf8')).toBe('2.63.2');
  });
});

describe('gh 组件接线', () => {
  it('命令行入口的组件列表里有 gh', () => {
    const gh = standaloneAdapters(() => home).find((a) => a.id === 'gh');
    expect(gh).toMatchObject({ name: 'GitHub CLI', updatedBy: 'server', installable: true });
  });

  it('components check / update gh；重启后恢复检查结果', async () => {
    const rel = { current: { version: '2.63.2' } as FakeRelease };
    const make = () => new ComponentUpdater({ adapters: [createGhAdapter(engine(rel))], home: () => home });
    const lines: string[] = [];
    const cli = (args: string[]) => {
      lines.length = 0;
      return runComponentsCli(args, { updater: make(), write: (l) => lines.push(l), pollMs: 5 });
    };
    expect(await cli(['check', 'gh'])).toBe(0);
    expect(JSON.parse(lines.at(-1)!).result).toMatchObject({ id: 'gh', installed: false, latest: '2.63.2', installable: true });
    expect(await make().status('gh')).toMatchObject({ latest: '2.63.2', checkedAt: expect.any(Number) });
    expect(await cli(['update', 'gh'])).toBe(0);
    expect(lines.some((l) => l.includes('"log"') && l.includes('SHA256 校验通过'))).toBe(true);
    expect(JSON.parse(lines.at(-1)!).result).toMatchObject({ installed: true, custom: false, version: '2.63.2', autoUpdate: true });
  });

  it('系统安装的 gh 不能通过组件接口更新', async () => {
    putProgram(path.join(sysDir, 'gh.exe'), '2.10.0');
    const u = new ComponentUpdater({ adapters: [createGhAdapter(engine({ current: { version: '2.63.2' } }))], home: () => home });
    await expect(u.update('gh')).rejects.toMatchObject({ status: 409 });
  });
});

describe('gh 提示文案', () => {
  const platform = process.platform;
  const exe = ghExeName(platform);
  const posix = (p: string) => (platform === 'win32' ? p.split(path.sep).join('/') : p);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function writeSkill(gh: ResolveGhOptions): string {
    const dir = path.join(home, 'plugin');
    ensureTwoFaPlugin({ pluginDir: dir, gh });
    return fs.readFileSync(path.join(dir, 'skills', '2fa', 'SKILL.md'), 'utf8');
  }

  it('终端命令：简单路径原样写，带空格等字符时按系统加引号', () => {
    const backslash = String.fromCharCode(92);
    const simple = ['C:', 'tools', 'gh.exe'].join(backslash);
    expect(ghTerminalCommand(simple, 'auth login', 'win32')).toEqual({ shell: '终端', command: `${simple} auth login` });
    expect(ghTerminalCommand("C:/Bob's Tools/gh.exe", 'auth login', 'win32')).toEqual({
      shell: 'PowerShell ',
      command: "& 'C:/Bob''s Tools/gh.exe' auth login",
    });
    expect(ghTerminalCommand('/usr/bin/gh', 'auth login', 'linux').command).toBe('/usr/bin/gh auth login');
    expect(ghTerminalCommand("/a b/it's/gh", 'auth login', 'darwin').command).toBe(
      `${shq("/a b/it's/gh")} auth login`,
    );
  });

  it('登录提示指向客户端组件并附实际路径；没装时提示安装', () => {
    const empty = { env: { PATH: '' }, rootDir: path.join(home, 'empty') };
    expect(ghLoginHint(undefined, empty)).toBe(`${GH_INSTALL_HINT}，然后点「登录 GitHub」`);

    const managed = putProgram(managedGhPath(root, platform), '2.0.0');
    const hint = ghLoginHint(undefined, { env: { PATH: '' }, rootDir: root });
    expect(hint).toContain('客户端组件面板里的 GitHub CLI 点「登录 GitHub」');
    expect(hint).toContain(ghTerminalCommand(managed, 'auth login').command);
    // 实际运行的是 PATH 上的裸 gh 时，就写裸 gh
    expect(ghLoginHint('gh', empty)).toContain('运行：gh auth login）');
  });

  it('COSYEE_GH 指向不存在的文件时视为不可用', () => {
    putProgram(managedGhPath(root, platform), '2.0.0');
    expect(usableGhPath({ env: { COSYEE_GH: path.join(home, 'nope') }, rootDir: root })).toBeNull();
  });

  it('2FA skill：没装时引导到客户端组件安装，装好后刷新成实际路径', () => {
    const opts = { env: { PATH: '' }, rootDir: root };
    const before = writeSkill(opts);
    expect(before).toContain('在客户端的组件面板里安装 GitHub CLI');
    expect(before).toContain('点「登录 GitHub」');
    expect(before).not.toMatch(/winget|cli\.github\.com|auth status|gh auth login|--version/);

    const managed = putProgram(managedGhPath(root, platform), '2.0.0');
    const after = writeSkill(opts);
    const quoted = shq(posix(managed));
    expect(after).toContain(`${quoted} --version`);
    expect(after).toContain(`${quoted} auth status`);
    expect(after).toContain(ghTerminalCommand(managed, 'auth login').command);
    expect(after).not.toContain('还没安装');
    expect(after).not.toMatch(/winget|`gh (auth|--version)/);
  });

  it('2FA skill：COSYEE_GH 和 PATH 上的 gh 同样写实际路径', () => {
    const empty = path.join(home, 'empty');
    const system = putProgram(path.join(sysDir, exe), '3.0.0');
    expect(writeSkill({ env: { PATH: sysDir }, rootDir: empty })).toContain(`${shq(posix(system))} auth status`);

    const chosen = putProgram(path.join(home, 'chosen', exe), '4.0.0');
    expect(writeSkill({ env: { PATH: sysDir, COSYEE_GH: chosen }, rootDir: empty })).toContain(
      `${shq(posix(chosen))} auth status`,
    );
  });

  it('gh 取不到 token 时的报错带客户端登录入口和实际运行的程序路径', async () => {
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    // 用 node 冒充 gh：`node auth token` 会以非零码退出
    vi.stubEnv('COSYEE_GH', process.execPath);
    const err = await defaultGetGhToken().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toBe(`gh 未登录，${ghLoginHint(process.execPath)}`);
    expect(err?.message).toContain('点「登录 GitHub」');
  });

  it.each([
    [401, 'GitHub 登录凭据无效或已过期'],
    [403, 'GitHub 权限不足（需要 repo 权限）'],
  ])('GitHub API %i 的提示在长路径下也不会被截掉命令', async (status, prefix) => {
    const long = putProgram(path.join(home, 'a'.repeat(60), 'b c'.repeat(20), exe), '2.0.0');
    vi.stubEnv('COSYEE_GH', long);
    const client = new GitHubClient({
      getToken: async () => 'tok-for-test',
      fetch: async () => new Response('{}', { status }),
    });
    const message = await client.getUser().then(
      () => '',
      (e: unknown) => (e as Error).message,
    );
    expect(message.startsWith(prefix)).toBe(true);
    expect(message).toContain(ghTerminalCommand(long, 'auth login').command);
    // 同步引擎写 lastError 前会再脱敏一次
    expect(sanitizeGitHubError(new Error(message))).toBe(message);
  });
});
