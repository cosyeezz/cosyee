// M12：工具禁用、全局注入、档位（caveman）和运行中关闭 research 角色变化时，
// 压缩后重建进程并用上新参数；没压缩不重建；先压缩后改动在下一次压缩前不重建。
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CavemanLevel } from '../../toolkit/caveman.js';
import { cavemanLine } from '../../toolkit/caveman.js';
import { setUserAssetsRoot } from '../../evolve/userAssets.js';
import { crashFixture, SID, until, type Host } from './crashFixture.js';

const active: Array<ReturnType<typeof crashFixture>> = [];
afterEach(async () => {
  setUserAssetsRoot(null);
  while (active.length) await active.pop()!.dispose();
});

const mainStarts = (f: ReturnType<typeof crashFixture>) => f.starts().filter(s => !s.compactProc);

async function startIdleSession(f: ReturnType<typeof crashFixture>, h: Host) {
  h.send('先聊一句', undefined, true);
  await until(() => f.received().length === 1 && h.manager['runners'].get(SID)?.status === 'idle', '首回合结束');
}

async function runCompact(f: ReturnType<typeof crashFixture>, h: Host) {
  const before = f.received().length;
  h.send('/compact');
  await until(() => f.received().length === before + 1, '假 CLI 收到 /compact');
  f.release();
}

describe('M12 压缩后按需重建并用上新参数（真引擎路径 + 假 CLI）', () => {
  it('工具禁用（NotebookEdit）：没压缩不重建，压缩后重建并用上新 deny 列表', async () => {
    const f = crashFixture(); active.push(f);
    const h = f.boot();
    await startIdleSession(f, h);

    const firstRunner = h.manager['runners'].get(SID)!;
    const startsBefore = f.starts().length;
    expect(mainStarts(f).at(-1)?.settingsDeny ?? []).not.toContain('NotebookEdit');

    await h.manager.applyToolProfile({ tools: { NotebookEdit: false } }, 'live');
    expect(firstRunner.resetPending).toBe(true);

    // 没压缩前不重建：普通回合结束后仍复用原进程
    const recBefore = f.received().length;
    h.send('未压缩普通消息');
    await until(() => f.received().length === recBefore + 1 && h.manager['runners'].get(SID)?.status === 'idle', '未压缩回合结束');
    expect(h.manager['runners'].get(SID)).toBe(firstRunner);
    expect(f.starts().length).toBe(startsBefore);

    // 压缩后重建：旧 runner 关闭，新 runner 启动参数带上 NotebookEdit 禁用
    await runCompact(f, h);
    await until(() => {
      const r = h.manager['runners'].get(SID);
      return r !== undefined && r !== firstRunner && (mainStarts(f).at(-1)?.settingsDeny ?? []).includes('NotebookEdit');
    }, '压缩后重建并带上 NotebookEdit 禁用');
    expect(h.manager['runners'].get(SID)).not.toBe(firstRunner);
    expect(h.manager['runners'].get(SID)?.resetPending).toBe(false);
    expect(mainStarts(f).at(-1)?.settingsDeny ?? []).toContain('NotebookEdit');
  }, 30_000);

  it('停用工具后又恢复：压缩后不重建；启动时就停用的工具不算运行中停用', async () => {
    const f = crashFixture(); active.push(f);
    const h = f.boot();
    await h.manager.applyToolProfile({ tools: { CronCreate: false } }, 'new');
    await startIdleSession(f, h);
    const runner = h.manager['runners'].get(SID)!;
    expect(mainStarts(f).at(-1)?.settingsDeny ?? []).toContain('CronCreate');

    await h.manager.applyToolProfile({ tools: { NotebookEdit: false } }, 'live');
    expect(runner.liveDisabled).toEqual(['NotebookEdit']);
    expect(runner.resetPending).toBe(true);
    await h.manager.applyToolProfile({ tools: { NotebookEdit: true } }, 'live');
    expect(runner.liveDisabled).toEqual([]);
    expect(runner.resetPending).toBe(false);

    await runCompact(f, h);
    await until(() => runner.compactedAt > 0 && runner.status === 'idle', '压缩完成');
    const before = f.received().length;
    h.send('压缩后普通消息');
    await until(() => f.received().length === before + 1 && h.manager['runners'].get(SID)?.status === 'idle', '压缩后回合结束');
    expect(h.manager['runners'].get(SID)).toBe(runner);
  }, 30_000);

  it('全局注入：改回启动时的内容就不再重建，内容没变的重复保存不推迟重建', async () => {
    const f = crashFixture(); active.push(f);
    const assetsDir = path.join(f.root, 'user-assets-revert');
    fs.mkdirSync(path.join(assetsDir, 'hello'), { recursive: true });
    const save = (text: string) => {
      fs.writeFileSync(path.join(assetsDir, 'hello', 'global.md'), `- [主] ${text}\n`, 'utf8');
      h.manager.onGlobalInjectionChanged();
    };
    const h = f.boot();
    setUserAssetsRoot(assetsDir);
    save('规则ONE');
    await startIdleSession(f, h);
    const runner = h.manager['runners'].get(SID)!;

    save('规则ONE');
    expect(runner.resetPending).toBe(false);
    save('规则TWO');
    expect(runner.resetPending).toBe(true);
    const changedAt = runner.liveChangedAt;
    expect(changedAt).toBeGreaterThan(0);
    await new Promise(done => setTimeout(done, 10));
    save('规则TWO');
    expect(runner.liveChangedAt).toBe(changedAt);
    save('规则ONE');
    expect(runner.resetPending).toBe(false);

    await runCompact(f, h);
    await until(() => runner.compactedAt > 0 && runner.status === 'idle', '压缩完成');
    expect(h.manager['runners'].get(SID)).toBe(runner);

    save('规则TWO');
    await runCompact(f, h);
    await until(() => h.manager['runners'].get(SID) !== runner && (mainStarts(f).at(-1)?.appendPrompt ?? '').includes('规则TWO'), '再次改动后压缩重建');
  }, 30_000);

  it('全局注入（global.md）：没压缩不重建，压缩后重建并用上新 --append-system-prompt', async () => {
    const f = crashFixture(); active.push(f);
    const assetsDir = path.join(f.root, 'user-assets');
    const helloDir = path.join(assetsDir, 'hello');
    fs.mkdirSync(helloDir, { recursive: true });
    const globalMd = path.join(helloDir, 'global.md');
    fs.writeFileSync(globalMd, '- [主] 初始全局规则ALPHA\n', 'utf8');
    setUserAssetsRoot(assetsDir);

    const h = f.boot();
    await startIdleSession(f, h);

    const firstRunner = h.manager['runners'].get(SID)!;
    const startsBefore = f.starts().length;
    expect(mainStarts(f).at(-1)?.appendPrompt ?? '').toContain('初始全局规则ALPHA');

    // 修改 global.md 并通知
    fs.writeFileSync(globalMd, '- [主] 更新全局规则BETA\n', 'utf8');
    h.manager.onGlobalInjectionChanged();

    // 没压缩不重建
    const recBefore = f.received().length;
    h.send('改完全局注入但未压缩');
    await until(() => f.received().length === recBefore + 1 && h.manager['runners'].get(SID)?.status === 'idle', '普通回合结束');
    expect(h.manager['runners'].get(SID)).toBe(firstRunner);
    expect(f.starts().length).toBe(startsBefore);

    // 压缩后重建并用上新全局注入
    await runCompact(f, h);
    await until(() => {
      const r = h.manager['runners'].get(SID);
      return r !== undefined && r !== firstRunner && (mainStarts(f).at(-1)?.appendPrompt ?? '').includes('更新全局规则BETA');
    }, '压缩后重建并带上新全局注入');
    expect(h.manager['runners'].get(SID)).not.toBe(firstRunner);
    const latestPrompt = mainStarts(f).at(-1)?.appendPrompt ?? '';
    expect(latestPrompt).toContain('更新全局规则BETA');
    expect(latestPrompt).not.toContain('初始全局规则ALPHA');
  }, 30_000);

  it('档位变化（caveman）：没压缩不重建，压缩后重建并用上新档位提示', async () => {
    const f = crashFixture(); active.push(f);
    let level: CavemanLevel | null = null;
    const h = f.boot(undefined, { cavemanLevel: () => level });
    await startIdleSession(f, h);

    const firstRunner = h.manager['runners'].get(SID)!;
    const startsBefore = f.starts().length;
    const fullLine = cavemanLine('full');
    expect(mainStarts(f).at(-1)?.appendPrompt ?? '').not.toContain(fullLine);

    // 切换档位并通知
    level = 'full';
    h.manager.onGlobalInjectionChanged();

    // 没压缩不重建
    const recBefore = f.received().length;
    h.send('切换档位但未压缩');
    await until(() => f.received().length === recBefore + 1 && h.manager['runners'].get(SID)?.status === 'idle', '普通回合结束');
    expect(h.manager['runners'].get(SID)).toBe(firstRunner);
    expect(f.starts().length).toBe(startsBefore);

    // 压缩后重建并用上 full 档位提示
    await runCompact(f, h);
    await until(() => {
      const r = h.manager['runners'].get(SID);
      return r !== undefined && r !== firstRunner && (mainStarts(f).at(-1)?.appendPrompt ?? '').includes(fullLine);
    }, '压缩后重建并带上 full 档位提示');
    expect(h.manager['runners'].get(SID)).not.toBe(firstRunner);
    expect(mainStarts(f).at(-1)?.appendPrompt ?? '').toContain(fullLine);
  }, 30_000);

  it('先压缩后改动：在下一次压缩前不重建，第二次压缩后才用新参数重建', async () => {
    const f = crashFixture(); active.push(f);
    const assetsDir = path.join(f.root, 'user-assets-order');
    const helloDir = path.join(assetsDir, 'hello');
    fs.mkdirSync(helloDir, { recursive: true });
    const globalMd = path.join(helloDir, 'global.md');
    fs.writeFileSync(globalMd, '- [主] 先压旧规则ONE\n', 'utf8');
    setUserAssetsRoot(assetsDir);

    const h = f.boot();
    await startIdleSession(f, h);

    const firstRunner = h.manager['runners'].get(SID)!;

    // 先做一次压缩（此时没有任何改动，不重建 runner）
    await runCompact(f, h);
    await until(() => h.manager['runners'].get(SID)?.status === 'idle' && (h.manager['runners'].get(SID)?.compactedAt ?? 0) > 0, '首次压缩完成');
    expect(h.manager['runners'].get(SID)).toBe(firstRunner);
    const startsAfterFirstCompact = f.starts().length;

    // 压缩之后再改全局注入
    fs.writeFileSync(globalMd, '- [主] 后改新规则TWO\n', 'utf8');
    h.manager.onGlobalInjectionChanged();

    // 下一次压缩前发普通消息：绝不能用旧 compactedAt 提前重建
    const recBefore = f.received().length;
    h.send('先压缩后改动的普通回合');
    await until(() => f.received().length === recBefore + 1 && h.manager['runners'].get(SID)?.status === 'idle', '普通回合结束');
    expect(h.manager['runners'].get(SID)).toBe(firstRunner);
    expect(f.starts().length).toBe(startsAfterFirstCompact);

    // 第二次压缩后才重建并用上新规则
    await runCompact(f, h);
    await until(() => {
      const r = h.manager['runners'].get(SID);
      return r !== undefined && r !== firstRunner && (mainStarts(f).at(-1)?.appendPrompt ?? '').includes('后改新规则TWO');
    }, '第二次压缩后重建');
    expect(h.manager['runners'].get(SID)).not.toBe(firstRunner);
    expect(mainStarts(f).at(-1)?.appendPrompt ?? '').toContain('后改新规则TWO');
  }, 30_000);

  it('运行中关闭调研角色（research）：触发 resetPending，压缩后重建且新进程委派提示不含 research', async () => {
    const f = crashFixture(); active.push(f);
    const h = f.boot();
    await startIdleSession(f, h);

    const firstRunner = h.manager['runners'].get(SID)!;
    const startsBefore = f.starts().length;
    expect(mainStarts(f).at(-1)?.appendPrompt ?? '').toMatch(/research/);

    // 运行中关闭 research 角色
    await h.manager.applyToolProfile({ agents: { research: false } }, 'live');
    expect(firstRunner.resetPending).toBe(true);

    // 未压缩不重建
    const recBefore = f.received().length;
    h.send('关闭 research 后未压缩');
    await until(() => f.received().length === recBefore + 1 && h.manager['runners'].get(SID)?.status === 'idle', '普通回合结束');
    expect(h.manager['runners'].get(SID)).toBe(firstRunner);
    expect(f.starts().length).toBe(startsBefore);

    // 压缩后重建，新进程系统提示不再包含 research 角色说明
    await runCompact(f, h);
    await until(() => {
      const r = h.manager['runners'].get(SID);
      return r !== undefined && r !== firstRunner && !/research/.test(mainStarts(f).at(-1)?.appendPrompt ?? '');
    }, '压缩后重建且委派提示不含 research');
    expect(h.manager['runners'].get(SID)).not.toBe(firstRunner);
    expect(h.manager['runners'].get(SID)?.resetPending).toBe(false);
    expect(mainStarts(f).at(-1)?.appendPrompt ?? '').not.toMatch(/research/);
  }, 30_000);

  it('压缩后因重启挂起未能重建时保留标记，解除挂起后按标记重建并清除', async () => {
    const f = crashFixture(); active.push(f);
    let level: CavemanLevel | null = null;
    const h = f.boot(undefined, { cavemanLevel: () => level });
    await startIdleSession(f, h);

    const firstRunner = h.manager['runners'].get(SID)!;
    const fullLine = cavemanLine('full');
    level = 'full';
    h.manager.onGlobalInjectionChanged();
    expect(firstRunner.resetPending).toBe(true);

    // 压缩进行中进入重启挂起：压缩完成后 compactedAt 已更新但当前不允许重建，标记必须保留
    const before = f.received().length;
    h.send('/compact');
    await until(() => f.received().slice(before).includes('/compact'), '假 CLI 收到 /compact');
    h.manager.coordinator.setHoldForRestart(true);
    f.release();
    await until(() => firstRunner.status === 'idle' && firstRunner.compactedAt > firstRunner.liveChangedAt, '压缩完成并回到空闲');
    expect(h.manager['runners'].get(SID)).toBe(firstRunner);
    expect(firstRunner.resetPending).toBe(true);

    // 解除挂起后下一回合回到空闲：按保留的标记完成重建，新进程带上新档位并清除标记
    h.manager.coordinator.setHoldForRestart(false);
    h.send('解除挂起后的普通回合');
    await until(() => {
      const r = h.manager['runners'].get(SID);
      return r !== undefined && r !== firstRunner && (mainStarts(f).at(-1)?.appendPrompt ?? '').includes(fullLine);
    }, '解除挂起后按保留标记重建');
    expect(h.manager['runners'].get(SID)).not.toBe(firstRunner);
    expect(h.manager['runners'].get(SID)?.resetPending).toBe(false);
    expect(mainStarts(f).at(-1)?.appendPrompt ?? '').toContain(fullLine);
  }, 30_000);
});
