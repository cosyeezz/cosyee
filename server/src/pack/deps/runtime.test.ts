import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DepContext } from '../types.js';
import {
  assertPipSpec, createPythonInstall, nodeAssetName, nodeDep, npmInstall, npmInstalled, parseNpmSpec, parseSha256,
  parseVersion, pickLatestLts, pipInstall, pipInstalled, resolveNpm, runtimeEnv, uvAssetName, uvDep, uvPath, venvPython,
  type Runner,
} from './runtime.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-runtime-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function touch(file: string, content = ''): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function ctx(over: Partial<DepContext> = {}): DepContext {
  return {
    root,
    fetchFn: vi.fn(async () => { throw new Error('不应联网'); }) as unknown as typeof fetch,
    log: () => {},
    signal: new AbortController().signal,
    platform: 'linux',
    arch: 'x64',
    env: { PATH: '' },
    ...over,
  };
}

const okRun = (stdout = '') => vi.fn<Runner>(async () => ({ code: 0, stdout, stderr: '' }));

/** 按 URL 返回固定内容；没列出的地址返回 404 */
function mockFetch(routes: Record<string, string>) {
  return vi.fn(async (url: string | URL | Request) => {
    const body = routes[String(url)];
    return body === undefined ? new Response('', { status: 404 }) : new Response(body);
  }) as unknown as typeof fetch;
}

describe('资产与版本解析', () => {
  it('uv 资产名', () => {
    expect(uvAssetName('win32', 'x64')).toBe('uv-x86_64-pc-windows-msvc.zip');
    expect(uvAssetName('win32', 'arm64')).toBe('uv-aarch64-pc-windows-msvc.zip');
    expect(uvAssetName('darwin', 'arm64')).toBe('uv-aarch64-apple-darwin.tar.gz');
    expect(uvAssetName('linux', 'x64')).toBe('uv-x86_64-unknown-linux-gnu.tar.gz');
    expect(uvAssetName('linux', 'ia32')).toBeNull();
    expect(uvAssetName('freebsd', 'x64')).toBeNull();
  });

  it('node 资产名', () => {
    expect(nodeAssetName('24.1.0', 'win32', 'x64')).toBe('node-v24.1.0-win-x64.zip');
    expect(nodeAssetName('v24.1.0', 'darwin', 'arm64')).toBe('node-v24.1.0-darwin-arm64.tar.gz');
    expect(nodeAssetName('24.1.0', 'linux', 'arm')).toBe('node-v24.1.0-linux-armv7l.tar.gz');
    expect(nodeAssetName('24.1.0', 'win32', 'arm')).toBeNull();
    expect(nodeAssetName('24.1.0', 'aix', 'x64')).toBeNull();
  });

  it('取版本号最大的 LTS', () => {
    expect(pickLatestLts([
      { version: 'v26.0.0', lts: false },
      { version: 'v22.20.0', lts: 'Jod' },
      { version: 'v24.9.0', lts: 'Krypton' },
      { version: 'v24.11.0', lts: 'Krypton' },
    ])).toBe('24.11.0');
    expect(pickLatestLts([{ version: 'v26.0.0', lts: false }])).toBeNull();
    expect(pickLatestLts({})).toBeNull();
  });

  it('版本输出与校验清单', () => {
    expect(parseVersion('uv 0.9.4 (abc 2026-01-01)')).toBe('0.9.4');
    expect(parseVersion('Python 3.12.11')).toBe('3.12.11');
    expect(parseVersion('v24.19.0')).toBe('24.19.0');
    expect(parseVersion(null)).toBeNull();
    const a = 'a'.repeat(64);
    const b = 'B'.repeat(64);
    expect(parseSha256(`${a}  x.zip\n${b} *y.zip\n`, 'y.zip')).toBe('b'.repeat(64));
    expect(parseSha256(`${a}\n`, 'x.zip')).toBe(a);
    expect(parseSha256(`${a}  other.zip\n`, 'x.zip')).toBeNull();
  });

  it('latest 读 tag / LTS；API 受限时从跳转地址取 tag', async () => {
    const api = mockFetch({ 'https://api.github.com/repos/astral-sh/uv/releases/latest': JSON.stringify({ tag_name: '0.9.4' }) });
    expect(await uvDep.latest!(api, 'win32', 'x64')).toBe('0.9.4');
    const limited = (async (url: string) => {
      if (url.startsWith('https://api.github.com')) return new Response('', { status: 403 });
      const res = new Response('');
      Object.defineProperty(res, 'url', { value: 'https://github.com/astral-sh/uv/releases/tag/0.9.5' });
      return res;
    }) as unknown as typeof fetch;
    expect(await uvDep.latest!(limited, 'linux', 'x64')).toBe('0.9.5');
    const node = mockFetch({ 'https://nodejs.org/dist/index.json': JSON.stringify([{ version: 'v24.11.0', lts: 'K' }]) });
    expect(await nodeDep.latest!(node, 'linux', 'x64')).toBe('24.11.0');
  });
});

describe('下载校验', () => {
  it('sha256 不一致时报错，不落盘，临时目录删掉', async () => {
    const base = 'https://nodejs.org/dist/v24.11.0';
    const fetchFn = mockFetch({
      'https://nodejs.org/dist/index.json': JSON.stringify([{ version: 'v24.11.0', lts: 'K' }]),
      [`${base}/SHASUMS256.txt`]: `${'0'.repeat(64)}  node-v24.11.0-linux-x64.tar.gz\n`,
      [`${base}/node-v24.11.0-linux-x64.tar.gz`]: 'tampered',
    });
    await expect(nodeDep.install(ctx({ fetchFn }))).rejects.toThrow('校验失败');
    expect(fs.existsSync(path.join(root, 'node'))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'cache'))).toEqual([]);
  });

  it('清单里没有目标资产时不下载', async () => {
    const url = 'https://github.com/astral-sh/uv/releases/download/0.9.4/uv-x86_64-unknown-linux-gnu.tar.gz';
    const fetchFn = mockFetch({
      'https://api.github.com/repos/astral-sh/uv/releases/latest': JSON.stringify({ tag_name: '0.9.4' }),
      [`${url}.sha256`]: `${crypto.createHash('sha256').update('x').digest('hex')}  other.tar.gz`,
    });
    await expect(uvDep.install(ctx({ fetchFn }))).rejects.toThrow('校验清单里没有');
    expect(vi.mocked(fetchFn).mock.calls.map((c) => String(c[0]))).not.toContain(url);
  });

  it('不支持的平台给出提示', async () => {
    await expect(uvDep.install(ctx({ platform: 'freebsd' }))).rejects.toThrow('系统包管理器');
    await expect(nodeDep.install(ctx({ platform: 'aix' }))).rejects.toThrow('系统包管理器');
  });
});

describe('runtimeEnv', () => {
  it('Windows 沿用已有的 PATH 键名并前置目录', () => {
    const env = runtimeEnv(root, 'win32', { Path: 'C:\\Windows', PythonHome: 'C:\\py', FOO: '1' });
    expect(env.PATH).toBeUndefined();
    expect(env.Path!.split(';')).toEqual([
      path.join(root, 'bin'), path.join(root, 'venv', 'Scripts'), path.join(root, 'node'),
      path.join(root, 'node_modules', '.bin'), 'C:\\Windows',
    ]);
    expect(env.PythonHome).toBeUndefined();
    expect(env.VIRTUAL_ENV).toBe(path.join(root, 'venv'));
    expect(env.NODE_PATH).toBe(path.join(root, 'node_modules'));
    expect(env.UV_CACHE_DIR).toBe(path.join(root, 'cache', 'uv'));
    expect(env.PYTHONUTF8).toBe('1');
    expect(env.FOO).toBe('1');
    expect(Object.keys(runtimeEnv(root, 'win32', { PATH: 'x' })).filter((k) => /^path$/i.test(k))).toEqual(['PATH']);
  });

  it('Unix 用冒号和 bin 目录，重复调用不叠加，也不改入参', () => {
    const base = { PATH: '/usr/bin' };
    const env = runtimeEnv('/r', 'linux', runtimeEnv('/r', 'linux', base));
    expect(env.PATH!.split(':')).toEqual([
      path.join('/r', 'bin'), path.join('/r', 'venv', 'bin'), path.join('/r', 'node', 'bin'),
      path.join('/r', 'node_modules', '.bin'), '/usr/bin',
    ].flatMap((p) => p.split(':')));
    expect(base).toEqual({ PATH: '/usr/bin' });
  });
});

describe('Python', () => {
  it('uv 环境全部指向 root，并创建 venv', async () => {
    touch(uvPath(root, 'linux'));
    const run = okRun();
    await createPythonInstall(run)(ctx({ env: { PATH: '', PYTHONPATH: '/x', UV_PYTHON: '/y' } }));
    expect(run.mock.calls.map((c) => c[1])).toEqual([
      ['python', 'install', '3.12', '--upgrade'],
      ['venv', path.join(root, 'venv'), '--python', '3.12'],
    ]);
    const env = run.mock.calls[0]![2]!.env!;
    expect(env).toMatchObject({
      UV_PYTHON_INSTALL_DIR: path.join(root, 'python'), UV_CACHE_DIR: path.join(root, 'cache', 'uv'),
      UV_NO_CONFIG: '1', UV_PYTHON_INSTALL_BIN: '0', UV_PYTHON_INSTALL_REGISTRY: '0',
    });
    expect(env.PYTHONPATH).toBeUndefined();
    expect(env.UV_PYTHON).toBeUndefined();
  });

  it('可用的 venv 保留', async () => {
    touch(uvPath(root, 'linux'));
    touch(venvPython(root, 'linux'));
    const run = okRun('Python 3.12.9');
    await createPythonInstall(run)(ctx());
    expect(run.mock.calls.some((c) => c[1][0] === 'venv')).toBe(false);
    expect(fs.existsSync(venvPython(root, 'linux'))).toBe(true);
  });

  it('没有 uv 时报错', async () => {
    await expect(createPythonInstall(okRun())(ctx())).rejects.toThrow('先安装 uv');
  });
});

describe('pip', () => {
  it('包名白名单', () => {
    for (const ok of ['markitdown', 'markitdown[all]', 'python-docx>=1.0,<2', 'a_b.c ~= 1.2', 'x!=1']) {
      expect(() => assertPipSpec(ok)).not.toThrow();
    }
    for (const bad of ['', '-r req', '--no-deps', '.', '..', 'a;b', 'git+https://x/y', 'a @ file:///x', 'a/b', 'pkg.whl', 'a\nb']) {
      expect(() => assertPipSpec(bad), bad).toThrow('不合法');
    }
  });

  it('用 venv python 调 uv pip；有坏包名时一个都不装', async () => {
    touch(uvPath(root, 'win32'));
    touch(venvPython(root, 'win32'));
    const run = okRun();
    await expect(pipInstall(ctx({ platform: 'win32' }), ['ok', '-e x'], run)).rejects.toThrow('不合法');
    expect(run).not.toHaveBeenCalled();
    await pipInstall(ctx({ platform: 'win32' }), ['markitdown'], run);
    expect(run.mock.calls[0]![1]).toEqual(['pip', 'install', '--python', venvPython(root, 'win32'), 'markitdown']);
  });

  it('失败带退出码；已取消时不启动', async () => {
    touch(uvPath(root, 'linux'));
    touch(venvPython(root, 'linux'));
    const fail = vi.fn<Runner>(async () => ({ code: 2, stdout: '', stderr: 'boom' }));
    await expect(pipInstall(ctx(), ['a'], fail)).rejects.toThrow(/退出码 2.*boom/);
    const run = okRun();
    await expect(pipInstall(ctx({ signal: AbortSignal.abort() }), ['a'], run)).rejects.toThrow('已取消');
    expect(run).not.toHaveBeenCalled();
  });

  it('pipInstalled 读 dist-info（两种目录布局，名字归一化）', () => {
    expect(pipInstalled(root, 'markitdown')).toBe(false);
    fs.mkdirSync(path.join(root, 'venv', 'Lib', 'site-packages', 'python_docx-1.1.2.dist-info'), { recursive: true });
    expect(pipInstalled(root, 'Python-Docx>=1')).toBe(true);
    expect(pipInstalled(root, 'docx')).toBe(false);
    fs.mkdirSync(path.join(root, 'venv', 'lib', 'python3.12', 'site-packages', 'markitdown-0.1.0.dist-info'), { recursive: true });
    expect(pipInstalled(root, 'markitdown[all]')).toBe(true);
  });
});

describe('npm', () => {
  const managedNpm = (platform: NodeJS.Platform) => {
    const node = platform === 'win32' ? path.join(root, 'node', 'node.exe') : path.join(root, 'node', 'bin', 'node');
    const lib = platform === 'win32' ? path.join(root, 'node') : path.join(root, 'node', 'lib');
    const cli = path.join(lib, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    touch(node);
    touch(cli);
    return { node, cli };
  };

  it('包名解析与白名单', () => {
    expect(parseNpmSpec('docx')).toEqual({ name: 'docx', range: null });
    expect(parseNpmSpec('@scope/pkg@^1.2.0')).toEqual({ name: '@scope/pkg', range: '^1.2.0' });
    for (const bad of ['', '-g', '--prefix=x', '.', '../x', 'user/repo', 'https://x/y', 'a@file:../b', 'a.tgz', 'a;b']) {
      expect(() => parseNpmSpec(bad), bad).toThrow('不合法');
    }
  });

  it('优先托管 npm，其次系统 npm，都没有时报错', async () => {
    const sys = path.join(root, '..', path.basename(root) + '-sys');
    try {
      expect(resolveNpm(root, { PATH: '' }, 'linux')).toBeNull();
      await expect(npmInstall(ctx(), ['docx'], okRun())).rejects.toThrow('先安装 Node.js');
      const winNode = path.join(sys, 'node.exe');
      const winCli = path.join(sys, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      [winNode, winCli, path.join(sys, 'npm.cmd')].forEach((f) => touch(f));
      // 用分号分隔的单个目录，在任何宿主系统上都成立
      expect(resolveNpm(root, { Path: path.resolve(sys) }, 'win32')).toEqual({ cmd: path.resolve(winNode), prefix: [path.resolve(winCli)] });
      const { node, cli } = managedNpm('win32');
      expect(resolveNpm(root, { Path: path.resolve(sys) }, 'win32')).toEqual({ cmd: node, prefix: [cli] });
    } finally {
      fs.rmSync(sys, { recursive: true, force: true });
    }
  });

  it('再次安装时带上之前装过的包（按现有版本）', async () => {
    managedNpm('linux');
    const run = vi.fn<Runner>(async (_cmd, args) => {
      for (const spec of args.slice(args.indexOf('--save=false') + 1)) {
        const { name, range } = parseNpmSpec(spec);
        touch(path.join(root, 'node_modules', name, 'package.json'), JSON.stringify({ version: range ?? '1.0.0' }));
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    await Promise.all([npmInstall(ctx(), ['docx'], run), npmInstall(ctx(), ['@a/b@2.0.0'], run)]);
    expect(run.mock.calls[1]![1].slice(1)).toEqual([
      'install', '--prefix', root, '--no-audit', '--no-fund', '--save=false', 'docx@1.0.0', '@a/b@2.0.0',
    ]);
    expect(run.mock.calls[1]![2]!.env!.npm_config_cache).toBe(path.join(root, 'cache', 'npm'));
    expect(npmInstalled(root, 'docx')).toBe(true);
    expect(npmInstalled(root, '@a/b')).toBe(true);
    expect(npmInstalled(root, 'nope')).toBe(false);
    expect(npmInstalled(root, '../x')).toBe(false);
  });
});

describe('detect', () => {
  it('空目录且 PATH 为空：都未安装', () => {
    expect(uvDep.detect(root, { PATH: '' }, process.platform)).toEqual({ installed: false, version: null });
    expect(nodeDep.detect(root, { PATH: '' }, process.platform)).toEqual({ installed: false, version: null });
  });

  it('系统 PATH 上的 node + npm 标记为 system', () => {
    const dir = path.dirname(process.execPath);
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    if (!fs.existsSync(path.join(dir, npm))) return;
    expect(nodeDep.detect(root, { ...process.env, PATH: dir, Path: dir }, process.platform))
      .toEqual({ installed: true, version: process.versions.node, system: true });
  });

  it('binDirs 按平台', () => {
    expect(nodeDep.binDirs('/r', 'win32')).toEqual([path.join('/r', 'node')]);
    expect(nodeDep.binDirs('/r', 'linux')).toEqual([path.join('/r', 'node', 'bin')]);
  });
});
