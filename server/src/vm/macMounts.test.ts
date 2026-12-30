import { describe, expect, it, vi } from 'vitest';
import { planMacMounts, sameMacGrants, type MacGrant } from './macMounts.ts';
import { macPaths } from './paths.ts';

vi.mock('node:os', () => ({ homedir: () => '/Users/test' }));
vi.mock('node:fs/promises', () => ({
  lstat: async (path: string) => ({ dev: 1n, ino: 2n, isDirectory: () => !path.endsWith('/link') }),
  realpath: async (path: string) => path.endsWith('/alias') ? '/elsewhere' : path,
  mkdir: async () => { throw new Error('unexpected creation'); },
  rmdir: async () => {},
}));

const data = '/Users/test/.cosyee';
const project = '/Volumes/Work/工程 A';
const grant = (host: string, guest = host, mode: 'ro' | 'rw' = 'ro'): MacGrant =>
  ({ key: 'a', mount: { host, guest, mode } });

describe('macOS virtiofs', () => {
  it('keeps project paths and grants only the selected account directory', async () => {
    const site = grant(data + '/engine-isolated/accounts/claude/a', '/storage', 'rw');
    const cwd = grant(project);
    expect(macPaths.toHost(macPaths.toGuest(project))).toBe(project);
    const plan = await planMacMounts([site, cwd], data);
    expect(plan.shares).toEqual([
      { tag: expect.stringMatching(/^cy-[a-f0-9]{28}$/), hostPath: site.mount.host, readOnly: false },
      { tag: expect.stringMatching(/^cy-[a-f0-9]{28}$/), hostPath: project, readOnly: true },
    ]);
    expect((await plan.prepare('a', site.mount, true)).tag).toBe(plan.shares[0].tag);
    expect((await plan.prepare('a', cwd.mount, false)).tag).toBe(plan.shares[1].tag);
    expect(plan.revision).toBe((await planMacMounts([cwd, site], data)).revision);
    expect(plan.revision).not.toBe((await planMacMounts([site], data)).revision);
    for (const attempt of [plan.prepare('b', cwd.mount, false), plan.prepare('a', site.mount, false),
      plan.prepare('a', { ...cwd.mount, mode: 'rw' }, false), plan.prepare('a', grant(project + '/child').mount, false)]) {
      await expect(attempt).rejects.toMatchObject({ code: 'CONFLICT' });
    }
  });

  it('checks full revisions without revoking another account', async () => {
    const record = grant('/Users/test/.claude/projects/-Volumes-Work', '/home/self/.claude/projects/-Volumes-Work', 'rw');
    const other = { ...grant('/Volumes/Work/other'), key: 'b' };
    const before = await planMacMounts([record, other], data);
    const after = await planMacMounts([other], data);
    expect(sameMacGrants(before, after, 'a')).toBe(false);
    expect(sameMacGrants(before, after, 'b')).toBe(true);
  });

  it('rejects broad roots, nested or mismatched paths and links before directory creation', async () => {
    for (const path of ['/', '/Users', '/Users/test', '/users/TEST', '/Volumes/Work', 'C:/x', '/a/../b',
      data + '/logs', '/Users/test/.claude/sessions', '/Users/test/.claude/projects', '/Users/test/.codex/auth',
      '/Users/test/.ssh', '/Users/test/Library/Keychains', data, data + '/engine-isolated/accounts',
      project + '/link/child', project + '/alias']) {
      const item = grant(path);
      item.mount.create = true;
      await expect(planMacMounts([item], data)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(planMacMounts([grant(project, '/storage')], data)).rejects.toThrow();
    await expect(planMacMounts([grant(project), grant(project + '/sub')], data)).rejects.toThrow();
  });
});
