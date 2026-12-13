// 代理泄露全局通知：监控发现绕过网关的直连时，在顶部通知栈弹出一张汇总卡，
// 每条可「加入直连」「忽略」「交给 AI」，卡头可「查看」代理页或把全部交给 AI。
// 数据以 GET /api/proxy/monitor 为准（已过滤处理过的与直连后端），WS proxy.leaks 只负责触发刷新。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ProxyLeakEvent, ProxyMonitorView, ProxySettings, ServerMsg } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { Icon } from '../icons/Icon';
import { Button, IconButton } from '../kit';
import { BACKEND_LABEL } from '../flow/subagentLabels';
import { isProxyMonitorView, leakDirectTarget, leakIdentity, optimizePrompt } from '../evolve/ProxyMonitorPanel';
import { isProxySettings, leakDirectPatch } from '../evolve/ProxySection';
import { topNoticeHost } from './topNotices';
import './ProxyLeakNotice.css';

export interface ProxyLeakNoticeClient {
  monitor(): Promise<unknown>;
  settings(): Promise<unknown>;
  saveSettings(patch: Partial<ProxySettings>): Promise<{ settings?: unknown }>;
  handle(id: string, action: 'ignore' | 'direct'): Promise<unknown>;
  subscribe(l: (m: ServerMsg) => void): () => void;
}

const defaultClient: ProxyLeakNoticeClient = {
  monitor: () => api.proxyMonitor(),
  settings: () => api.proxySettings(),
  saveSettings: (patch) => api.saveProxySettings(patch),
  handle: (id, action) => api.proxyMonitorHandle(id, action),
  subscribe: (l) => socket.on(l),
};

export interface ProxyLeakNoticeProps {
  /** 把提示词交给新会话处理 */
  onOptimize?: (text: string) => void;
  /** 打开「网络 › 代理」页 */
  onOpen?: () => void;
  onNotice?: (msg: string) => void;
  client?: ProxyLeakNoticeClient;
  /** 兜底刷新间隔（WS 断线或在代理页处理后同步），默认 30 秒 */
  pollMs?: number;
}

const SHOW = 3;

const remoteText = (e: ProxyLeakEvent) => `${e.remote.includes(':') ? `[${e.remote}]` : e.remote}:${e.remotePort}`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ProxyLeakNotice({ onOptimize, onOpen, onNotice, client = defaultClient, pollMs = 30_000 }: ProxyLeakNoticeProps) {
  const [view, setView] = useState<ProxyMonitorView | null>(null);
  const [settings, setSettings] = useState<ProxySettings | null>(null);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const alive = useRef(true);

  const load = useCallback(async () => {
    const [v, s] = await Promise.all([client.monitor().catch(() => null), client.settings().catch(() => null)]);
    if (!alive.current) return;
    if (isProxyMonitorView(v)) setView(v);
    if (isProxySettings(s)) setSettings(s);
  }, [client]);

  useEffect(() => {
    alive.current = true;
    const off = client.subscribe((m) => { if (m.t === 'proxy.leaks') void load(); });
    const stop = startVisibleInterval(() => void load(), pollMs, { immediate: true });
    return () => { alive.current = false; off(); stop(); };
  }, [client, load, pollMs]);

  const proxyOn = !!settings && settings.mode !== 'off';
  const events = proxyOn && view?.enabled ? view.events : [];
  // 收起后只有出现新的事件才重新弹出
  if (!events.some((e) => !dismissed.has(e.id))) return null;

  const direct = settings ? { cidrs: settings.directCidrs, domains: settings.directDomains } : undefined;
  const shown = expanded ? events : events.slice(0, SHOW);

  const dismiss = () => setDismissed(new Set(events.map((e) => e.id)));

  const run = async (ev: ProxyLeakEvent, action: 'ignore' | 'direct') => {
    setBusyId(ev.id);
    try {
      if (action === 'direct') {
        const t = leakDirectTarget(ev);
        if (!t || !settings) return;
        let patch: Partial<ProxySettings> | null;
        let label: string;
        if (t.kind === 'backend') {
          const list = settings.directBackends ?? [];
          patch = list.includes(t.value) ? null : { directBackends: [...list, t.value] };
          label = `${BACKEND_LABEL[t.value]} 委派改为直连`;
        } else {
          const r = leakDirectPatch(settings, t.value);
          if (!r) return;
          patch = r.patch;
          label = `已把 ${r.value} 加进直连列表，不再报警`;
        }
        if (patch) {
          // 与代理页一致：静默保存，不弹重启确认（这条连接本就直连，加入只为不再报警）
          const r = await client.saveSettings(patch);
          if (alive.current && isProxySettings(r.settings)) setSettings(r.settings);
        }
        onNotice?.(label);
      }
      const v = await client.handle(ev.id, action);
      if (alive.current && isProxyMonitorView(v)) setView(v);
    } catch (e) {
      onNotice?.(`处理直连记录失败：${errText(e)}`);
    } finally {
      if (alive.current) setBusyId(null);
    }
  };

  const optimize = (list: readonly ProxyLeakEvent[]) => {
    const text = optimizePrompt(list, null, direct);
    if (text && onOptimize) onOptimize(text);
  };

  return createPortal(
    <div className="cz-leaknotice" role="region" aria-label="代理直连提醒">
      <div className="cz-leaknotice__head" role="status" aria-live="polite">
        <span className="cz-leaknotice__ic" aria-hidden="true">
          <Icon name="alert" size={14} />
        </span>
        <span className="cz-leaknotice__text">
          <span className="cz-leaknotice__title">发现 {events.length} 条直连</span>
          <span className="cz-leaknotice__sub">这些连接没有经过代理网关</span>
        </span>
        <span className="cz-leaknotice__ops">
          {onOpen && (
            <Button size="sm" variant="ghost" onClick={() => { dismiss(); onOpen(); }}>
              查看
            </Button>
          )}
          {onOptimize && (
            <Button size="sm" variant="primary" title="把全部直连交给新会话，判断该加直连列表还是修代码" onClick={() => { dismiss(); optimize(events); }}>
              交给 AI 处理
            </Button>
          )}
          <IconButton size="sm" aria-label="收起直连提醒" title="收起，有新直连时再提醒" onClick={dismiss}>
            <Icon name="close" size={14} />
          </IconButton>
        </span>
      </div>
      <ul className="cz-leaknotice__list">
        {shown.map((ev) => {
          const target = leakDirectTarget(ev);
          const busy = busyId === ev.id;
          const who = leakIdentity(ev);
          return (
            <li key={ev.id} className="cz-leaknotice__row">
              <span className="cz-leaknotice__main">
                <span className="cz-leaknotice__line" title={`${ev.name}（pid ${ev.pid}）→ ${ev.host ?? ''} ${remoteText(ev)}`}>
                  <span className="cz-leaknotice__who">{who}</span>
                  <span className="cz-leaknotice__arrow" aria-hidden="true">→</span>
                  <span className="cz-leaknotice__dst">{ev.host ?? remoteText(ev)}</span>
                </span>
                <span className="cz-leaknotice__meta" title={ev.chain.join(' › ')}>
                  {ev.count} 次 · {formatAbsoluteTime(ev.lastAt)}{ev.host ? ` · ${remoteText(ev)}` : ''}{ev.chain.length > 1 ? ` · ${ev.chain.join(' › ')}` : ''}
                </span>
              </span>
              <span className="cz-leaknotice__acts">
                <Button
                  size="sm"
                  variant="neutral"
                  loading={busy}
                  disabled={!!busyId || !target || !settings}
                  title={!target ? '无法确定目标（TUN fake-ip），去代理页处理' : target.kind === 'backend' ? '把该委派后端设为直连' : `把 ${target.value} 加进直连列表`}
                  onClick={() => void run(ev, 'direct')}
                >
                  加入直连
                </Button>
                <Button size="sm" variant="ghost" disabled={!!busyId} title="以后不再提醒这条" onClick={() => void run(ev, 'ignore')}>
                  忽略
                </Button>
                {onOptimize && (
                  <IconButton size="sm" aria-label="把这条交给 AI 处理" title="把这条交给 AI 处理" disabled={!!busyId} onClick={() => optimize([ev])}>
                    <Icon name="new-chat" size={14} />
                  </IconButton>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {events.length > SHOW && (
        <button type="button" className="cz-leaknotice__more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起' : `还有 ${events.length - SHOW} 条`}
          <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={12} />
        </button>
      )}
    </div>,
    topNoticeHost(),
  );
}
