import type { PickedItem } from '@cosyee/shared';
import { itemKind, serialize, splitMentions } from '../../core/composer';
import { createChipElement } from './chipElement';
import { clearSessionDraft, readSessionDraft, writeSessionDraft } from './draft';
import { insertNodesAt, isEditorEmpty, readSegments } from './editorDom';
import { scanDictation } from './mdEditorDom';
import { DictationRange, type DictationSpan } from './dictationRange';

export function textToNodes(text: string): Node[] {
  return splitMentions(text).map(seg => seg.t === 'text' ? document.createTextNode(seg.text)
    : createChipElement({ kind: seg.kind, path: seg.path, label: '' }));
}

type Editor = {
  ed: HTMLElement; blocked(): boolean; quoted(): boolean; changed(target?: DictationSpan): void;
  uploading(count: number): void; hint(message: string): void;
  save(): void; resume(): void;
};
export type DraftOwner = { id: string | null; inactive?: boolean; detached?: boolean; notified?: boolean };
type Key = string | DraftOwner;
export const keyOf = (owner: DraftOwner) => owner.id ?? owner;
type Slot = { el: HTMLElement; setProgress(ratio: number): void; progress?: number; placed?: boolean };
type Voice = { owner: DraftOwner; range: DictationRange; cancel(): void };
type Change = { kind: 'text'; text: string; how?: 'append' | 'replace' | 'prefill' }
  | { kind: 'files'; items: PickedItem[]; saved?: Range | null; slot?: Slot; failure?: string }
  | { kind: 'voice'; voice: Voice; text: string; final: boolean };

/** 每个页面一个。无编号时只认发起的那次挂载，自己的首发才可认领编号。 */
export class DraftWrites {
  private editors = new Map<string | null, (Editor & { owner: DraftOwner })[]>();
  private uploads = new Map<Key, Set<Slot>>();
  private waiting: { owner: DraftOwner; change: Change }[] = [];
  private purged = new Set<string>();
  private voices = new Set<Voice>();
  constructor(private notify: (message: string) => void) {}

  private current(key: Key | null) {
    return key && typeof key !== 'string' ? this.editors.get(null)?.find(e => e.owner === key) : this.editors.get(key)?.at(-1);
  }

  private release(id: string, editor: Editor) {
    for (const slot of this.uploads.get(id) ?? []) {
      // 已放过但不在 DOM 的占位是用户删除的：不再投放，仍计入在途请求。
      if (!editor.ed.contains(slot.el)) continue;
      slot.el.remove();
      slot.placed = false;
    }
  }

  attach(owner: DraftOwner, handlers: Editor) {
    const editor = { ...handlers, owner };
    const stack = this.editors.get(owner.id) ?? [];
    const previous = stack.at(-1);
    if (owner.id && previous) {
      previous.save();
      this.release(owner.id, previous);
    }
    stack.push(editor);
    this.editors.set(owner.id, stack);
    editor.resume();
    editor.uploading(this.count(keyOf(owner)));
    this.flush();
    return () => {
      if (owner.detached) return;
      const { id } = owner;
      owner.detached = true;
      const stack = this.editors.get(id)!;
      const active = stack.at(-1) === editor;
      stack.splice(stack.indexOf(editor), 1);
      if (!stack.length) this.editors.delete(id);
      if (!id) this.uploads.delete(owner);
      else if (active) {
        this.release(id, editor);
        const next = stack.at(-1);
        next?.resume();
        next?.uploading(this.count(id));
      }
      this.flush();
    };
  }

  adopt(id: string) {
    const stack = this.editors.get(null);
    if (!stack) return;
    const editor = stack.pop()!;
    if (!stack.length) this.editors.delete(null);
    const slots = this.uploads.get(editor.owner);
    if (slots) {
      this.uploads.delete(editor.owner);
      this.uploads.set(id, slots);
    }
    editor.owner.id = id;
    this.editors.set(id, [editor]);
  }
  deleted(id: string) { return this.purged.has(id); }
  purge(id: string) {
    this.purged.add(id);
    this.waiting = this.waiting.filter(entry => entry.owner.id !== id);
    this.uploads.delete(id);
    for (const voice of this.voices) if (voice.owner.id === id) voice.cancel();
    clearSessionDraft(id);
  }

  start(voice: Voice) { this.voices.add(voice); }
  stop(voice: Voice) {
    this.voices.delete(voice);
    // 释放已排队的结果；write 的登记检查另拦取消后才到达的回调。
    this.dequeue(voice);
  }
  private dequeue(voice: Voice) {
    this.waiting = this.waiting.filter(entry => entry.change.kind !== 'voice' || entry.change.voice !== voice);
  }
  sent(id: Key) {
    // 匿名框各有正文，同步首发认领的是实际提交者。
    if (typeof id !== 'string') {
      const stack = this.editors.get(null)!;
      stack.push(...stack.splice(stack.findIndex(e => e.owner === id), 1));
    }
    for (const voice of this.voices) if (keyOf(voice.owner) === id) {
      if (voice.range.shown) voice.cancel();
      else voice.range.reset();
    }
  }
  target(ed: HTMLElement, event: InputEvent): DictationSpan | undefined {
    if (!this.voices.size) return;
    const sel = window.getSelection();
    const range = event.getTargetRanges?.()[0] ?? (sel?.rangeCount ? sel.getRangeAt(0) : null);
    if (!range) return;
    const { offsets: [from, to] } = scanDictation(ed, [
      { node: range.startContainer, offset: range.startOffset }, { node: range.endContainer, offset: range.endOffset },
    ]);
    if (from < 0 || to < 0 || (from === to && event.inputType.startsWith('delete'))) return;
    return { from, to };
  }
  track(id: Key, ed: HTMLElement, target?: DictationSpan) {
    for (const voice of this.voices) if (keyOf(voice.owner) === id) {
      const sel = !target && ed.isConnected ? window.getSelection() : null;
      const { text, offsets: [caret] } = scanDictation(ed, sel?.focusNode ? [{ node: sel.focusNode, offset: sel.focusOffset }] : []);
      voice.range.move(text, target, caret >= 0 ? caret : undefined);
    }
  }

  restore(id: string, text: string, how?: 'append' | 'replace' | 'prefill') {
    this.write({ id }, { kind: 'text', text, how });
  }
  count(id: Key) { return this.uploads.get(id)?.size ?? 0; }
  begin(owner: DraftOwner, slots: Slot[], at: Range | null) {
    if (owner.id ? this.deleted(owner.id) : owner.detached) return;
    const id = keyOf(owner);
    const pending = this.uploads.get(id) ?? new Set<Slot>();
    for (const slot of slots) pending.add(slot);
    this.uploads.set(id, pending);
    this.current(id)?.uploading(pending.size);
    this.place(id, pending, owner.detached ? null : at);
  }
  progress(owner: DraftOwner, slot: Slot, ratio: number) {
    slot.progress = ratio;
    if (slot.placed && !this.current(keyOf(owner))?.blocked()) slot.setProgress(ratio);
  }
  private place(id: Key, slots: Set<Slot>, at?: Range | null) {
    const editor = this.current(id);
    if (!editor || editor.blocked()) return;
    const nodes: Node[] = [];
    for (const slot of slots) {
      if (slot.progress !== undefined) slot.setProgress(slot.progress);
      if (slot.placed) continue;
      nodes.push(slot.el);
      // 重挂载时旧占位的分隔空格已随正文保存，不能每切换一次再加一份。
      if (slot.placed === undefined) nodes.push(document.createTextNode(' '));
      slot.placed = true;
    }
    if (!nodes.length) return;
    const { ed } = editor;
    if (at === undefined) ed.append(...nodes);
    else {
      ed.focus();
      insertNodesAt(ed, at, nodes);
    }
    editor.changed();
  }
  flush() {
    for (const [id, slots] of this.uploads) this.place(id, slots);
    if (!this.waiting.length) return;
    const pending = this.waiting;
    this.waiting = [];
    for (const { owner, change } of pending) this.write(owner, change);
  }
  write(owner: DraftOwner, change: Change) {
    const { id } = owner;
    if (id && this.deleted(id)) return;
    if (change.kind === 'voice' && !this.voices.has(change.voice)) return;
    const key = keyOf(owner), editor = this.current(key);
    const lost = !id && !editor;
    const blocked = !lost && editor?.blocked();
    if (change.kind === 'voice' && change.final && !blocked) this.stop(change.voice);
    if (lost) {
      if (!owner.notified) this.notify(change.kind === 'voice' ? '语音识别结果没有可写入的会话' : '文件没有可写入的会话');
      owner.notified = true;
      return;
    }
    if (blocked) {
      if (change.kind === 'voice') this.dequeue(change.voice);
      this.waiting.push({ owner, change });
      return;
    }
    // 后台中间结果只记在听写的 lastText，最终结果（含空结果兜底）才落盘。
    if (!editor && change.kind === 'voice' && !change.final) return;
    const draft = editor ? null : readSessionDraft(id);
    if (id && draft && change.kind === 'text') {
      if (change.how === 'prefill' && (draft.text || draft.quotes.length)) return;
      const text = change.how === 'replace' || !draft.text ? change.text : `${draft.text}\n${change.text}`;
      writeSessionDraft(id, { ...draft, text });
      return;
    }
    const ed = editor?.ed ?? document.createElement('div');
    let target: DictationSpan | undefined;
    if (draft?.text) ed.append(...textToNodes(draft.text));
    if (change.kind === 'voice') {
      const { voice, text } = change;
      if (!text) return;
      const draftBody = scanDictation(ed);
      voice.range.replace(draftBody.text, text, edit => draftBody.apply(edit, !!editor));
    } else if (change.kind === 'files') {
      const { slot, items, saved } = change;
      if (slot) {
        const pending = this.uploads.get(key);
        if (!pending?.delete(slot)) return;
        if (!pending.size) this.uploads.delete(key);
        editor?.uploading(pending.size);
        if (slot.placed && !ed.contains(slot.el)) return;
        if (change.failure) {
          slot.el.remove();
          editor?.hint(change.failure);
          editor?.changed();
          return;
        }
      }
      const chips = items.map(it => createChipElement({ kind: itemKind(it), path: it.path, label: '', token: it.previewToken }));
      if (slot?.placed) {
        // 上传回执与当前光标无关，零宽占位变为正式附件是原位插入。
        if (this.voices.size) {
          const { offsets: [at] } = scanDictation(ed, [{ node: slot.el, offset: 0 }]);
          target = { from: at, to: at };
        }
        slot.el.replaceWith(...chips);
      } else {
        const nodes = chips.flatMap(chip => [chip, document.createTextNode(' ')]);
        if (editor) {
          ed.focus();
          insertNodesAt(ed, saved ?? null, nodes);
        } else ed.append(...nodes);
      }
    } else {
      const { text, how } = change;
      if (how === 'prefill' && (ed.textContent || !isEditorEmpty(ed) || editor?.quoted())) return;
      if (how !== 'replace' && !isEditorEmpty(ed)) ed.append(document.createTextNode('\n'));
      else if (!this.count(key)) ed.replaceChildren();
      else if (how === 'replace') ed.replaceChildren(...ed.querySelectorAll('[data-pending]'));
      ed.append(...textToNodes(text));
      if (editor && how && how !== 'prefill') {
        ed.focus();
        window.getSelection()?.collapse(ed, ed.childNodes.length);
        ed.scrollTop = ed.scrollHeight;
      }
    }
    if (editor) editor.changed(target);
    else if (id && draft) {
      if (this.voices.size) this.track(id, ed);
      writeSessionDraft(id, { ...draft, text: serialize(readSegments(ed)) });
    }
  }
}
