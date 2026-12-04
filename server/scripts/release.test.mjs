import { describe, expect, it } from 'vitest';
import { plan, touches } from './release.mjs';

describe('服务端发版计划', () => {
  const tags = ['v0.1.49', 'windows-v0.1.63', 'server-v0.1.50', 'server-v0.1.9'];

  it('以 server-v* 与 v* 中最大者为基线，补丁号 + 1', () => {
    const r = plan({ tags, changedSince: () => ['server/src/http.ts'] });
    expect(r).toMatchObject({ build: true, version: '0.1.51', tag: 'server-v0.1.51', base: 'server-v0.1.50' });
  });

  it('只有 v* 标签时从它起步，客户端端标签不参与', () => {
    const r = plan({ tags: ['v0.1.49', 'windows-v0.1.63'], changedSince: () => ['web/src/a.tsx'] });
    expect(r).toMatchObject({ build: true, tag: 'server-v0.1.50', base: 'v0.1.49' });
  });

  it('基线之后没改服务端相关文件就跳过，强制时照发', () => {
    const changedSince = () => ['client/src/main.ts', 'server/README.md', '.github/workflows/release.yml'];
    expect(plan({ tags, changedSince }).build).toBe(false);
    expect(plan({ tags, changedSince, force: true }).build).toBe(true);
  });

  it('没有任何标签时发 0.1.0', () => {
    expect(plan({ tags: [], changedSince: () => [] })).toMatchObject({ build: true, tag: 'server-v0.1.0' });
  });

  it('touches 只认服务端包相关路径', () => {
    for (const f of ['server/src/a.ts', 'shared/src/b.ts', 'web/index.html', 'package.json', 'package-lock.json']) {
      expect(touches(f)).toBe(true);
    }
    for (const f of ['client/src/a.ts', 'docs/x.md', 'web/README.md', 'tailnet/go.mod', 'server-dist.yml']) {
      expect(touches(f)).toBe(false);
    }
  });
});
