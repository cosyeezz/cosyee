// 选中翻译的状态：已保存的译文来自会话视图（history 带回的 translations），进行中的译文在这里按会话记着；
// 完成后写回会话视图（服务端已落盘），切换会话不打断进行中的翻译。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReplySource, TranslateLang, TranslationEntry, TranslationMap } from '@cosyee/shared';
import { streamTranslate, translateApi } from '../../../core/translateApi';

export type TranslationPhase = 'loading' | 'streaming' | 'error';

/** 一条要显示的译文：已保存的（entry）和 / 或进行中的（pending，重新翻译时盖在旧译文上） */
export interface TranslationItem {
  key: string;
  source: ReplySource;
  entry?: TranslationEntry;
  pending?: { phase: TranslationPhase; text: string; lang?: TranslateLang; model?: string; error?: string; notice?: string };
}

export interface TranslationActions {
  retry: (item: TranslationItem) => void;
  remove: (item: TranslationItem) => void;
}

interface Pending {
  key: string;
  sessionId: string;
  source: ReplySource;
  phase: TranslationPhase;
  text: string;
  lang?: TranslateLang;
  model?: string;
  error?: string;
  /** 进行中的提示（如额度用尽换号），只在这次翻译里显示，不保存 */
  notice?: string;
  ctrl: AbortController;
}

/** 同一段原文（msgId + toolUseId + exact + 上下文）只对应一条译文 */
export function translationKey(s: ReplySource): string {
  return [s.msgId, s.toolUseId ?? '', s.exact, s.prefix ?? '', s.suffix ?? ''].join('\u0000');
}

function upsertEntry(map: TranslationMap, entry: TranslationEntry): TranslationMap {
  const key = translationKey(entry);
  const list = (map[entry.msgId] ?? []).filter((e) => e.id !== entry.id && translationKey(e) !== key);
  return { ...map, [entry.msgId]: [...list, entry].sort((a, b) => a.at - b.at) };
}

function dropEntry(map: TranslationMap, msgId: string, key: string): TranslationMap {
  const list = map[msgId];
  if (!list) return map;
  const next = list.filter((e) => translationKey(e) !== key);
  if (next.length === list.length) return map;
  const out = { ...map };
  if (next.length) out[msgId] = next;
  else delete out[msgId];
  return out;
}

export interface UseTranslationsOptions {
  sessionId: string | null;
  cwd?: string;
  saved: TranslationMap | undefined;
  /** 写回会话视图里的 translations（只改 sessionId 对应的视图） */
  patchSaved: (sessionId: string, fn: (m: TranslationMap) => TranslationMap) => void;
}

export function useTranslations({ sessionId, cwd, saved, patchSaved }: UseTranslationsOptions) {
  const [pending, setPending] = useState<Map<string, Pending>>(() => new Map());
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const patchRef = useRef(patchSaved);
  patchRef.current = patchSaved;
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;

  const pkey = (sid: string, key: string) => `${sid}\u0001${key}`;

  const update = useCallback((id: string, fn: (p: Pending) => Pending | null) => {
    setPending((prev) => {
      const cur = prev.get(id);
      if (!cur) return prev;
      const next = new Map(prev);
      const v = fn(cur);
      if (v) next.set(id, v);
      else next.delete(id);
      return next;
    });
  }, []);

  const start = useCallback((sid: string, source: ReplySource) => {
    const key = translationKey(source);
    const id = pkey(sid, key);
    pendingRef.current.get(id)?.ctrl.abort();
    const ctrl = new AbortController();
    const p: Pending = { key, sessionId: sid, source, phase: 'loading', text: '', ctrl };
    setPending((prev) => new Map(prev).set(id, p));
    const live = () => !ctrl.signal.aborted;
    void streamTranslate(
      { sessionId: sid, ...(cwdRef.current ? { cwd: cwdRef.current } : {}), source, lang: 'auto' },
      (ev) => {
        if (!live()) return;
        if (ev.type === 'start') {
          update(id, (c) => (c.ctrl === ctrl ? { ...c, lang: ev.lang, model: ev.model } : c));
        } else if (ev.type === 'delta') {
          update(id, (c) => (c.ctrl === ctrl ? { ...c, phase: 'streaming', text: c.text + ev.text } : c));
        } else if (ev.type === 'switch') {
          update(id, (c) => (c.ctrl === ctrl ? { ...c, notice: ev.message } : c));
        } else if (ev.type === 'done') {
          patchRef.current(sid, (m) => upsertEntry(m, ev.entry));
          update(id, (c) => (c.ctrl === ctrl ? null : c));
        } else {
          update(id, (c) => (c.ctrl === ctrl ? { ...c, phase: 'error', error: ev.message } : c));
        }
      },
      ctrl.signal,
    );
  }, [update]);

  const translate = useCallback((source: ReplySource) => {
    if (sessionId) start(sessionId, source);
  }, [sessionId, start]);

  const retry = useCallback((item: TranslationItem) => {
    if (sessionId) start(sessionId, item.source);
  }, [sessionId, start]);

  const remove = useCallback((item: TranslationItem) => {
    if (!sessionId) return;
    const id = pkey(sessionId, item.key);
    const p = pendingRef.current.get(id);
    if (p) {
      p.ctrl.abort();
      update(id, () => null);
    }
    if (item.entry) {
      const entryId = item.entry.id;
      patchRef.current(sessionId, (m) => dropEntry(m, item.source.msgId, item.key));
      void translateApi.remove(sessionId, entryId).catch(() => { /* 本地已移除；服务端失败下次加载会再出现 */ });
    }
  }, [sessionId, update]);

  // 卸载时中止全部进行中的翻译
  useEffect(() => () => { for (const p of pendingRef.current.values()) p.ctrl.abort(); }, []);

  const items = useMemo<TranslationItem[]>(() => {
    const out = new Map<string, TranslationItem>();
    for (const list of Object.values(saved ?? {})) {
      for (const e of list) {
        const key = translationKey(e);
        const { msgId, toolUseId, exact, prefix, suffix } = e;
        out.set(key, { key, source: { msgId, toolUseId, exact, prefix, suffix }, entry: e });
      }
    }
    if (sessionId) {
      for (const p of pending.values()) {
        if (p.sessionId !== sessionId) continue;
        const prev = out.get(p.key);
        out.set(p.key, {
          key: p.key,
          source: p.source,
          ...(prev?.entry ? { entry: prev.entry } : {}),
          pending: { phase: p.phase, text: p.text, ...(p.lang ? { lang: p.lang } : {}), ...(p.model ? { model: p.model } : {}), ...(p.error ? { error: p.error } : {}), ...(p.notice ? { notice: p.notice } : {}) },
        });
      }
    }
    return [...out.values()];
  }, [saved, pending, sessionId]);

  const actions = useMemo<TranslationActions>(() => ({ retry, remove }), [retry, remove]);
  return { items, translate, actions };
}
