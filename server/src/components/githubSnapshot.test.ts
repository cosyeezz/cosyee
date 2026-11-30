import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadSnapshot, fetchGitHubTree, latestCommitForPath, readSnapshotVersion } from './githubSnapshot.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-snapshot-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const BINARY = new Uint8Array([0, 0xff, 0xfe, 0x80, 13, 10]);

const blob = (p: string, size = 6) => ({ path: p, type: 'blob', size });

const mockFetch = (tree: unknown[], body: (url: string) => BodyInit = () => BINARY) =>
  vi.fn<typeof fetch>(async (u) => {
    const url = String(u);
    if (url.startsWith('https://api.github.com/')) return new Response(JSON.stringify({ tree }));
    return new Response(body(url));
  });

const run = (fetchFn: typeof fetch, extra: Partial<Parameters<typeof downloadSnapshot>[0]> = {}) =>
  downloadSnapshot({ fetchFn, repo: 'owner/name', ref: 'v1.0.0', prefix: 'data', dest: path.join(dir, 'out'), version: '1.0.0', ...extra });

const seedOld = () => {
  fs.mkdirSync(path.join(dir, 'out'));
  fs.writeFileSync(path.join(dir, 'out', 'old.txt'), '旧');
};

/** 失败后：旧目录原样，没有临时目录或备份残留 */
const expectUntouched = () => {
  expect(fs.readdirSync(dir)).toEqual(['out']);
  expect(fs.readdirSync(path.join(dir, 'out'))).toEqual(['old.txt']);
};

describe('fetchGitHubTree', () => {
  it('只返回 prefix/ 下的 blob', async () => {
    const f = mockFetch([blob('data/a.md'), { path: 'data/sub', type: 'tree' }, blob('database/x'), blob('data'), { path: 'data/n', type: 'blob' }]);
    await expect(fetchGitHubTree({ fetchFn: f, repo: 'owner/name', ref: 'feature/x', prefix: 'data' })).resolves.toEqual([
      { path: 'data/a.md', size: 6 },
      { path: 'data/n', size: null },
    ]);
    expect(f.mock.calls[0]![0]).toBe('https://api.github.com/repos/owner/name/git/trees/feature%2Fx?recursive=1');
  });

  it('repo / ref 格式不对时不发请求', async () => {
    const f = mockFetch([]);
    for (const repo of ['name', 'owner/..', 'a/b/c', 'owner/na?me']) {
      await expect(fetchGitHubTree({ fetchFn: f, repo, ref: 'main', prefix: 'data' })).rejects.toThrow('仓库名格式不对');
    }
    for (const ref of ['', '../x', 'a..b', '/main', 'main/', 'a b', 'a?x=1', '-x']) {
      await expect(fetchGitHubTree({ fetchFn: f, repo: 'owner/name', ref, prefix: 'data' })).rejects.toThrow('ref 格式不对');
    }
    expect(f).not.toHaveBeenCalled();
  });

  it('取消信号传给请求', async () => {
    const ac = new AbortController();
    const f = vi.fn<typeof fetch>(async (_u, init) => {
      ac.abort();
      expect(init?.signal?.aborted).toBe(true);
      throw new Error('aborted');
    });
    await expect(run(f, { signal: ac.signal })).rejects.toThrow('已取消');
  });
});

describe('downloadSnapshot', () => {
  it('下载（二进制原样）、写 .version、换掉旧目录', async () => {
    seedOld();
    const f = mockFetch([blob('data/core/SKILL.md'), blob('data/bin.dat')]);
    await expect(run(f, { required: ['core/SKILL.md'] })).resolves.toEqual({ files: 2 });
    const out = path.join(dir, 'out');
    expect(new Uint8Array(fs.readFileSync(path.join(out, 'bin.dat')))).toEqual(BINARY);
    expect(fs.existsSync(path.join(out, 'core', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(out, 'old.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(out, '.version'), 'utf8')).toBe('1.0.0\n');
    expect(readSnapshotVersion(out)).toBe('1.0.0');
    expect(fs.readdirSync(dir)).toEqual(['out']);
    expect(f.mock.calls[1]![0]).toBe('https://raw.githubusercontent.com/owner/name/v1.0.0/data/core/SKILL.md');
  });

  it('required 缺失时报错，不下载', async () => {
    seedOld();
    const f = mockFetch([blob('data/a.md')]);
    await expect(run(f, { required: ['core/SKILL.md'] })).rejects.toThrow('v1.0.0 里没有 data/core/SKILL.md');
    expect(f).toHaveBeenCalledTimes(1);
    expectUntouched();
  });

  it('跳过危险、过深、pathAllow 不允许和过大的文件', async () => {
    const f = mockFetch([
      blob('data/ok.md'),
      blob('data/1/2/3/4/5/6.md'),
      blob('data/../evil.md'),
      blob('data/a/../../evil.md'),
      blob('data//etc/passwd'),
      blob('/data/abs.md'),
      blob('data/a\\..\\evil.md'),
      blob('data/C:/evil.md'),
      blob('data/.version'),
      blob('data/1/2/3/4/5/6/7.md'),
      blob('data/skip.bin'),
      blob('data/big.md', 101),
    ]);
    await expect(run(f, { pathAllow: /\.(md|version)$/g, limits: { fileMax: 100, totalMax: 1000, filesMax: 20 } })).resolves.toEqual({
      files: 2,
    });
    expect(f.mock.calls.slice(1).map((c) => String(c[0]).split('/v1.0.0/')[1])).toEqual(['data/ok.md', 'data/1/2/3/4/5/6.md']);
    expect(fs.readdirSync(dir)).toEqual(['out']);
    expect(fs.readdirSync(path.join(dir, 'out')).sort()).toEqual(['.version', '1', 'ok.md']);
  });

  it.each([
    ['文件太多', { fileMax: 100, totalMax: 1000, filesMax: 1 }, 6],
    ['文件总量过大', { fileMax: 100, totalMax: 11, filesMax: 10 }, 6],
    // 清单里的体积偏小，实际响应超过单文件上限
    ['响应体积超出限制', { fileMax: 5, totalMax: 1000, filesMax: 10 }, 1],
  ])('超限报错：%s', async (message, limits, size) => {
    seedOld();
    await expect(run(mockFetch([blob('data/a', size > 5 ? 1 : size), blob('data/b', 1)]), { limits })).rejects.toThrow(message);
    expectUntouched();
  });

  it('下载出错时旧目录保留', async () => {
    seedOld();
    const f = vi.fn<typeof fetch>(async (u) =>
      String(u).startsWith('https://api.github.com/')
        ? new Response(JSON.stringify({ tree: [blob('data/a')] }))
        : new Response('x', { status: 500 }),
    );
    await expect(run(f)).rejects.toThrow('下载失败（HTTP 500）');
    expectUntouched();
  });

  it('替换失败时挪回旧目录，不留临时目录', async () => {
    seedOld();
    const dest = path.join(dir, 'out');
    const real = fs.renameSync;
    let failed = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      // 只让「临时目录 → dest」这一步失败一次，挪开和挪回照常
      if (!failed && to === dest) {
        failed = true;
        throw new Error('rename failed');
      }
      real(from, to);
    });
    await expect(run(mockFetch([blob('data/a')]))).rejects.toThrow('rename failed');
    expect(failed).toBe(true);
    expectUntouched();
  });
});

describe('readSnapshotVersion', () => {
  it('没有或为空返回 null', () => {
    expect(readSnapshotVersion(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, '.version'), '\n');
    expect(readSnapshotVersion(dir)).toBeNull();
  });
});

describe('latestCommitForPath', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const json = (data: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(data)));

  it('解析 sha、短 sha 和时间；ref 给出时带 sha 参数', async () => {
    const f = json([{ sha, commit: { committer: { date: '2026-01-02T03:04:05Z' } } }]);
    await expect(latestCommitForPath({ fetchFn: f, repo: 'owner/name', path: 'a/b' })).resolves.toEqual({
      sha,
      short: '0123456',
      date: '2026-01-02T03:04:05Z',
    });
    await latestCommitForPath({ fetchFn: f, repo: 'owner/name', path: 'a/b', ref: 'main' });
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      'https://api.github.com/repos/owner/name/commits?path=a%2Fb&per_page=1',
      'https://api.github.com/repos/owner/name/commits?path=a%2Fb&per_page=1&sha=main',
    ]);
  });

  it('没有时间时为 null；空列表或格式不对时报错', async () => {
    const call = (data: unknown) => latestCommitForPath({ fetchFn: json(data), repo: 'owner/name', path: 'a' });
    await expect(call([{ sha }])).resolves.toMatchObject({ date: null });
    await expect(call([])).rejects.toThrow('没有找到');
    await expect(call({})).rejects.toThrow('提交记录格式不对');
    await expect(call([{ sha: 'abc' }])).rejects.toThrow('提交记录格式不对');
  });
});
