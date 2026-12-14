// 内嵌译文：按 ReplySource 在答复里找回原文，把译文放到选区最后一行所在块的下方
// （列表项放在本项文字之后、嵌套列表之前；其余放在答复顶层块之后）。同一块的多条译文共用一个容器。
// 容器是插进答复 DOM 的 div（带 data-cz-translation，定位原文和选区上下文时跳过），内容用 portal 渲染。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { translateLangLabel, type Turn } from '@cosyee/shared';
import { Icon } from '../../icons/Icon';
import { IconButton } from '../../kit/IconButton';
import { copyText } from '../Markdown';
import { findAnswerForMsgId, locateReplyRange, TRANSLATION_HOST_ATTR } from '../replyAnchor';
import type { TranslationActions, TranslationItem } from './useTranslations';
import './translate.css';

interface Slot {
  /** 容器插在 parent 里、before 之前（before = null 表示末尾） */
  parent: Element;
  before: Node | null;
  /** 分组键：同一块的译文共用容器 */
  block: Element;
}

const LIST_TAGS = new Set(['UL', 'OL']);

/** 由原文 Range 算出译文容器的位置 */
function slotFor(answer: Element, range: Range): Slot | null {
  let node: Node | null = range.endContainer;
  if (node.nodeType === Node.ELEMENT_NODE && range.endOffset > 0) {
    node = node.childNodes[range.endOffset - 1] ?? node;
  }
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!el || !answer.contains(el)) return null;
  const li = el.closest('li');
  if (li && answer.contains(li)) {
    const nested = Array.from(li.children).find((c) => LIST_TAGS.has(c.tagName)) ?? null;
    return { parent: li, before: nested, block: li };
  }
  let top: Element = el;
  while (top.parentElement && top.parentElement !== answer) top = top.parentElement;
  if (top.parentElement !== answer) return null;
  return { parent: answer, before: top.nextSibling, block: top };
}

interface Placement {
  host: HTMLElement;
  items: TranslationItem[];
}

function samePlacements(a: Placement[], b: Placement[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((p, i) => p.host === b[i]!.host && p.items.length === b[i]!.items.length && p.items.every((it, j) => it === b[i]!.items[j]));
}

export interface AnswerTranslationsProps {
  contentRef: RefObject<HTMLElement>;
  turns: readonly Turn[];
  items: readonly TranslationItem[];
  actions: TranslationActions;
}

export function AnswerTranslations({ contentRef, turns, items, actions }: AnswerTranslationsProps) {
  const [placements, setPlacements] = useState<Placement[]>([]);
  const hostsRef = useRef(new Map<Element, HTMLElement>());
  const rafRef = useRef<number | null>(null);
  const inputs = useRef({ turns, items });
  inputs.current = { turns, items };

  const recompute = useCallback(() => {
    const col = contentRef.current;
    const hosts = hostsRef.current;
    const groups = new Map<Element, { slot: Slot; items: TranslationItem[] }>();
    if (col) {
      for (const item of inputs.current.items) {
        const answer = findAnswerForMsgId(col, inputs.current.turns, item.source.msgId, item.source);
        if (!answer) continue;
        const range = locateReplyRange(answer, item.source);
        if (!range) continue;
        const slot = slotFor(answer, range);
        if (!slot) continue;
        const g = groups.get(slot.block);
        if (g) g.items.push(item);
        else groups.set(slot.block, { slot, items: [item] });
      }
    }
    // 不再使用的容器移除
    for (const [block, host] of hosts) {
      if (!groups.has(block)) {
        host.remove();
        hosts.delete(block);
      }
    }
    const next: Placement[] = [];
    for (const [block, { slot, items: list }] of groups) {
      let host = hosts.get(block);
      if (!host) {
        host = document.createElement('div');
        host.setAttribute(TRANSLATION_HOST_ATTR, '');
        host.className = 'cz-tr-host';
        hosts.set(block, host);
      }
      const before = slot.before === host ? host.nextSibling : slot.before;
      if (host.parentNode !== slot.parent || host.nextSibling !== before) slot.parent.insertBefore(host, before);
      next.push({ host, items: list });
    }
    setPlacements((prev) => (samePlacements(prev, next) ? prev : next));
  }, [contentRef]);

  const schedule = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      recompute();
    });
  }, [recompute]);

  useLayoutEffect(() => { recompute(); }, [turns, items, recompute]);

  // 答复 DOM 重建（翻页、合并组、会话切换）后重新落位；忽略容器自身及其内部的变化
  useEffect(() => {
    const col = contentRef.current;
    if (!col || typeof MutationObserver === 'undefined') return;
    const isHost = (n: Node) => n.nodeType === Node.ELEMENT_NODE && (n as Element).hasAttribute(TRANSLATION_HOST_ATTR);
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        const t = r.target.nodeType === Node.ELEMENT_NODE ? (r.target as Element) : r.target.parentElement;
        if (t?.closest(`[${TRANSLATION_HOST_ATTR}]`)) continue;
        if (r.type === 'childList' && [...r.addedNodes, ...r.removedNodes].every(isHost)) continue;
        schedule();
        return;
      }
    });
    mo.observe(col, { childList: true, subtree: true, characterData: true });
    return () => {
      mo.disconnect();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [contentRef, schedule]);

  // 卸载时拿掉插进答复里的容器
  useEffect(() => {
    const hosts = hostsRef.current;
    return () => {
      for (const h of hosts.values()) h.remove();
      hosts.clear();
    };
  }, []);

  return (
    <>
      {placements.map((p) =>
        createPortal(
          <div className="cz-tr" role="group" aria-label="译文">
            {p.items.map((it) => <TranslationRow key={it.key} item={it} actions={actions} showSource={p.items.length > 1} />)}
          </div>,
          p.host,
        ),
      )}
    </>
  );
}

export function TranslationRow({ item, actions, showSource }: { item: TranslationItem; actions: TranslationActions; showSource: boolean }) {
  const { pending, entry } = item;
  const phase = pending?.phase ?? 'done';
  const text = pending ? pending.text : entry?.text ?? '';
  const lang = pending?.lang ?? entry?.lang;
  const model = pending?.model ?? entry?.model;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(id);
  }, [copied]);

  const busy = phase === 'loading' || phase === 'streaming';
  return (
    <div className={`cz-tr__item is-${phase}`} aria-busy={busy || undefined}>
      <div className="cz-tr__head">
        <span className="cz-tr__tag">
          <Icon name="translate" size={12} />
          <span>{lang ? `译文 · ${translateLangLabel(lang)}` : '译文'}</span>
        </span>
        {showSource && <span className="cz-tr__src" title={item.source.exact}>{item.source.exact}</span>}
        {model && <span className="cz-tr__model">{model}</span>}
        <span className="cz-tr__acts">
          {phase === 'done' && (
            <IconButton size="sm" aria-label={copied ? '已复制' : '复制译文'} onClick={() => { void copyText(text).then(() => setCopied(true)); }}>
              <Icon name={copied ? 'check' : 'copy'} size={13} />
            </IconButton>
          )}
          {!busy && (
            <IconButton size="sm" aria-label="重新翻译" onClick={() => actions.retry(item)}>
              <Icon name="refresh" size={13} />
            </IconButton>
          )}
          <IconButton size="sm" aria-label={busy ? '停止翻译' : '移除译文'} onClick={() => actions.remove(item)}>
            <Icon name={busy ? 'stop' : 'close'} size={busy ? 11 : 13} />
          </IconButton>
        </span>
      </div>
      {busy && pending?.notice && <p className="cz-tr__notice">{pending.notice}</p>}
      {phase === 'loading' && (
        <div className="cz-tr__skel" aria-label="正在翻译">
          <span className="ui-skeleton" />
          <span className="ui-skeleton" />
        </div>
      )}
      {phase === 'error' && <p className="cz-tr__err" role="alert">{pending?.error || '翻译失败'}</p>}
      {(phase === 'streaming' || phase === 'done') && (
        <p className="cz-tr__text">
          {text}
          {phase === 'streaming' && <span className="cz-tr__caret" aria-hidden />}
        </p>
      )}
      {phase === 'error' && entry && <p className="cz-tr__text is-stale">{entry.text}</p>}
    </div>
  );
}
