import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProxyKernelAdapter } from '../../components/proxyKernel.js';
import { KernelInstall } from './install.js';

vi.mock('./net.js', () => ({
  withBootstrap: async (_opts: unknown, run: (fetch: typeof globalThis.fetch) => Promise<unknown>) => ({
    via: 'fixture',
    value: await run(async () => Response.json({
      tag_name: 'v2.0.0',
      assets: [{ name: 'Xray-windows-64.zip', browser_download_url: 'https://example.invalid/x.zip', digest: 'sha256:' + 'a'.repeat(64) }],
    })),
  }),
}));

vi.mock('../../pack/fetchFile.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../pack/fetchFile.js')>(),
  downloadFile: async () => 'a'.repeat(64),
  extractArchive: async (_file: string, out: string) => fs.writeFileSync(path.join(out, 'xray.exe'), 'new'),
}));

describe('KernelInstall', () => {
  let root: string;
  let install: KernelInstall;
  let adapter: ReturnType<typeof createProxyKernelAdapter>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-install-'));
    install = new KernelInstall('xray', { root: () => root, platform: 'win32', arch: 'x64' });
    adapter = createProxyKernelAdapter(install, { busy: () => 0, beforeReplace: async () => {} });
  });

  function seedOld() {
    fs.mkdirSync(install.dir());
    fs.writeFileSync(install.binPath(), 'old');
    fs.writeFileSync(path.join(install.dir(), 'meta.json'), JSON.stringify({ version: '1.0.0' }));
  }

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('替换失败保留旧内核和版本，清理临时文件', async () => {
    seedOld();
    const dest = install.binPath();
    const error = Object.assign(new Error('rename denied'), { code: 'EPERM' });
    const rename = fs.renameSync;
    let failed = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (!failed && from === dest + '.new' && to === dest) {
        failed = true;
        throw error;
      }
      rename(from, to);
    });

    await expect(adapter.update()).rejects.toBe(error);
    expect.soft(await adapter.info()).toMatchObject({ installed: true, version: '1.0.0', job: { kind: 'update', state: 'failed' } });
    expect.soft(fs.existsSync(dest + '.new')).toBe(false);
    expect(fs.readFileSync(dest, 'utf8')).toBe('old');
  });

  it.each(['首次安装', '更新'])('%s成功写入内核并记录新版本', async (mode) => {
    if (mode === '更新') seedOld();
    await adapter.update();
    expect(await adapter.info()).toMatchObject({ installed: true, version: '2.0.0', job: null });
    expect(fs.readFileSync(install.binPath(), 'utf8')).toBe('new');
    expect(fs.existsSync(install.binPath() + '.new')).toBe(false);
  });
});
