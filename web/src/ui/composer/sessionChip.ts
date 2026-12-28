// 输入框里的会话芯片：粘贴或输入了本机已知会话的完整 sessionId（或 会话「标题」（sessionId: id） 整段）后换成芯片，
// 显示「会话图标 + 标题 + 复制按钮」，悬停看完整 id，复制按钮复制真实 id；发送时 readSegments 把它还原成 会话「标题」（sessionId: id）。
// 芯片是 .cz-chip（着色、光标换算时和文件标签一样当一个字符），带 data-sid，不编号、不算附件。代码块 / 行内代码里的 id 不转换。
import { copyText } from '../../core/browser';
import { findSessionRefs, type SessionTitleLookup } from '../../core/sessionRefs';
import { renderIconMarkup } from '../icons/Icon';
import { CHIP_CLASS, SESSION_ID_ATTR, SESSION_TITLE_ATTR } from './editorDom';
import { CHIP_CHAR } from './mdHighlight';
import { getSelectionOffsets, scanEditor, setEditorContent } from './mdEditorDom';

const COPIED_MS = 1500;

export function createSessionChip(id: string, title: string): HTMLElement {
  const el = document.createElement('span');
  el.className = `${CHIP_CLASS} cz-sref--edit`;
  el.contentEditable = 'false';
  el.setAttribute(SESSION_ID_ATTR, id);
  el.setAttribute(SESSION_TITLE_ATTR, title);
  el.title = `会话「${title}」\nsessionId: ${id}`;
  const icon = document.createElement('span');
  icon.className = 'cz-sref__icon';
  icon.innerHTML = renderIconMarkup('message', 13);
  const label = document.createElement('span');
  label.className = 'cz-sref__title';
  label.textContent = title;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cz-sref__copy';
  btn.tabIndex = -1;
  btn.setAttribute('aria-label', '复制会话 ID');
  btn.title = `复制会话 ID：${id}`;
  const setIcon = (copied: boolean) => {
    btn.innerHTML = renderIconMarkup(copied ? 'check' : 'copy', 12);
    btn.classList.toggle('is-copied', copied);
    btn.title = copied ? '已复制' : `复制会话 ID：${id}`;
    btn.setAttribute('aria-label', copied ? '已复制会话 ID' : '复制会话 ID');
  };
  setIcon(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  btn.addEventListener('click', (e) => {
    // 不冒泡到编辑区（编辑区点击标签会打开附件预览）
    e.preventDefault();
    e.stopPropagation();
    void copyText(id).then((ok) => {
      if (!ok) return;
      setIcon(true);
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        setIcon(false);
      }, COPIED_MS);
    });
  });
  el.append(icon, label, btn);
  return el;
}

/**
 * 把编辑区文字里的已知会话 id 换成会话芯片，光标按偏移挪到原位置（落在被换掉的文字里时放到芯片之后）。
 * 返回是否有改动。调用方负责：输入法组合期间不要调用。
 */
export function chipifySessionRefs(root: HTMLElement, lookup: SessionTitleLookup | undefined): boolean {
  if (!lookup) return false;
  const { text, chips, positions } = scanEditor(root);
  // 整段写法的标题区里夹着文件标签时不换（芯片会吞掉标签）
  let candidate = 0;
  const refs = findSessionRefs(text, lookup).filter((r) => {
    while (positions[candidate] < r.start) candidate++;
    return !(positions[candidate] < r.end);
  });
  if (!refs.length) return false;
  const sel = getSelectionOffsets(root);
  const mapOffset = (o: number): number => {
    let shift = 0;
    for (const r of refs) {
      if (o >= r.end) shift += r.end - r.start - 1;
      else if (o > r.start) return r.start + 1 - shift;
      else break;
    }
    return o - shift;
  };
  let next = '';
  const nextChips: HTMLElement[] = [];
  let pos = 0;
  let ci = 0;
  const nextPositions: number[] = [];
  const takeChips = (end: number) => {
    while (positions[ci] < end) {
      nextPositions.push(next.length + positions[ci] - pos);
      nextChips.push(chips[ci++]);
    }
  };
  for (const r of refs) {
    const before = text.slice(pos, r.start);
    takeChips(r.start);
    nextPositions.push(next.length + before.length);
    next += before + CHIP_CHAR;
    nextChips.push(createSessionChip(r.id, r.title));
    pos = r.end;
  }
  const rest = text.slice(pos);
  takeChips(text.length);
  next += rest;
  setEditorContent(root, next, nextChips, nextPositions, sel ? { anchor: mapOffset(sel.anchor), focus: mapOffset(sel.focus) } : undefined);
  return true;
}
