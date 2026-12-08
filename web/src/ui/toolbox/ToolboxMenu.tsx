// 右上角「工具箱」下拉菜单（P1：每行 图标 + 名称 + 右侧 26×15 迷你开关）。
// 点击行本身打开对应工具；右侧开关决定该工具是否常驻顶栏。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ToolboxPlacement, ToolboxToolId } from '../../core/toolbox/prefs';
import { Icon, type IconName } from '../icons/Icon';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import { MiniSwitch } from './MiniSwitch';
import './ToolboxMenu.css';

export interface ToolboxMenuProps {
  open: boolean;
  onClose: () => void;
  placement: ToolboxPlacement;
  onToggleTopbar: (id: ToolboxToolId, inTopbar: boolean) => void;
  onSelectTool: (id: ToolboxToolId) => void;
  /** 每日签到有今日未签的自动账号时显示 var(--warn) 提示点 */
  checkinDot?: boolean;
  /** 某个工具当前是否已打开（用于行高亮提示） */
  activeTool?: ToolboxToolId | null;
  /** 内联渲染模式（供 dev 展示页直接嵌入容器，不走 Portal） */
  hasTitlebar?: boolean;
  inline?: boolean;
  /** 禁止点击外部自动关闭（dev 页调试用） */
  disableOutsideClose?: boolean;
}

interface ToolDef {
  id: ToolboxToolId;
  name: string;
  icon: IconName;
}

const TOOLS: ToolDef[] = [
  { id: 'twofa', name: '两步验证', icon: 'twofa' },
  { id: 'browser', name: '内置浏览器', icon: 'globe' },
  { id: 'checkin', name: '每日签到', icon: 'checkin' },
  { id: 'tailnet', name: 'Tailscale', icon: 'tailnet' },
  { id: 'speech', name: '语音用量', icon: 'waveform' },
  { id: 'files', name: '文件传输', icon: 'transfer' },
  { id: 'design', name: '设计系统', icon: 'palette' },
  { id: 'collab', name: '跨机协同', icon: 'collab-pc' },
  { id: 'android', name: '安卓模拟器', icon: 'android' },
];

export function ToolboxMenu({
  open,
  onClose,
  placement,
  onToggleTopbar,
  onSelectTool,
  checkinDot = false,
  activeTool = null,
  hasTitlebar = false,
  inline = false,
  disableOutsideClose = false,
}: ToolboxMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, menuRef, 130);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number } | null>(null);

  // 打开时如果网页顶栏存在触发按钮，精准锚定在其正下方；客户端标题栏触发则按默认 CSS 定位
  useLayoutEffect(() => {
    if (!open || inline) return;
    const trigger = document.querySelector<HTMLElement>('[data-toolbox-trigger]');
    if (!trigger) {
      setAnchorPos(null);
      return;
    }
    const r = trigger.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      setAnchorPos(null);
      return;
    }
    setAnchorPos({
      top: Math.round(r.bottom + 6),
      right: Math.max(12, Math.round(window.innerWidth - r.right)),
    });
  }, [open, inline]);

  // 点击外部关闭（忽略触发按钮与原生标题栏）
  useEffect(() => {
    if (!open || inline || disableOutsideClose) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (target.closest('[data-toolbox-trigger]') || target.closest('cosyee-titlebar')) return;
      onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, inline, disableOutsideClose, onClose]);

  // Escape 关闭 + 上下方向键切换行焦点
  useEffect(() => {
    if (!open || inline) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const el = menuRef.current;
        if (!el) return;
        const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-toolbox-row]'));
        if (rows.length === 0) return;
        const idx = rows.findIndex((r) => r === document.activeElement || r.contains(document.activeElement));
        e.preventDefault();
        const next = e.key === 'ArrowDown'
          ? (idx + 1 + rows.length) % rows.length
          : (idx - 1 + rows.length) % rows.length;
        rows[next]?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, inline, onClose]);

  if (!inline && !mounted) return null;

  const content = (
    <div
      ref={menuRef}
      className={`cz-tbox-pop${inline ? ' is-inline' : ''}${leaving && !inline ? ' is-leaving' : ''}`}
      role="menu"
      aria-label="工具箱"
      style={!inline && anchorPos ? { top: anchorPos.top, right: anchorPos.right } : undefined}
      {...(!inline ? inertLeaving(leaving) : {})}
    >
      <div className="cz-tbox-list">
        {TOOLS.map((tool) => {
          const inTopbar = placement[tool.id];
          const isActive = activeTool === tool.id;
          const showDot = tool.id === 'checkin' && checkinDot;
          return (
            <div
              key={tool.id}
              data-toolbox-row={tool.id}
              role="menuitem"
              tabIndex={0}
              className={`cz-tbox-row${isActive ? ' is-active' : ''}`}
              onClick={() => {
                onSelectTool(tool.id);
                if (!inline) onClose();
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectTool(tool.id);
                  if (!inline) onClose();
                }
              }}
            >
              <span className="cz-tbox-ic">
                <Icon name={tool.icon} size={16} />
                {showDot && <span className="cz-tbox-dot" aria-label="今日有待签到账号" />}
              </span>
              <span className="cz-tbox-name">{tool.name}</span>
              {!(hasTitlebar && (tool.id === 'files' || tool.id === 'collab')) && <MiniSwitch
                checked={inTopbar}
                onChange={(next) => onToggleTopbar(tool.id, next)}
                label={`将${tool.name}显示在顶栏`}
              />}
            </div>
          );
        })}
      </div>
      <div className="cz-tbox-foot">开启后显示在顶栏</div>
    </div>
  );

  if (inline) return content;
  return createPortal(content, document.body);
}
