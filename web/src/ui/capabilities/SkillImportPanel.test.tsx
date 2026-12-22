// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillScanRow, SkillSyncResult, SkillSyncSelection } from '@cosyee/shared';
import { SkillImportPanel } from './SkillImportPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null;
let host: HTMLElement;

function row(id: string, state: SkillScanRow['state'] = 'new'): SkillScanRow {
  return {
    id, state, name: id, agent: 'Pi', range: 'project', revision: `rev-${id}`,
    source: '<项目>/.pi/skills', target: '<项目>/.agents/skills', files: 2, bytes: 1024,
    requiresChoice: state === 'conflict' || state === 'local-changed', note: 'private-note',
    changes: [{ change: 'add', path: 'doc' }, { change: 'update', path: 'SKILL.md' }, { change: 'remove', path: 'old/' }],
  };
}

function mount(rows: SkillScanRow[]) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const scan = vi.fn(async (_signal: AbortSignal) => rows);
  const sync = vi.fn(async (values: SkillSyncSelection[], _signal: AbortSignal): Promise<SkillSyncResult[]> =>
    values.map(({ id }) => ({ id, outcome: 'installed' })));
  act(() => root!.render(<SkillImportPanel scan={scan} sync={sync} />));
  return { scan, sync };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
});

function button(text: string, index = 0) {
  return [...host.querySelectorAll('button')].filter(b => b.textContent?.startsWith(text))[index];
}
function click(element: HTMLElement) {
  return act(async () => { element.click(); });
}
const radios = () => host.querySelectorAll<HTMLInputElement>('input[type=radio]');
const checks = () => host.querySelectorAll<HTMLInputElement>('input[type=checkbox]');

describe('SkillImportPanel', () => {
  it('只在点击后扫描；批量选择跳过冲突、只读和无版本条目，仅提交预览标识', async () => {
    const { scan, sync } = mount([
      row('a'), { ...row('b', 'source-changed'), range: 'global', source: '~/.pi/skills', target: '~/.agents/skills' },
      row('c', 'equal'), row('d', 'invalid'), row('e', 'native-only'), row('f', 'source-missing'),
      row('g', 'conflict'), row('h', 'local-changed'), { ...row('i'), revision: '' },
    ]);
    expect(scan).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    await click(button('扫描原生技能'));
    expect(scan).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Pi · 全局');
    expect(host.textContent).toContain('<项目>/.pi/skills');
    expect(host.textContent).toContain('2 个文件 · 1.0 KiB');
    expect(host.textContent).toContain('文件新增 1 · 修改 1 · 删除 0');
    expect(host.textContent).toContain('子目录新增 0 · 删除 1');
    expect(host.textContent).not.toContain('private-note');
    expect(checks()).toHaveLength(2);
    expect(button('同步所选').disabled).toBe(true);
    await click(button('选中本页无冲突项'));
    expect(radios()).toHaveLength(0);
    expect(sync).not.toHaveBeenCalled();
    await click(button('确认覆盖'));
    expect(sync.mock.calls[0][0]).toEqual([{ id: 'a', revision: 'rev-a' }, { id: 'b', revision: 'rev-b' }]);
  });

  it('逐项展开后才可保留或替换，重新扫描丢弃旧决定和旧版本', async () => {
    const a = row('a', 'conflict');
    const b = row('b', 'local-changed');
    const { scan, sync } = mount([a, b]);
    await click(button('扫描原生技能'));
    expect(radios()).toHaveLength(0);
    await click(button('查看差异'));
    expect(host.textContent).toContain('删除 · old/');
    expect(host.textContent).toContain('修改 · SKILL.md');
    expect(host.textContent).toContain('新增 · doc');
    expect(button('同步所选').disabled).toBe(true);
    await click(radios()[1]);
    scan.mockResolvedValueOnce([{ ...a, revision: 'fresh' }, b]);
    await click(button('重新扫描'));
    expect(radios()).toHaveLength(0);
    expect(button('同步所选').disabled).toBe(true);
    await click(button('查看差异'));
    await click(button('查看差异'));
    await click(radios()[1]);
    await click(radios()[2]);
    expect(sync).not.toHaveBeenCalled();
    sync.mockResolvedValueOnce([{ id: 'b', outcome: 'skipped' }, { id: 'a', outcome: 'updated' }]);
    await click(button('确认覆盖'));
    expect(sync.mock.calls[0][0]).toEqual([
      { id: 'a', revision: 'fresh', choice: 'replace' }, { id: 'b', revision: 'rev-b', choice: 'keep' },
    ]);
    const entries = host.querySelectorAll('section');
    expect(entries[0].textContent).toContain('已更新');
    expect(entries[1].textContent).toContain('已跳过');
  });

  it('同目标不允许同时替换两个来源', async () => {
    mount([row('name', 'conflict'), { ...row('other', 'conflict'), name: 'NAME', agent: 'Codex' }]);
    await click(button('扫描原生技能'));
    await click(button('查看差异'));
    await click(button('查看差异'));
    await click(radios()[1]);
    expect(radios()[3].disabled).toBe(true);
    await click(radios()[0]);
    expect(radios()[3].disabled).toBe(false);
  });

  it('单项慢同步期间锁定提交和刷新；过期不复投', async () => {
    const { sync } = mount([{ ...row('a'), changes: [] }]);
    let finish!: (result: SkillSyncResult[]) => void;
    sync.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click(button('扫描原生技能'));
    await click(checks()[0]);
    const submit = button('同步所选');
    await act(async () => { submit.click(); submit.click(); });
    expect(button('重新扫描').disabled).toBe(true);
    expect(sync).toHaveBeenCalledTimes(1);
    await act(async () => finish([{ id: 'a', outcome: 'stale', note: 'private-note' }]));
    expect(host.textContent).toContain('预览已过期');
    expect(host.textContent).not.toContain('private-note');
    expect(checks()).toHaveLength(0);
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it.each([403, 409, 500])('同步异常 %s 不回显原始信息，不重试', async status => {
    const { sync } = mount([row('a')]);
    sync.mockRejectedValueOnce({ status, message: 'private-error' });
    await click(button('扫描原生技能'));
    await click(checks()[0]);
    await click(button('确认覆盖'));
    expect(host.querySelector('[role=alert]')?.textContent).toContain(status === 403 ? '权限' : status === 409 ? '过期' : '未确认');
    expect(host.textContent).not.toContain('private-error');
    expect(sync).toHaveBeenCalledTimes(1);
    expect(checks()).toHaveLength(0);
  });

  it('重新扫描失败不保留旧操作，卸载中止未完成的扫描', async () => {
    const { scan, sync } = mount([row('a')]);
    await click(button('扫描原生技能'));
    await click(checks()[0]);
    scan.mockRejectedValueOnce({ status: 401, message: 'private-error' });
    await click(button('重新扫描'));
    expect(host.textContent).not.toContain('private-error');
    expect(checks()).toHaveLength(0);
    let finish!: (rows: SkillScanRow[]) => void;
    scan.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click(button('重新扫描'));
    expect(button('扫描中').disabled).toBe(true);
    act(() => root!.unmount());
    root = null;
    expect(scan.mock.calls[2][0].aborted).toBe(true);
    await act(async () => finish([row('late')]));
    expect(sync).not.toHaveBeenCalled();
  });
});
