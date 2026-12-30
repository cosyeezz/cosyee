import { useCallback, useEffect, useRef } from 'react';
import type { SessionConfig, SessionPatch } from '@cosyee/shared';
import { api } from '../core/api';

const fields = ['model', 'effort', 'permissionMode', 'ultracode'] as const;
type Field = typeof fields[number];
const labels: Record<Field, string> = { model: '模型', effort: '思考强度', permissionMode: '权限模式', ultracode: '超强模式' };
const effective = { now: '已生效', 'next-turn': '下一轮生效', 'next-start': '引擎下次启动时生效' };
const value = (c: SessionConfig, key: Field) => key === 'ultracode' ? !!c[key] : key === 'permissionMode' ? c[key] ?? 'auto' : c[key];
export function settingChanges(prev: SessionConfig, next: SessionConfig): Field[] {
  return fields.filter(k => (k !== 'model' || !!next.model) && value(prev, k) !== value(next, k));
}

export interface SessionConfigureOptions {
  isCurrent: (id: string) => boolean;
  restore: (id: string, setting: Partial<SessionConfig>) => void;
  publish?: (id: string, config: SessionConfig) => void;
  notify: (message: string, failed: boolean) => void;
}

interface Queue {
  confirmed: SessionConfig;
  pending: number;
  failed: boolean;
  touched: Set<Field>;
  applied: Map<Field, string>;
}

/** 请求与工具草稿共用发送队列；这里只合并本窗口的乐观值与逐字段回执。 */
export function useSessionConfigure(options: SessionConfigureOptions) {
  const live = useRef(options);
  live.current = options;
  const alive = useRef(false);
  const queues = useRef(new Map<string, Queue>());
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const versions = useRef(new Map<string, number>());
  const push = useCallback((id: string, config: SessionConfig, revision: number) => {
    if (revision <= (versions.current.get(id) ?? -1)) return;
    versions.current.set(id, revision);
    const q = queues.current.get(id);
    if (q) {
      // 换号等推送替换回滚基线，不覆盖仍在等待确认的界面选择。
      for (const k of q.applied.keys()) {
        if (value(q.confirmed, k) !== value(config, k)) q.applied.delete(k);
      }
      q.confirmed = { ...config };
      q.failed = false;
    } else live.current.publish?.(id, config);
  }, []);

  const configure = useCallback(async (id: string, prev: SessionConfig, next: SessionConfig, changed: Field[], accepted: (actual: SessionConfig) => void) => {
    if (!changed.length) return;
    const q = queues.current.get(id) ?? { confirmed: { ...prev }, pending: 0, failed: false, touched: new Set<Field>(), applied: new Map<Field, string>() };
    queues.current.set(id, q);
    const baseline = q.confirmed;
    q.pending++;
    const patch: SessionPatch = {};
    for (const k of changed) {
      q.touched.add(k);
      Object.assign(patch, { [k]: k === 'effort' && next.effort === 'default' ? null : value(next, k) });
    }
    let failure = '';
    try {
      const result = await api.configureSession(id, patch);
      const version = versions.current.get(id) ?? -1;
      if (result.revision < version) return;
      versions.current.set(id, result.revision);
      for (const k of changed) {
        const field = result.fields[k];
        if (!field?.ok) {
          failure ||= `${labels[k]}未更改，${field?.error?.message ?? '引擎未返回该项的设置结果'}`;
          continue;
        }
        const actual = k === 'effort' && field.actual === null ? 'default' : field.actual ?? value(next, k);
        if (result.revision > version) Object.assign(q.confirmed, { [k]: actual });
        else if (value(q.confirmed, k) !== actual) continue;
        q.applied.set(k, `${labels[k]}：${actual !== value(next, k) ? `实际采用 ${actual} · ` : ''}${effective[field.effective]}`);
      }
      if (!failure && alive.current) accepted({ ...q.confirmed });
    } catch (error) {
      failure = `设置未更改，${error instanceof Error ? error.message : '请求失败'}`;
    } finally {
      if (failure && baseline === q.confirmed) q.failed = true;
      if (!--q.pending) queues.current.delete(id);
      if (alive.current) {
        if (!q.pending) {
          if (q.failed) live.current.restore(id, Object.fromEntries([...q.touched].map(k => [k, q.confirmed[k]])));
          live.current.publish?.(id, q.confirmed);
        }
        if (live.current.isCurrent(id) && (failure || !q.pending && q.applied.size)) {
          live.current.notify(failure || [...q.applied.values()].join('；'), !!failure);
          q.applied.clear();
        }
      }
    }
  }, []);
  return { configure, push };
}
