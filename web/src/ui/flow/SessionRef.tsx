// 会话标识：本机已知会话的 sessionId 显示成「会话图标 + 标题 + 复制按钮」。悬停看完整 id，复制按钮复制真实 id（对勾即提示）。
// 会话流 markdown（用户消息 / 助手回复）、会话间消息来源行共用；输入框里的会话芯片是同款外观的 DOM 元素（composer/sessionChip.ts）。
// 标题从 FlowMeta.findSession 查（侧栏已加载的会话列表）；查不到的 id 原样显示，不转换。
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { copyText } from '../../core/browser';
import { resolveSessionTitle, type SessionTitleLookup } from '../../core/sessionRefs';
import { Icon } from '../icons/Icon';
import { useFlowMeta } from './flowContext';
import './sessionRef.css';

const COPIED_MS = 1500;

/** 本机已知会话 id → 标题（查不到或标题为空返回 undefined）；没有会话列表时返回 undefined */
export function useSessionTitleLookup(): SessionTitleLookup | undefined {
  const { findSession } = useFlowMeta();
  return useCallback<SessionTitleLookup>((id) => findSession?.(id)?.title, [findSession]);
}

export function SessionRef({ id, title, className }: { id: string; title: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current); }, []);
  const onCopy = async () => {
    if (!(await copyText(id))) return; // 剪贴板不可用：静默
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setCopied(false);
    }, COPIED_MS);
  };
  return (
    <span className={`cz-sref${className ? ` ${className}` : ''}`} title={`会话「${title}」\nsessionId: ${id}`} data-session-id={id}>
      <Icon name="message" size={12} className="cz-sref__icon" />
      <span className="cz-sref__title">{title}</span>
      <button
        type="button"
        className={`cz-sref__copy${copied ? ' is-copied' : ''}`}
        aria-label={copied ? '已复制会话 ID' : '复制会话 ID'}
        title={copied ? '已复制' : `复制会话 ID：${id}`}
        onClick={(e) => {
          e.stopPropagation();
          void onCopy();
        }}
      >
        <Icon name={copied ? 'check' : 'copy'} size={12} />
      </button>
    </span>
  );
}

/** 按 id 查标题：查得到显示 SessionRef，查不到原样显示 raw（markdown 里的候选、来源行都走这里） */
export function SessionRefOrRaw({ id, raw, className }: { id: string; raw: ReactNode; className?: string }) {
  const lookup = useSessionTitleLookup();
  const title = resolveSessionTitle(id, lookup);
  if (!title) return <>{raw}</>;
  return <SessionRef id={id} title={title} className={className} />;
}
