import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  factoryUpstreamRoot,
  SkillUpstreamManager,
  UPSTREAM_REQUIRED_FILES,
  UPSTREAM_REQUIRED_HEADINGS,
  validateUpstreamDir,
} from './upstream.js';

function makeValidFiles(extraNote = ''): { rel: string; content: Buffer }[] {
  const skillMd = [
    '---',
    'name: skill-creator',
    'description: official skill creator',
    '---',
    '# Skill Creator',
    ...UPSTREAM_REQUIRED_HEADINGS,
    extraNote,
  ].join('\n\n');
  return UPSTREAM_REQUIRED_FILES.map((rel) => ({
    rel,
    content: Buffer.from(rel === 'SKILL.md' ? skillMd : `# ${rel}\n`, 'utf8'),
  }));
}

describe('上游 skill-creator 收录与更新检查', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('仓库随包收录的 b0cbd3d 目录通过契约校验且含全部 18 个文件', () => {
    const root = factoryUpstreamRoot();
    expect(root).toBeTruthy();
    const skillDir = path.join(root!, 'skill-creator');
    expect(validateUpstreamDir(skillDir)).toEqual({ ok: true });
    const meta = JSON.parse(fs.readFileSync(path.join(root!, 'meta.json'), 'utf8')) as { commit: string; hash: string };
    expect(meta.commit).toMatch(/^b0cbd3d/);
    expect(meta.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('远端新版本契约校验通过：原子替换数据目录层并切换 source=upstream', async () => {
    const invalidCalls: { commit: string; reason: string }[] = [];
    const mgr = new SkillUpstreamManager({
      dataHome: tmp,
      disableNetwork: false,
      now: () => 2_000_000,
      onInvalid: (info) => invalidCalls.push(info),
      fetcher: {
        latestCommit: async () => 'b9e19e6000000000000000000000000000000000',
        downloadTree: async () => makeValidFiles('updated-v2'),
      },
    });
    expect(mgr.info().source).toBe('bundled');
    const next = await mgr.checkNow();
    expect(next.source).toBe('upstream');
    expect(next.commit).toBe('b9e19e6');
    expect(next.updatedAt).toBe(2_000_000);
    expect(next.error).toBeUndefined();
    expect(invalidCalls).toHaveLength(0);
    expect(fs.readFileSync(path.join(mgr.resolveActive().dir, 'SKILL.md'), 'utf8')).toContain('updated-v2');
  });

  it('远端新版本契约校验不通过：保留旧版、记 latest/error 并触发 onInvalid 上报', async () => {
    const invalidCalls: { commit: string; reason: string }[] = [];
    const mgr = new SkillUpstreamManager({
      dataHome: tmp,
      disableNetwork: false,
      now: () => 3_000_000,
      onInvalid: (info) => invalidCalls.push(info),
      fetcher: {
        latestCommit: async () => 'deadbeef00000000000000000000000000000000',
        // 缺少必需的 scripts/quick_validate.py
        downloadTree: async () => makeValidFiles().filter((f) => f.rel !== 'scripts/quick_validate.py'),
      },
    });
    const res = await mgr.checkNow();
    expect(res.source).toBe('bundled');
    expect(res.commit).toBe('b0cbd3d');
    expect(res.latest).toBe('deadbee');
    expect(res.error).toContain('quick_validate.py');
    expect(invalidCalls).toHaveLength(1);
    expect(invalidCalls[0]!.commit).toBe('deadbeef00000000000000000000000000000000');
  });

  it('网络失败只记 error，不触发 onInvalid 上报', async () => {
    const invalidCalls: { commit: string; reason: string }[] = [];
    const mgr = new SkillUpstreamManager({
      dataHome: tmp,
      disableNetwork: false,
      now: () => 4_000_000,
      onInvalid: (info) => invalidCalls.push(info),
      fetcher: {
        latestCommit: async () => {
          throw new Error('ECONNREFUSED');
        },
        downloadTree: async () => [],
      },
    });
    const res = await mgr.checkNow();
    expect(res.source).toBe('bundled');
    expect(res.error).toContain('ECONNREFUSED');
    expect(invalidCalls).toHaveLength(0);
  });
});
