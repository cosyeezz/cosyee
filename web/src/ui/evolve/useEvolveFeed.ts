// 自我优化的摘要来源：启动时读一次未处理问题的汇总，之后跟着服务端推送（t:'evolve'）更新。
// 推送带 trigger 表示「某个对象刚达到阈值 / 出现严重问题」，用来弹一次轻提示；不带 trigger 只是问题清单变了，静默刷新。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EvolveSummary, EvolveTarget } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { scheduleIdle } from '../../core/idle';
import { isIssueList, isSummary } from './model';

export interface EvolveFeed {
  summary: EvolveSummary | null;
  /** 每收到一次推送加一：面板据此静默刷新当前列表 */
  rev: number;
  /** 待展示的轻提示（对象 + 序号，同一对象再次触发会换序号重新弹） */
  toast: { target: EvolveTarget; seq: number } | null;
  dismissToast: () => void;
  /** 切换全局自我优化开关（乐观更新，失败时回滚并抛出） */
  setEnabled: (enabled: boolean) => Promise<void>;
}

export function useEvolveFeed(): EvolveFeed {
  const [summary, setSummary] = useState<EvolveSummary | null>(null);
  const [rev, setRev] = useState(0);
  const [toast, setToast] = useState<EvolveFeed['toast']>(null);
  const seq = useRef(0);

  useEffect(() => {
    let alive = true;
    const load = () => {
      api.evolveIssues('open').then(
        (r) => {
          if (alive && isIssueList(r)) {
            setSummary(r.summary);
            setRev((n) => n + 1);
            if (!r.summary.enabled) setToast(null);
          }
        },
        () => {}, // 接口还没有（404）或暂时失败：入口照常显示，面板里给空态
      );
    };
    const cancelIdle = scheduleIdle(load, { delayMs: 500, timeoutMs: 2500 });
    const off = socket.on((m) => {
      if (m.t !== 'evolve' || !isSummary(m.summary)) return;
      setSummary(m.summary);
      setRev((n) => n + 1);
      if (!m.summary.enabled) setToast(null);
      else if (m.summary.trigger) setToast({ target: m.summary.trigger, seq: ++seq.current });
    });
    const offReconnect = socket.onReconnect(load);
    return () => {
      alive = false;
      cancelIdle();
      off();
      offReconnect();
    };
  }, []);

  const dismissToast = useCallback(() => setToast(null), []);
  const setEnabled = useCallback(async (enabled: boolean) => {
    let prev: EvolveSummary | null = null;
    setSummary((cur) => {
      prev = cur;
      return cur ? { ...cur, enabled } : cur;
    });
    if (!enabled) setToast(null);
    try {
      const res = await api.setEvolveSettings(enabled);
      setSummary((cur) => (cur ? { ...cur, enabled: res.enabled } : cur));
    } catch (e) {
      setSummary((cur) => (prev && cur ? { ...cur, enabled: prev.enabled } : prev));
      throw e;
    }
  }, []);
  return { summary, rev, toast, dismissToast, setEnabled };
}
