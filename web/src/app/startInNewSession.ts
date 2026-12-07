import type { SessionConfig } from '@cosyee/shared';
import { samePath } from '../ui/sidebar/sidebarUtil';

export interface SessionSelection {
  id: string;
  cwd: string;
  fresh: boolean;
}

/**
 * 新会话草稿沿用的目录：dir 在已打开的工作空间里就用它，否则（委派 / 跨机协作指定的目录、协作工作空间里的会话）
 * 改用当前工作空间——服务端只允许在已打开的工作空间里起草稿，否则刷新上下文报「cwd 不是已打开的工作空间」。
 */
export function draftDir(
  dir: string | null | undefined,
  workspaces: readonly { path: string }[],
  current: string | null,
): string | null {
  if (dir && workspaces.some((w) => samePath(w.path, dir))) return dir;
  return current;
}

export interface StartInNewSessionTarget {
  id: string;
  cwd: string;
  fresh: true;
}

/**
 * 计算「在新会话中直接发送」的目标会话：
 * - 带 dir：当前已是同目录的空白草稿时复用它，否则在该目录新建草稿；
 * - 不带 dir：当前已是空白草稿时复用它，否则沿用当前会话目录或当前工作空间新建草稿
 *   （给了 workspaces 时，当前会话目录不在其中就改用当前工作空间，见 draftDir）；
 * - 没有任何可用目录时返回 null（调用方不切换也不发送）。
 */
export function resolveStartInNewSessionTarget(
  current: SessionSelection | null,
  fallbackCwd: string | null,
  isDraft: (s: SessionSelection | null) => boolean,
  newId: () => string,
  dir?: string,
  workspaces?: readonly { path: string }[],
): StartInNewSessionTarget | null {
  if (dir) {
    if (current && isDraft(current) && samePath(current.cwd, dir)) {
      return { id: current.id, cwd: current.cwd, fresh: true };
    }
    return { id: newId(), cwd: dir, fresh: true };
  }
  if (current && isDraft(current)) {
    return { id: current.id, cwd: current.cwd, fresh: true };
  }
  const targetCwd = workspaces ? draftDir(current?.cwd, workspaces, fallbackCwd) : (current?.cwd ?? fallbackCwd);
  if (!targetCwd) return null;
  return { id: newId(), cwd: targetCwd, fresh: true };
}

export interface StartInNewSessionDeps {
  current: SessionSelection | null;
  fallbackCwd: string | null;
  /** 已打开的工作空间；给了就不在不属于其中的目录里开草稿 */
  workspaces?: readonly { path: string }[];
  isDraft: (s: SessionSelection | null) => boolean;
  newId: () => string;
  defaultConfig: SessionConfig;
  setAutoPick: (v: boolean) => void;
  setSel: (next: StartInNewSessionTarget) => void;
  setOpenSub: (v: null) => void;
  setConfig: (c: SessionConfig) => void;
  closeDrawer?: () => void;
  send: (target: { id: string; cwd: string; isNew: true; config: SessionConfig }, text: string) => void;
}

/**
 * 切到（或复用）目标空白新会话并直接发出首条消息。
 * 不碰旧会话的输入框 DOM，避免切会话时把要发的命令写进旧会话草稿。
 */
export function runStartInNewSession(
  deps: StartInNewSessionDeps,
  text: string,
  dir?: string,
): StartInNewSessionTarget | null {
  const target = resolveStartInNewSessionTarget(deps.current, deps.fallbackCwd, deps.isDraft, deps.newId, dir, deps.workspaces);
  if (!target) return null;
  deps.setAutoPick(false);
  deps.setSel(target);
  deps.setOpenSub(null);
  deps.setConfig(deps.defaultConfig);
  deps.closeDrawer?.();
  deps.send({ id: target.id, cwd: target.cwd, isNew: true, config: deps.defaultConfig }, text);
  return target;
}
