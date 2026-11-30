import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupStaleWorkDirs,
  downloadWithRetry,
  fetchChecksum,
  LIBREOFFICE_STABLE,
  libreofficeDep,
  libreofficeMsiUrl,
  parseLibreOfficeVersions,
  parseSofficeVersion,
  parseTesseractVersion,
  pickTesseractInstaller,
  preparePortableLayout,
  tesseractDep,
} from './heavy.js';
import type { DepContext } from '../types.js';

const LISTING = `<a href="?C=N;O=D">Name</a><a href="/libreoffice/">Parent</a>
<a href="25.8.7/">25.8.7/</a> <a href="26.2.7/">26.2.7/</a> <a href="26.8.10/">26.8.10/</a> <a href="26.8.3/">26.8.3/</a>`;

const asset = (name: string, digest: string | null = null) => ({
  name,
  digest,
  browser_download_url: `https://github.com/tesseract-ocr/tesseract/releases/download/x/${name}`,
});

const RELEASES = [
  { assets: [] },
  { prerelease: true, assets: [asset('tesseract-ocr-w64-setup-6.0.0.20270101.exe')] },
  { draft: true, assets: [asset('tesseract-ocr-w64-setup-6.0.1.20270102.exe')] },
  { assets: [asset('tesseract-ocr-w64-setup-5.5.0.20241111.exe')] },
  { assets: [asset('tesseract-ocr-w64-setup-5.5.3.20260724.exe', `sha256:${'AB'.repeat(32)}`)] },
  { assets: [asset('tesseract-ocr-w32-setup-9.9.9.exe'), asset('source.zip')] },
];

const mockFetch = (routes: Record<string, string>) =>
  vi.fn(async (input: string | URL | Request) => {
    const body = routes[String(input)];
    return body === undefined ? new Response('', { status: 404 }) : new Response(body);
  }) as unknown as typeof globalThis.fetch;

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-heavy-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const ctx = (platform: NodeJS.Platform, fetchFn: typeof globalThis.fetch): DepContext => ({
  root: tmp,
  fetchFn,
  log: () => {},
  signal: new AbortController().signal,
  platform,
  arch: 'x64',
  env: { PATH: '' },
});

describe('Tesseract 版本', () => {
  it('跳过没有安装包、预发布和草稿的 release，取版本最高的 64 位安装包', () => {
    expect(pickTesseractInstaller(RELEASES)).toEqual({
      version: '5.5.3.20260724',
      url: 'https://github.com/tesseract-ocr/tesseract/releases/download/x/tesseract-ocr-w64-setup-5.5.3.20260724.exe',
      sha256: 'ab'.repeat(32),
    });
    expect(pickTesseractInstaller({ message: 'rate limit' })).toBeNull();
    expect(pickTesseractInstaller([{ assets: [] }])).toBeNull();
  });

  it('latest 与 --version 的版本口径一致', async () => {
    const fetchFn = mockFetch({
      'https://api.github.com/repos/tesseract-ocr/tesseract/releases?per_page=30': JSON.stringify(RELEASES),
    });
    expect(await tesseractDep.latest!(fetchFn, 'win32', 'x64')).toBe('5.5.3.20260724');
    expect(parseTesseractVersion('tesseract v5.5.3.20260724\n leptonica-1.87.0')).toBe('5.5.3.20260724');
    expect(parseTesseractVersion('tesseract 5.3.4\r\n')).toBe('5.3.4');
  });
});

describe('LibreOffice 版本', () => {
  it('解析目录列表并按数值从新到旧排', () => {
    expect(parseLibreOfficeVersions(LISTING)).toEqual(['26.8.10', '26.8.3', '26.2.7', '25.8.7']);
    expect(parseLibreOfficeVersions('<html></html>')).toEqual([]);
  });

  it('拼 MSI 地址', () => {
    expect(libreofficeMsiUrl('26.8.3')).toBe(
      'https://download.documentfoundation.org/libreoffice/stable/26.8.3/win/x86_64/LibreOffice_26.8.3_Win_x86-64.msi',
    );
  });

  it('latest 读目录列表；解析不到时报错', async () => {
    expect(await libreofficeDep.latest!(mockFetch({ [LIBREOFFICE_STABLE]: LISTING }), 'win32', 'x64')).toBe('26.8.10');
    await expect(libreofficeDep.latest!(mockFetch({ [LIBREOFFICE_STABLE]: '' }), 'win32', 'x64')).rejects.toThrow('版本号');
  });

  it('soffice --version 归一成三段版本号', () => {
    expect(parseSofficeVersion('LibreOffice 26.8.3.1 861effc5\r\n')).toBe('26.8.3');
    expect(parseSofficeVersion('LibreOffice 24.2.7.2 420(Build:2)')).toBe('24.2.7');
  });

  it('解包后把自带字体挪进 share，用户配置改到安装目录里', () => {
    fs.mkdirSync(path.join(tmp, 'Fonts'));
    fs.writeFileSync(path.join(tmp, 'Fonts', 'Carlito-Regular.ttf'), 'f');
    fs.mkdirSync(path.join(tmp, 'program'));
    const ini = path.join(tmp, 'program', 'bootstrap.ini');
    fs.writeFileSync(ini, '[Bootstrap]\r\nUserInstallation=$SYSUSERCONFIG/LibreOffice/4\r\nProductKey=LibreOffice 26.8\r\n');
    preparePortableLayout(tmp);
    expect(fs.existsSync(path.join(tmp, 'share', 'fonts', 'truetype', 'Carlito-Regular.ttf'))).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'Fonts'))).toBe(false);
    expect(fs.readFileSync(ini, 'utf8')).toBe('[Bootstrap]\r\nUserInstallation=$ORIGIN/../profile\r\nProductKey=LibreOffice 26.8\r\n');
    fs.writeFileSync(ini, '[Bootstrap]\n');
    expect(() => preparePortableLayout(tmp)).toThrow('UserInstallation');
  });

  it('校验值：优先 sha256，404 时退到 md5，都没有返回 null', async () => {
    const url = libreofficeMsiUrl('26.8.3');
    const sha = 'a'.repeat(64);
    const md5 = 'b'.repeat(32);
    expect(await fetchChecksum(mockFetch({ [`${url}.sha256`]: `${sha}  x.msi\n`, [`${url}.md5`]: md5 }), url)).toEqual({ algo: 'sha256', hex: sha });
    expect(await fetchChecksum(mockFetch({ [`${url}.md5`]: `${md5}  x.msi` }), url)).toEqual({ algo: 'md5', hex: md5 });
    expect(await fetchChecksum(mockFetch({}), url)).toBeNull();
    await expect(fetchChecksum(mockFetch({ [`${url}.sha256`]: '<html>' }), url)).rejects.toThrow('格式');
    const broken = (async () => new Response('', { status: 503 })) as unknown as typeof globalThis.fetch;
    await expect(fetchChecksum(broken, url)).rejects.toThrow('503');
  });
});

describe('下载重试', () => {
  const url = libreofficeMsiUrl('26.8.3');

  it('中途断开后重下成功', async () => {
    let n = 0;
    const fetchFn = (async () => {
      if (++n === 1) throw new TypeError('terminated');
      return new Response('data');
    }) as unknown as typeof globalThis.fetch;
    const dest = path.join(tmp, 'a.msi');
    await downloadWithRetry({ fetchFn, url, dest });
    expect(n).toBe(2);
    expect(fs.readFileSync(dest, 'utf8')).toBe('data');
  });

  it('次数用完报错；已取消则不再重试', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('terminated');
    });
    const options = { fetchFn: fetchFn as unknown as typeof globalThis.fetch, url, dest: path.join(tmp, 'b.msi') };
    await expect(downloadWithRetry(options)).rejects.toThrow('已尝试 3 次');
    expect(fetchFn).toHaveBeenCalledTimes(3);
    fetchFn.mockClear();
    const ac = new AbortController();
    ac.abort();
    await expect(downloadWithRetry({ ...options, signal: ac.signal })).rejects.toThrow('已取消');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('非 Windows', () => {
  it.each([
    [tesseractDep, /brew install tesseract.*apt install tesseract-ocr/],
    [libreofficeDep, /brew install --cask libreoffice.*apt install libreoffice/],
  ])('$id 不托管，install 提示用系统包且不联网', async (dep, hint) => {
    for (const platform of ['darwin', 'linux'] as const) {
      const fetchFn = vi.fn() as unknown as typeof globalThis.fetch;
      expect(dep.managed(platform)).toBe(false);
      await expect(dep.install(ctx(platform, fetchFn))).rejects.toThrow(hint);
      expect(await dep.latest!(fetchFn, platform, 'x64')).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();
    }
    expect(dep.managed('win32')).toBe(true);
  });

  it('PATH 上没有时 detect 返回未安装，也不设环境变量', () => {
    // linux 分支没有固定的常见安装目录，结果不受本机影响
    for (const dep of [tesseractDep, libreofficeDep]) {
      expect(dep.detect(tmp, { PATH: tmp }, 'linux')).toEqual({ installed: false, version: null });
    }
    expect(tesseractDep.env!(tmp, 'win32')).toEqual({});
  });
});

describe('Windows 托管位置', () => {
  it('binDirs 指向包目录；装好后 detect 读版本标记、env 给出 TESSDATA_PREFIX', () => {
    const program = path.join(tmp, 'tools', 'libreoffice', 'program');
    expect(libreofficeDep.binDirs(tmp, 'win32')).toEqual([program]);
    expect(libreofficeDep.pathLast).toBe(true);
    expect(tesseractDep.pathLast).toBeUndefined();
    fs.mkdirSync(program, { recursive: true });
    fs.writeFileSync(path.join(program, 'soffice.exe'), '');
    fs.writeFileSync(path.join(program, '..', 'cosyee-version.txt'), '26.8.3\n');
    expect(libreofficeDep.detect(tmp, { PATH: '' }, 'win32')).toEqual({ installed: true, version: '26.8.3' });

    const tess = path.join(tmp, 'tools', 'tesseract');
    expect(tesseractDep.binDirs(tmp, 'win32')).toEqual([tess]);
    fs.mkdirSync(tess, { recursive: true });
    fs.writeFileSync(path.join(tess, 'tesseract.exe'), '');
    expect(tesseractDep.env!(tmp, 'win32')).toEqual({ TESSDATA_PREFIX: path.join(tess, 'tessdata') });
  });

  it('cleanupStaleWorkDirs 清理残留的 tools/.work-* 目录，不动其它目录', () => {
    const tools = path.join(tmp, 'tools');
    const staleLo = path.join(tools, '.work-libreoffice-1111');
    const staleTess = path.join(tools, '.work-tesseract-2222');
    const keep = path.join(tools, 'libreoffice');
    for (const d of [staleLo, staleTess, keep]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'x'), '1');
    }
    cleanupStaleWorkDirs(tmp, 'libreoffice');
    expect(fs.existsSync(staleLo)).toBe(false);
    expect(fs.existsSync(staleTess)).toBe(true);
    expect(fs.existsSync(keep)).toBe(true);

    cleanupStaleWorkDirs(tmp);
    expect(fs.existsSync(staleTess)).toBe(false);
    expect(fs.existsSync(keep)).toBe(true);
  });
});
