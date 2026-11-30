import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tarBin } from '../fetchFile.js';
import type { DepContext } from '../types.js';
import {
  createToolDeps,
  parseChecksum,
  parseToolVersion,
  pickPandocAsset,
  pickPopplerAsset,
  pickQpdfAsset,
  pickRtkAsset,
  releaseAssets,
  releaseVersion,
  type ToolIo,
} from './tools.js';

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const assetUrl = (name: string) => `https://github.com/o/r/releases/download/v1/${name}`;
const release = (tag: string, names: string[], digests: Record<string, string> = {}) => ({
  tag_name: tag,
  assets: names.map((name) => ({
    name,
    browser_download_url: assetUrl(name),
    digest: digests[name] ? `sha256:${digests[name]}` : null,
  })),
});

// 下面的资产名取自各仓库真实的 latest release
const POPPLER = release('v26.09.0-0', ['Release-26.09.0-0.zip']);
const PANDOC = release('3.14', [
  'pandoc-3.14-1-amd64.deb', 'pandoc-3.14-1-arm64.deb', 'pandoc-3.14-arm64-macOS.pkg', 'pandoc-3.14-arm64-macOS.zip',
  'pandoc-3.14-linux-amd64.tar.gz', 'pandoc-3.14-linux-arm64.tar.gz', 'pandoc-3.14-wasm.zip',
  'pandoc-3.14-windows-x86_64.msi', 'pandoc-3.14-windows-x86_64.zip', 'pandoc-3.14-x86_64-macOS.pkg', 'pandoc-3.14-x86_64-macOS.zip',
]);
const QPDF = release('v12.4.2', [
  'qpdf-12.4.2-bin-linux-x86_64.zip', 'qpdf-12.4.2-bin-macos-arm64.zip', 'qpdf-12.4.2-doc.zip', 'qpdf-12.4.2-mingw64.exe',
  'qpdf-12.4.2-mingw64.zip', 'qpdf-12.4.2-msvc-arm64.exe', 'qpdf-12.4.2-msvc-arm64.zip', 'qpdf-12.4.2-msvc32.zip',
  'qpdf-12.4.2-msvc64.exe', 'qpdf-12.4.2-msvc64.zip', 'qpdf-12.4.2.sha256', 'vcpkg.zip',
]);
const RTK_NAMES = ['', 'oss-', 'proxy-'].flatMap((v) =>
  [
    'aarch64-apple-darwin.tar.gz', 'aarch64-unknown-linux-gnu.tar.gz', 'aarch64-unknown-linux-musl.tar.gz',
    'x86_64-apple-darwin.tar.gz', 'x86_64-pc-windows-msvc.zip', 'x86_64-unknown-linux-musl.tar.gz',
  ].map((t) => `rtk-${v}${t}`),
).reverse(); // 变体排在前面，确认不是靠顺序选中的
const RTK = release('v1.3.0', ['checksums.txt', ...RTK_NAMES, 'rtk_amd64.deb']);

describe('资产匹配', () => {
  it('Poppler 只在 Windows 上取 zip', () => {
    expect(pickPopplerAsset(POPPLER, 'win32', 'x64')?.name).toBe('Release-26.09.0-0.zip');
    expect(pickPopplerAsset(POPPLER, 'win32', 'ia32')).toBeNull();
    expect(pickPopplerAsset(POPPLER, 'darwin', 'arm64')).toBeNull();
    expect(pickPopplerAsset(POPPLER, 'linux', 'x64')).toBeNull();
  });

  it.each([
    ['win32', 'x64', 'pandoc-3.14-windows-x86_64.zip'],
    ['win32', 'arm64', 'pandoc-3.14-windows-x86_64.zip'],
    ['darwin', 'x64', 'pandoc-3.14-x86_64-macOS.zip'],
    ['darwin', 'arm64', 'pandoc-3.14-arm64-macOS.zip'],
    ['linux', 'x64', 'pandoc-3.14-linux-amd64.tar.gz'],
    ['linux', 'arm64', 'pandoc-3.14-linux-arm64.tar.gz'],
  ] as const)('Pandoc %s/%s', (platform, arch, name) => {
    expect(pickPandocAsset(PANDOC, platform, arch)?.name).toBe(name);
  });

  it('qpdf 取 MSVC zip，不取安装包；只有安装包时没有可用资产', () => {
    expect(pickQpdfAsset(QPDF, 'win32', 'x64')?.name).toBe('qpdf-12.4.2-msvc64.zip');
    expect(pickQpdfAsset(QPDF, 'win32', 'arm64')?.name).toBe('qpdf-12.4.2-msvc-arm64.zip');
    expect(pickQpdfAsset(QPDF, 'linux', 'x64')).toBeNull();
    expect(pickQpdfAsset(release('v13.0.0', ['qpdf-13.0.0-msvc64.exe']), 'win32', 'x64')).toBeNull();
  });

  it.each([
    ['win32', 'x64', 'rtk-x86_64-pc-windows-msvc.zip'],
    ['win32', 'arm64', 'rtk-x86_64-pc-windows-msvc.zip'],
    ['darwin', 'x64', 'rtk-x86_64-apple-darwin.tar.gz'],
    ['darwin', 'arm64', 'rtk-aarch64-apple-darwin.tar.gz'],
    ['linux', 'x64', 'rtk-x86_64-unknown-linux-musl.tar.gz'],
    ['linux', 'arm64', 'rtk-aarch64-unknown-linux-musl.tar.gz'],
  ] as const)('rtk %s/%s 不选 oss / proxy 变体', (platform, arch, name) => {
    expect(pickRtkAsset(RTK, platform, arch)?.name).toBe(name);
  });

  it('rtk 在 Linux 上没有 musl 包时退回 gnu；只有变体时不选', () => {
    const gnu = release('v1.3.0', ['rtk-aarch64-unknown-linux-gnu.tar.gz']);
    expect(pickRtkAsset(gnu, 'linux', 'arm64')?.name).toBe('rtk-aarch64-unknown-linux-gnu.tar.gz');
    const variants = release('v1.3.0', ['rtk-oss-x86_64-pc-windows-msvc.zip', 'rtk-proxy-x86_64-pc-windows-msvc.zip']);
    expect(pickRtkAsset(variants, 'win32', 'x64')).toBeNull();
  });

  it('接口返回的内容不对时当作没有资产', () => {
    expect(releaseAssets(null)).toEqual([]);
    expect(releaseAssets({ assets: [null, { name: 1 }] })).toEqual([]);
    expect(pickPandocAsset({}, 'linux', 'x64')).toBeNull();
  });

  it('读出 digest 和校验清单里的哈希', () => {
    const h = 'a'.repeat(64);
    expect(releaseAssets(release('1.0', ['x.zip'], { 'x.zip': h }))[0]!.sha256).toBe(h);
    expect(releaseAssets(release('1.0', ['x.zip']))[0]!.sha256).toBeNull();
    const text = `${'b'.repeat(64)}  rtk-oss-x.zip\n${h.toUpperCase()}  x.zip\n`;
    expect(parseChecksum(text, 'x.zip')).toBe(h);
    expect(parseChecksum(text, 'y.zip')).toBeNull();
  });
});

describe('版本解析', () => {
  it('tag 去掉 v 和打包修订号', () => {
    expect(releaseVersion(POPPLER)).toBe('26.09.0');
    expect(releaseVersion(PANDOC)).toBe('3.14');
    expect(releaseVersion(QPDF)).toBe('12.4.2');
    expect(releaseVersion(RTK)).toBe('1.3.0');
    expect(releaseVersion({ tag_name: 'nightly' })).toBeNull();
    expect(releaseVersion(null)).toBeNull();
  });

  it('程序输出', () => {
    expect(parseToolVersion('poppler', 'pdftotext version 26.09.0\r\nCopyright 2005-2026')).toBe('26.09.0');
    expect(parseToolVersion('pandoc', 'pandoc.exe 3.14\r\nFeatures: +server +lua')).toBe('3.14');
    expect(parseToolVersion('pandoc', 'pandoc 3.12.1\n')).toBe('3.12.1');
    expect(parseToolVersion('qpdf', 'qpdf version 12.4.2\nRun qpdf --copyright to see copyright')).toBe('12.4.2');
    expect(parseToolVersion('rtk', 'rtk 1.3.0\n')).toBe('1.3.0');
    expect(parseToolVersion('rtk', 'error: 0xc0000135')).toBeNull();
  });
});

describe('检测与安装', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-tools-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** 假的程序执行器：把文件内容当作它打印的版本信息 */
  function fakeIo(systemOutput: Record<string, { status: number; output: string }> = {}) {
    const read = (cmd: string) =>
      path.isAbsolute(cmd) ? (fs.existsSync(cmd) ? { status: 0, output: fs.readFileSync(cmd, 'utf8') } : null) : (systemOutput[cmd] ?? null);
    const probe = vi.fn<ToolIo['probe']>((cmd) => read(cmd));
    const run: ToolIo['run'] = async (cmd) => {
      const r = read(cmd);
      return { code: r?.status ?? -1, stdout: r?.output ?? '', stderr: '' };
    };
    return { probe, run };
  }

  /** 用系统 tar 打一个真的压缩包 */
  function pack(name: string, files: Record<string, string>): Buffer {
    const dir = fs.mkdtempSync(path.join(root, 'src-'));
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
    const top = fs.readdirSync(dir);
    const out = path.join(root, name);
    const flags = name.endsWith('.zip') ? ['-a', '-cf'] : ['-czf'];
    const r = spawnSync(tarBin(), [...flags, out, '-C', dir, ...top]);
    expect(r.status).toBe(0);
    const bytes = fs.readFileSync(out);
    fs.rmSync(out);
    fs.rmSync(dir, { recursive: true, force: true });
    return bytes;
  }

  function mockFetch(rel: unknown, files: Record<string, Buffer | string>) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://api.github.com/')) return new Response(JSON.stringify(rel));
      const body = files[url.split('/').pop()!];
      return body === undefined ? new Response('', { status: 404 }) : new Response(new Uint8Array(Buffer.from(body)));
    }) as unknown as typeof globalThis.fetch;
  }

  const context = (fetchFn: typeof globalThis.fetch, platform: NodeJS.Platform, signal = new AbortController().signal): DepContext => ({
    root, fetchFn, signal, platform, arch: 'x64', env: {}, log: () => {},
  });

  const leftovers = () => (fs.existsSync(path.join(root, 'cache')) ? fs.readdirSync(path.join(root, 'cache')) : []);

  it.each(['darwin', 'linux'] as const)('Poppler / qpdf 在 %s 上不托管，提示系统包，且不联网', async (platform) => {
    const deps = createToolDeps(fakeIo());
    const fetchFn = vi.fn() as unknown as typeof globalThis.fetch;
    for (const [dep, brew, apt] of [
      [deps.poppler, 'brew install poppler', 'apt install poppler-utils'],
      [deps.qpdf, 'brew install qpdf', 'apt install qpdf'],
    ] as const) {
      expect(dep.managed(platform)).toBe(false);
      const err = await dep.install(context(fetchFn, platform)).then(() => '', (e: Error) => e.message);
      expect(err).toContain(brew);
      expect(err).toContain(apt);
      expect(await dep.latest!(fetchFn, platform, 'x64')).toBeNull();
    }
    expect(fetchFn).not.toHaveBeenCalled();
    expect(deps.pandoc.managed(platform)).toBe(true);
    expect(deps.rtk.managed(platform)).toBe(true);
  });

  it('不托管的平台按 PATH 找系统里的程序（旧版 pdftotext -v 退出码 99 也算）', () => {
    const io = fakeIo({ pdftotext: { status: 99, output: '\npdftotext version 22.02.0\n' } });
    const deps = createToolDeps(io);
    const env = { PATH: '/usr/bin' };
    expect(deps.poppler.detect(root, env, 'linux')).toEqual({ installed: true, version: '22.02.0', system: true });
    expect(io.probe).toHaveBeenCalledWith('pdftotext', ['-v'], env);
    expect(deps.qpdf.detect(root, env, 'linux')).toEqual({ installed: false, version: null });
  });

  it('托管的平台只认包目录里的，不拿 PATH 上的充数', () => {
    const deps = createToolDeps(fakeIo({ pdftotext: { status: 0, output: 'pdftotext version 4.00' } }));
    expect(deps.poppler.detect(root, {}, 'win32')).toEqual({ installed: false, version: null });
  });

  it('默认执行器在 PATH 上找不到时返回未安装，不抛错', () => {
    const deps = createToolDeps();
    const empty = { PATH: root, Path: root };
    expect(deps.poppler.detect(root, empty, 'linux')).toEqual({ installed: false, version: null });
  });

  it('binDirs 读 .bin-dir；没有记录或指到外面时用默认位置', () => {
    const { poppler, rtk } = createToolDeps(fakeIo());
    const base = path.join(root, 'tools', 'poppler');
    expect(poppler.binDirs(root, 'win32')).toEqual([path.join(base, 'bin')]);
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, '.bin-dir'), 'poppler-26.09.0/Library/bin\n');
    expect(poppler.binDirs(root, 'win32')).toEqual([path.join(base, 'poppler-26.09.0', 'Library', 'bin')]);
    for (const bad of ['../../..', '..', path.resolve(root, '..')]) {
      fs.writeFileSync(path.join(base, '.bin-dir'), bad);
      expect(poppler.binDirs(root, 'win32')).toEqual([path.join(base, 'bin')]);
      expect(poppler.detect(root, {}, 'win32').installed).toBe(false);
    }
    expect(rtk.binDirs(root, 'win32')).toEqual([path.join(root, 'bin')]);
  });

  it('latest 读 releases/latest；没有适用资产返回 null', async () => {
    const { pandoc, qpdf } = createToolDeps(fakeIo());
    const fetchFn = mockFetch(PANDOC, {});
    expect(await pandoc.latest!(fetchFn, 'linux', 'x64')).toBe('3.14');
    expect(vi.mocked(fetchFn).mock.calls[0]![0]).toBe('https://api.github.com/repos/jgm/pandoc/releases/latest');
    expect(await pandoc.latest!(fetchFn, 'linux', 'ia32')).toBeNull();
    const exeOnly = mockFetch(release('v13.0.0', ['qpdf-13.0.0-msvc64.exe']), {});
    expect(await qpdf.latest!(exeOnly, 'win32', 'x64')).toBeNull();
    await expect(qpdf.install(context(exeOnly, 'win32'))).rejects.toThrow('免安装包');
  });

  it('Pandoc：下载、解包、试跑、整体换上；更新失败时旧的原样保留', async () => {
    const deps = createToolDeps(fakeIo());
    const name = 'pandoc-3.14-linux-amd64.tar.gz';
    const archive = pack(name, { 'pandoc-3.14/bin/pandoc': 'pandoc 3.14\n' });
    await deps.pandoc.install(context(mockFetch(release('3.14', [name], { [name]: sha(archive) }), { [name]: archive }), 'linux'));
    expect(deps.pandoc.detect(root, {}, 'linux')).toEqual({ installed: true, version: '3.14' });
    expect(deps.pandoc.binDirs(root, 'linux')).toEqual([path.join(root, 'tools', 'pandoc', 'pandoc-3.14', 'bin')]);
    expect(leftovers()).toEqual([]);

    // 校验值不对
    const wrong = mockFetch(release('3.14', [name], { [name]: 'f'.repeat(64) }), { [name]: archive });
    await expect(deps.pandoc.install(context(wrong, 'linux'))).rejects.toThrow('校验失败');
    // 解出来的程序跑不起来
    const broken = pack(name, { 'pandoc-9.9/bin/pandoc': 'segfault' });
    await expect(deps.pandoc.install(context(mockFetch(release('9.9', [name]), { [name]: broken }), 'linux'))).rejects.toThrow('运行不起来');
    // 包里没有这个程序
    const empty = pack(name, { 'pandoc-9.9/README': 'x' });
    await expect(deps.pandoc.install(context(mockFetch(release('9.9', [name]), { [name]: empty }), 'linux'))).rejects.toThrow('没有找到 pandoc');

    expect(deps.pandoc.detect(root, {}, 'linux')).toEqual({ installed: true, version: '3.14' });
    expect(fs.readdirSync(path.join(root, 'tools'))).toEqual(['pandoc']);
    expect(leftovers()).toEqual([]);
  });

  it('rtk：对过 checksums.txt 后装到 bin/，更新时替换，不碰 bin/ 里别的文件', async () => {
    const deps = createToolDeps(fakeIo());
    const name = 'rtk-x86_64-unknown-linux-musl.tar.gz';
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'uv'), 'keep');
    const install = async (version: string, sums?: (archive: Buffer) => string) => {
      const archive = pack(name, { rtk: `rtk ${version}\n` });
      const files = { [name]: archive, 'checksums.txt': sums ? sums(archive) : `${sha(archive)}  ${name}\n` };
      await deps.rtk.install(context(mockFetch(release(`v${version}`, [name, 'checksums.txt']), files), 'linux'));
    };
    await install('1.2.0');
    await install('1.3.0');
    expect(deps.rtk.detect(root, {}, 'linux')).toEqual({ installed: true, version: '1.3.0' });
    expect(fs.readdirSync(path.join(root, 'bin')).sort()).toEqual(['rtk', 'uv']);

    await expect(install('1.4.0', () => `${'0'.repeat(64)}  ${name}\n`)).rejects.toThrow('校验失败');
    await expect(install('1.4.0', () => `${'0'.repeat(64)}  other\n`)).rejects.toThrow('校验清单里没有');
    const noList = pack(name, { rtk: 'rtk 1.4.0' });
    await expect(deps.rtk.install(context(mockFetch(release('v1.4.0', [name]), { [name]: noList }), 'linux'))).rejects.toThrow('checksums.txt');
    expect(deps.rtk.detect(root, {}, 'linux').version).toBe('1.3.0');
    expect(leftovers()).toEqual([]);
  });

  // 只有 Windows 的系统 tar（bsdtar）能打、能解 zip
  it.runIf(process.platform === 'win32')('Poppler：把 pdftotext.exe 所在目录记到 .bin-dir', async () => {
    const deps = createToolDeps(fakeIo());
    const name = 'Release-26.09.0-0.zip';
    const archive = pack(name, { 'poppler-26.09.0/Library/bin/pdftotext.exe': 'pdftotext version 26.09.0\n' });
    await deps.poppler.install(context(mockFetch(release('v26.09.0-0', [name], { [name]: sha(archive) }), { [name]: archive }), 'win32'));
    const dir = path.join(root, 'tools', 'poppler');
    expect(fs.readFileSync(path.join(dir, '.bin-dir'), 'utf8').trim()).toBe('poppler-26.09.0/Library/bin');
    expect(deps.poppler.binDirs(root, 'win32')).toEqual([path.join(dir, 'poppler-26.09.0', 'Library', 'bin')]);
    expect(deps.poppler.detect(root, {}, 'win32')).toEqual({ installed: true, version: '26.09.0' });
  });

  it('已取消时不发请求', async () => {
    const ac = new AbortController();
    ac.abort();
    const fetchFn = vi.fn() as unknown as typeof globalThis.fetch;
    await expect(createToolDeps(fakeIo()).pandoc.install(context(fetchFn, 'linux', ac.signal))).rejects.toThrow('已取消');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
