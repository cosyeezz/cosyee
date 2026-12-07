import { describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import {
  draftDir,
  resolveStartInNewSessionTarget,
  runStartInNewSession,
  type SessionSelection,
  type StartInNewSessionDeps,
} from './startInNewSession';

const DEFAULT_CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };

function makeDeps(overrides: Partial<StartInNewSessionDeps> = {}) {
  const sentIds = new Set<string>();
  let seq = 0;
  const setAutoPick = vi.fn();
  const setSel = vi.fn();
  const setOpenSub = vi.fn();
  const setConfig = vi.fn();
  const closeDrawer = vi.fn();
  const send = vi.fn((target: { id: string; cwd: string; isNew: true; config: SessionConfig }, _text: string) => {
    sentIds.add(target.id);
  });
  const deps: StartInNewSessionDeps = {
    current: null,
    fallbackCwd: 'F:\\work',
    isDraft: (s) => !!s && s.fresh && !sentIds.has(s.id),
    newId: () => `new-${++seq}`,
    defaultConfig: DEFAULT_CFG,
    setAutoPick,
    setSel,
    setOpenSub,
    setConfig,
    closeDrawer,
    send,
    ...overrides,
  };
  return { deps, sentIds, setAutoPick, setSel, setOpenSub, setConfig, closeDrawer, send };
}

describe('resolveStartInNewSessionTarget', () => {
  it('当前是已有会话且未传 dir 时，在当前会话目录新建空白会话', () => {
    const cur: SessionSelection = { id: 'old-1', cwd: 'F:\\proj', fresh: false };
    const next = resolveStartInNewSessionTarget(cur, 'F:\\work', () => false, () => 'new-1');
    expect(next).toEqual({ id: 'new-1', cwd: 'F:\\proj', fresh: true });
  });

  it('当前已是空白草稿且未传 dir 时，复用该草稿', () => {
    const cur: SessionSelection = { id: 'draft-1', cwd: 'F:\\proj', fresh: true };
    const newId = vi.fn(() => 'unused');
    const next = resolveStartInNewSessionTarget(cur, 'F:\\work', () => true, newId);
    expect(next).toEqual({ id: 'draft-1', cwd: 'F:\\proj', fresh: true });
    expect(newId).not.toHaveBeenCalled();
  });

  it('传 dir 时：空白草稿目录相同则复用（忽略大小写与末尾分隔符），否则在 dir 新建', () => {
    const cur: SessionSelection = { id: 'draft-1', cwd: 'F:\\Repo\\', fresh: true };
    expect(resolveStartInNewSessionTarget(cur, 'F:\\work', () => true, () => 'new-1', 'f:\\repo')).toEqual({
      id: 'draft-1',
      cwd: 'F:\\Repo\\',
      fresh: true,
    });
    expect(resolveStartInNewSessionTarget(cur, 'F:\\work', () => true, () => 'new-2', 'F:\\other')).toEqual({
      id: 'new-2',
      cwd: 'F:\\other',
      fresh: true,
    });
  });

  it('当前会话与工作空间都为空且未传 dir 时返回 null', () => {
    expect(resolveStartInNewSessionTarget(null, null, () => false, () => 'new-1')).toBeNull();
  });
});

describe('runStartInNewSession', () => {
  it('从已有会话发起时，切换到新会话并携带显式 id / cwd / isNew / 默认配置直接发送', () => {
    const { deps, setAutoPick, setSel, setOpenSub, setConfig, closeDrawer, send } = makeDeps({
      current: { id: 'old-1', cwd: 'F:\\proj', fresh: false },
    });

    const target = runStartInNewSession(deps, '/cosyee:evolve');

    expect(target).toEqual({ id: 'new-1', cwd: 'F:\\proj', fresh: true });
    expect(setAutoPick).toHaveBeenCalledWith(false);
    expect(setSel).toHaveBeenCalledWith({ id: 'new-1', cwd: 'F:\\proj', fresh: true });
    expect(setOpenSub).toHaveBeenCalledWith(null);
    expect(setConfig).toHaveBeenCalledWith(DEFAULT_CFG);
    expect(closeDrawer).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      { id: 'new-1', cwd: 'F:\\proj', isNew: true, config: DEFAULT_CFG },
      '/cosyee:evolve',
    );
  });

  it('带 dir（解决 bug）时在目标仓库目录开新会话并直接发送', () => {
    const { deps, setSel, send } = makeDeps({
      current: { id: 'old-1', cwd: 'F:\\proj', fresh: false },
    });

    const target = runStartInNewSession(deps, '/cosyee:evolve bug', 'F:\\repo');

    expect(target).toEqual({ id: 'new-1', cwd: 'F:\\repo', fresh: true });
    expect(setSel).toHaveBeenCalledWith({ id: 'new-1', cwd: 'F:\\repo', fresh: true });
    expect(send).toHaveBeenCalledWith(
      { id: 'new-1', cwd: 'F:\\repo', isNew: true, config: DEFAULT_CFG },
      '/cosyee:evolve bug',
    );
  });

  it('当前已是空白草稿时复用它发送；再次调用因已发过消息则新建另一个会话', () => {
    const { deps, setSel, send } = makeDeps({
      current: { id: 'draft-1', cwd: 'F:\\proj', fresh: true },
    });

    const first = runStartInNewSession(deps, '/cosyee:evolve');
    expect(first).toEqual({ id: 'draft-1', cwd: 'F:\\proj', fresh: true });
    expect(send).toHaveBeenNthCalledWith(
      1,
      { id: 'draft-1', cwd: 'F:\\proj', isNew: true, config: DEFAULT_CFG },
      '/cosyee:evolve',
    );

    const second = runStartInNewSession({ ...deps, current: first }, '/cosyee:evolve');
    expect(second).toEqual({ id: 'new-1', cwd: 'F:\\proj', fresh: true });
    expect(setSel).toHaveBeenLastCalledWith({ id: 'new-1', cwd: 'F:\\proj', fresh: true });
    expect(send).toHaveBeenNthCalledWith(
      2,
      { id: 'new-1', cwd: 'F:\\proj', isNew: true, config: DEFAULT_CFG },
      '/cosyee:evolve',
    );
  });

  it('无可用目录时不切换也不发送', () => {
    const { deps, setSel, send } = makeDeps({ current: null, fallbackCwd: null });
    expect(runStartInNewSession(deps, '/cosyee:evolve')).toBeNull();
    expect(setSel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('draftDir', () => {
  const ws = [{ path: 'F:\\Cosyee' }, { path: 'E:\\' }];
  it('目录是已打开的工作空间时沿用（不区分大小写、忽略末尾分隔符）', () => {
    expect(draftDir('f:\\cosyee\\', ws, 'E:\\')).toBe('f:\\cosyee\\');
  });
  it('委派 / 跨机协作指定的目录不在工作空间里时改用当前工作空间', () => {
    expect(draftDir('C:\\Users\\u\\.cosyee\\collab-workspace', ws, 'F:\\Cosyee')).toBe('F:\\Cosyee');
  });
  it('没有目录时用当前工作空间，当前也没有时返回 null', () => {
    expect(draftDir(null, ws, 'F:\\Cosyee')).toBe('F:\\Cosyee');
    expect(draftDir('X:\\other', ws, null)).toBeNull();
  });
});

describe('resolveStartInNewSessionTarget 带工作空间列表', () => {
  const ws = [{ path: 'F:\\Cosyee' }];
  const notDraft = () => false;
  it('当前会话目录不在工作空间里时在当前工作空间开新会话', () => {
    const cur: SessionSelection = { id: 's1', cwd: 'C:\\collab-workspace', fresh: false };
    expect(resolveStartInNewSessionTarget(cur, 'F:\\Cosyee', notDraft, () => 'n1', undefined, ws))
      .toEqual({ id: 'n1', cwd: 'F:\\Cosyee', fresh: true });
  });
  it('当前会话目录在工作空间里时沿用', () => {
    const cur: SessionSelection = { id: 's1', cwd: 'f:\\cosyee', fresh: false };
    expect(resolveStartInNewSessionTarget(cur, 'E:\\', notDraft, () => 'n1', undefined, ws))
      .toEqual({ id: 'n1', cwd: 'f:\\cosyee', fresh: true });
  });
  it('显式给 dir 时不受工作空间列表限制', () => {
    expect(resolveStartInNewSessionTarget(null, 'F:\\Cosyee', notDraft, () => 'n1', 'X:\\repo', ws))
      .toEqual({ id: 'n1', cwd: 'X:\\repo', fresh: true });
  });
});
