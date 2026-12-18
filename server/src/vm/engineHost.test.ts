import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { locateEngineHost } from './engineHost.ts';
import { tempDir } from './testkit.ts';

async function makeBundle(dir: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'host.mjs'), 'export {};\n');
}

describe('引擎宿主产物定位', () => {
  it('开发态按源码模块位置找到 server/dist/engine-host', async () => {
    const root = await tempDir('cosyee-engine-host-');
    try {
      const dist = join(root.path, 'server', 'dist', 'engine-host');
      await makeBundle(dist);
      const moduleUrl = pathToFileURL(join(root.path, 'server', 'src', 'vm', 'engineHost.ts')).href;
      expect(locateEngineHost(moduleUrl)).toBe(dist);
    } finally {
      await root.remove();
    }
  });

  it('打包态找到 server.mjs 同目录的 engine-host', async () => {
    const root = await tempDir('cosyee-engine-host-');
    try {
      const pkg = join(root.path, 'cosyee-server');
      const bundled = join(pkg, 'engine-host');
      await makeBundle(bundled);
      const moduleUrl = pathToFileURL(join(pkg, 'server.mjs')).href;
      expect(locateEngineHost(moduleUrl)).toBe(bundled);
    } finally {
      await root.remove();
    }
  });

  it('打包态与开发态同时存在时优先打包态', async () => {
    const root = await tempDir('cosyee-engine-host-');
    try {
      const pkg = join(root.path, 'apps', 'cosyee-server');
      const bundled = join(pkg, 'engine-host');
      const dev = join(root.path, 'dist', 'engine-host');
      await makeBundle(bundled);
      await makeBundle(dev);
      const moduleUrl = pathToFileURL(join(pkg, 'server.mjs')).href;
      expect(locateEngineHost(moduleUrl)).toBe(bundled);
    } finally {
      await root.remove();
    }
  });

  it('两种布局都缺失时报错并给出候选路径', async () => {
    const root = await tempDir('cosyee-engine-host-');
    try {
      const moduleUrl = pathToFileURL(join(root.path, 'cosyee-server', 'server.mjs')).href;
      expect(() => locateEngineHost(moduleUrl)).toThrowError(expect.objectContaining({ code: 'ENGINE_UNAVAILABLE' }));
      try {
        locateEngineHost(moduleUrl);
      } catch (err) {
        expect((err as Error).message).toContain('找不到引擎宿主产物');
        expect((err as Error).message).toContain(join('cosyee-server', 'engine-host'));
      }
    } finally {
      await root.remove();
    }
  });
});
