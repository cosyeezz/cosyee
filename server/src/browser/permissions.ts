// 页签操作权限矩阵（纯函数，不碰 CDP 与状态，便于全矩阵单测）：
// - 用户（面板）：可对全部页签 give / take / view
// - 主会话：可对自己、用户、自己委派出去的子代理的页签 give / take；可对全部页签 view
// - 子代理：只能交出自己的页签（给父会话或同一父会话下的其他子代理）；不可 take 他人页签；可对全部页签 view
// - 页签正被用户暂停时，只有用户能移交（give / take）；view 不受暂停影响
import type { BrowserCallerInfo } from './caller.js';

export type TabPermissionAction = 'give' | 'take' | 'view';

export interface TabPermissionInput {
  action: TabPermissionAction;
  actor: BrowserCallerInfo;
  tabOwner: BrowserCallerInfo;
  /** action='give' 时的接收方；action='take' 时可省略（等同 actor） */
  target?: BrowserCallerInfo;
  paused: boolean;
  viaAgent?: boolean;
  targetId: string;
}

export type TabPermissionResult = { allowed: true } | { allowed: false; reason: string };

function recipientHint(info: BrowserCallerInfo): string {
  if (info.kind === 'user') return 'user';
  if (info.kind === 'session' && info.sessionId) return info.sessionId;
  if (info.kind === 'delegate' && info.conversationId) return info.conversationId;
  return info.caller;
}

function ownerLabel(info: BrowserCallerInfo): string {
  return info.label || info.caller;
}

export function checkTabPermission(input: TabPermissionInput): TabPermissionResult {
  const { action, actor, tabOwner, paused, targetId } = input;

  // 所有调用方均可只读查看全部页签
  if (action === 'view') {
    return { allowed: true };
  }

  // 页签被用户暂停时，只有用户能移交
  if (paused && (actor.kind !== 'user' || input.viaAgent)) {
    return {
      allowed: false,
      reason: '该页签正被用户暂停，只有用户能移交（请等用户取消「我来操作」或在面板里移交）',
    };
  }

  if (actor.kind === 'user') {
    if (!input.viaAgent || tabOwner.caller === actor.caller) return { allowed: true };
    const hint = action === 'give' && input.target ? recipientHint(input.target) : 'user';
    return {
      allowed: false,
      reason: `该页签属于「${ownerLabel(tabOwner)}」。请让对方执行：cosyee-browser tabs give ${targetId} ${hint}，或在面板里移交`,
    };
  }

  const dest = action === 'take' ? actor : input.target;

  // 主会话权限
  if (actor.kind === 'session') {
    const canOperate =
      tabOwner.caller === actor.caller ||
      tabOwner.kind === 'user' ||
      (tabOwner.kind === 'delegate' && tabOwner.parentCaller === actor.caller);

    if (!canOperate) {
      const hint = dest ? recipientHint(dest) : recipientHint(actor);
      const verb = action === 'take' ? '接管' : '分配';
      return {
        allowed: false,
        reason: `该页签属于「${ownerLabel(tabOwner)}」，不能直接${verb}。请让对方执行：cosyee-browser tabs give ${targetId} ${hint}`,
      };
    }
    return { allowed: true };
  }

  // 委派子代理权限
  if (action === 'take') {
    if (tabOwner.caller === actor.caller) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `子代理不能直接接管「${ownerLabel(tabOwner)}」的页签。请让对方执行：cosyee-browser tabs give ${targetId} ${recipientHint(actor)}`,
    };
  }

  // 子代理 give：只能交出自己的，且只能交给父会话或同一父会话下的其他子代理
  if (tabOwner.caller !== actor.caller) {
    const hint = dest ? recipientHint(dest) : recipientHint(actor);
    return {
      allowed: false,
      reason: `子代理只能交出自己的页签；该页签属于「${ownerLabel(tabOwner)}」。请让对方执行：cosyee-browser tabs give ${targetId} ${hint}`,
    };
  }

  if (!dest) {
    return { allowed: false, reason: '缺少移交目标' };
  }

  if (dest.caller === actor.caller) {
    return { allowed: true };
  }

  const isParent = Boolean(actor.parentCaller && dest.caller === actor.parentCaller);
  const isSibling = Boolean(
    actor.parentCaller && dest.kind === 'delegate' && dest.parentCaller === actor.parentCaller,
  );

  if (!isParent && !isSibling) {
    return {
      allowed: false,
      reason: `子代理只能把页签交回父会话或同一父会话下的其他子代理，不能移交给「${ownerLabel(dest)}」`,
    };
  }

  return { allowed: true };
}
