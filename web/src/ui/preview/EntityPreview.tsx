// Skill / 工具专属预览浮窗：复用 cz-fp 外壳与 useMorph FLIP 展开/收回，支持 Esc / 点外关闭及未保存修改行内确认。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ContextUsage, SkillMode, ToolStats, Turn } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { useMorph } from '../motion/morph';
import { SkillPage } from './SkillPage';
import { ToolPage } from './ToolPage';
import { toolLabel } from './helpers';
import '../flow/flow.css';
import '../files/FilePreview.css';
import './EntityPreview.css';

export type EntityTarget = { kind: 'skill' | 'tool'; name: string };

export interface EntityPreviewProps {
  target: EntityTarget;
  nonce: number;
  session: string | null;
  cwd: string | null;
  usage?: ContextUsage;
  tools?: string[];
  turns?: Turn[];
  toolStats?: ToolStats;
  onSkillMode?: (name: string, mode: SkillMode) => void;
  onToolToggle?: (name: string, enabled: boolean) => void;
  onSkillReveal?: (name: string) => void;
  sessionTitle?: (sessionId: string) => string | undefined;
  onJumpSession?: (sessionId: string) => void;
  onClose: (restoreFocus: boolean) => void;
}

type PendingClose = 'animated' | 'direct' | null;

export function EntityPreview({
  target,
  nonce,
  session,
  cwd,
  usage,
  tools,
  turns,
  toolStats,
  onSkillMode,
  onToolToggle,
  onSkillReveal,
  sessionTitle,
  onJumpSession,
  onClose,
}: EntityPreviewProps) {
  const panelRef = useRef<HTMLElement>(null);
  const { requestClose } = useMorph(panelRef);
  const closeAnimated = useCallback(() => requestClose(() => onClose(true)), [requestClose, onClose]);

  const [maximized, setMaximized] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [pendingClose, setPendingClose] = useState<PendingClose>(null);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  // 切换目标或再次打开时清除未保存关闭提示
  useEffect(() => {
    setDirty(false);
    setPendingClose(null);
  }, [target.kind, target.name, nonce]);

  // 打开时聚焦浮窗（Esc 可用，无障碍读屏生效）
  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  const attemptClose = useCallback(
    (mode: 'animated' | 'direct') => {
      if (dirtyRef.current) {
        setPendingClose(mode);
        return;
      }
      if (mode === 'animated') closeAnimated();
      else onClose(false);
    },
    [closeAnimated, onClose],
  );

  // Esc 关闭：捕获阶段拦截，避免底层的浮层同时响应
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      attemptClose('animated');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [attemptClose]);

  // 点击窗口外关闭（有未保存修改时先在浮窗内确认）
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const panel = panelRef.current;
      if (panel && e.target instanceof Node && !panel.contains(e.target)) {
        if (dirtyRef.current) {
          e.preventDefault();
          setPendingClose('direct');
        } else {
          onClose(false);
        }
      }
    };
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [onClose]);

  const handleDiscardAndClose = useCallback(() => {
    const mode = pendingClose ?? 'animated';
    setPendingClose(null);
    setDirty(false);
    if (mode === 'animated') closeAnimated();
    else onClose(false);
  }, [pendingClose, closeAnimated, onClose]);

  const dirtyBanner = pendingClose ? (
    <div className="cz-ep__banner is-warn" role="alertdialog" aria-label="未保存修改确认">
      <Icon name="alert" size={14} />
      <span className="cz-ep__banner-text">当前有未保存的修改，确定放弃修改并关闭吗？</span>
      <div className="cz-ep__banner-acts">
        <button
          type="button"
          className="cz-ep__banner-btn"
          onClick={() => setPendingClose(null)}
        >
          继续编辑
        </button>
        <button
          type="button"
          className="cz-ep__banner-btn is-danger"
          onClick={handleDiscardAndClose}
        >
          放弃修改
        </button>
      </div>
    </div>
  ) : null;

  const ariaLabel =
    target.kind === 'skill'
      ? `技能预览：${target.name}`
      : `工具预览：${toolLabel(target.name)}`;

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      className={`cz-flow cz-fp cz-ep${maximized ? ' is-max' : ''}`}
      role="dialog"
      aria-modal="false"
      aria-label={ariaLabel}
    >
      {target.kind === 'skill' ? (
        <SkillPage
          name={target.name}
          nonce={nonce}
          session={session}
          cwd={cwd}
          usage={usage}
          turns={turns}
          toolStats={toolStats}
          maximized={maximized}
          onToggleMax={() => setMaximized((v) => !v)}
          onRequestClose={() => attemptClose('animated')}
          onDirtyChange={setDirty}
          dirtyBanner={dirtyBanner}
          onSkillMode={onSkillMode}
          onSkillReveal={onSkillReveal}
          sessionTitle={sessionTitle}
          onJumpSession={onJumpSession}
        />
      ) : (
        <ToolPage
          name={target.name}
          usage={usage}
          tools={tools}
          turns={turns}
          toolStats={toolStats}
          maximized={maximized}
          onToggleMax={() => setMaximized((v) => !v)}
          onRequestClose={() => attemptClose('animated')}
          onToolToggle={onToolToggle}
          sessionTitle={sessionTitle}
          onJumpSession={onJumpSession}
        />
      )}
    </section>
  );
}
