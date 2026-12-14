// 邮件列表单行（div role="option"，复选框独立于可点击区；支持悬停显示复选框、长按、右键/更多菜单、Shift 连选）。
import { useRef, type ReactNode } from 'react';
import type { MailAccount, MailSummary } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Badge, IconButton } from '../kit';
import { CATEGORY_META, listDate, senderName } from './mailFormat';

/** 把文本里与搜索词相同（不区分大小写）的片段包进 <mark>；无搜索词原样返回 */
function highlight(text: string, q: string): ReactNode {
  if (!q || !text) return text;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const out: ReactNode[] = [];
  let from = 0;
  let at = lower.indexOf(needle);
  if (at < 0) return text;
  while (at >= 0) {
    if (at > from) out.push(text.slice(from, at));
    out.push(<mark key={at} className="cz-mail-hl">{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
    at = lower.indexOf(needle, from);
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

export interface MailRowProps {
  item: MailSummary;
  account?: MailAccount;
  query: string;
  current: boolean;
  selectMode: boolean;
  checked: boolean;
  onOpen: (id: string) => void;
  onToggleSelect: (id: string, shift: boolean) => void;
  onContextMenu: (item: MailSummary, at: { x: number; y: number }) => void;
  onMoreMenu: (item: MailSummary, anchor: HTMLElement) => void;
}

const LONG_PRESS_MS = 500;

export function MailRow({
  item,
  account,
  query,
  current,
  selectMode,
  checked,
  onOpen,
  onToggleSelect,
  onContextMenu,
  onMoreMenu,
}: MailRowProps) {
  const lpTimer = useRef<number | null>(null);
  const lpStart = useRef<{ x: number; y: number } | null>(null);
  const lpFired = useRef(false);

  const cancelLongPress = () => {
    if (lpTimer.current !== null) {
      window.clearTimeout(lpTimer.current);
      lpTimer.current = null;
    }
    lpStart.current = null;
  };

  const cat = item.ai ? CATEGORY_META[item.ai.category] : null;
  const line = item.ai?.summary || item.snippet;

  const cls = [
    'cz-mail-item',
    item.seen ? '' : 'is-unread',
    selectMode ? 'is-select-mode' : '',
    checked ? 'is-checked' : '',
  ].filter(Boolean).join(' ');

  return (
    <li>
      <div
        role="option"
        tabIndex={0}
        className={cls}
        aria-description={item.seen ? undefined : '未读'}
        aria-current={current ? 'true' : undefined}
        aria-selected={selectMode ? checked : current}
        style={account ? ({ '--acct': account.color } as React.CSSProperties) : undefined}
        onClick={(e) => {
          if (lpFired.current) {
            lpFired.current = false;
            return;
          }
          if (selectMode || e.shiftKey) {
            e.preventDefault();
            onToggleSelect(item.id, e.shiftKey);
            return;
          }
          onOpen(item.id);
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            if (selectMode) onToggleSelect(item.id, e.shiftKey);
            else onOpen(item.id);
          } else if (e.key === ' ' && selectMode) {
            e.preventDefault();
            onToggleSelect(item.id, e.shiftKey);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onContextMenu(item, { x: e.clientX, y: e.clientY });
        }}
        onPointerDown={(e) => {
          if (e.pointerType !== 'touch' && e.button !== 0) return;
          if (e.pointerType === 'mouse') return;
          lpFired.current = false;
          lpStart.current = { x: e.clientX, y: e.clientY };
          lpTimer.current = window.setTimeout(() => {
            lpFired.current = true;
            lpTimer.current = null;
            onToggleSelect(item.id, false);
          }, LONG_PRESS_MS);
        }}
        onPointerMove={(e) => {
          if (!lpStart.current) return;
          if (Math.hypot(e.clientX - lpStart.current.x, e.clientY - lpStart.current.y) > 8) {
            cancelLongPress();
          }
        }}
        onPointerUp={cancelLongPress}
        onPointerCancel={cancelLongPress}
      >
        <div className="cz-mail-item__row">
          <span className="cz-mail-item__lead">
            {!item.seen && <span className="cz-mail-item__unread" aria-hidden="true" />}
            <label
              className="ui-checkbox cz-mail-item__check"
              onClick={(e) => e.stopPropagation()}
            >
              <input
                type="checkbox"
                className="ui-checkbox__input"
                checked={checked}
                aria-label={`选择邮件：${item.subject || '无主题'}`}
                onChange={() => {}}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSelect(item.id, e.shiftKey);
                }}
              />
              <span className="ui-checkbox__box" aria-hidden="true" />
            </label>
          </span>
          <span className="cz-mail-item__from" title={senderName(item.from)}><bdi>{highlight(senderName(item.from), query)}</bdi></span>
          {item.hasAttachments && <Icon name="paperclip" size={12} className="cz-mail-item__clip" />}
          <span className="cz-mail-item__date">{listDate(item.date)}</span>
          <IconButton
            size="sm"
            className="cz-mail-item__more"
            aria-label="更多操作"
            title="更多操作"
            onClick={(e) => {
              e.stopPropagation();
              onMoreMenu(item, e.currentTarget);
            }}
          >
            <Icon name="more" size={14} />
          </IconButton>
        </div>
        <span className="cz-mail-item__subject" title={item.subject}><bdi>{item.subject ? highlight(item.subject, query) : '（无主题）'}</bdi></span>
        {(line || cat?.tag) && (
          <span className="cz-mail-item__row cz-mail-item__row--ai">
            {cat?.tag && <Badge variant={cat.tone}>{cat.name}</Badge>}
            {item.ai?.codes[0] && <span className="cz-mail-item__code">{item.ai.codes[0].value}</span>}
            {line && <span className="cz-mail-item__sum" title={line}><bdi>{highlight(line, query)}</bdi></span>}
          </span>
        )}
      </div>
    </li>
  );
}
