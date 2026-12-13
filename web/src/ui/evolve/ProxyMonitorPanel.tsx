// 应用代理「泄露监控与自检」：轮询服务端进程树的 TCP 连接，发现绕过网关直连外网的只报警（不拦截）；
// 自检分别核对服务端、子进程、内置浏览器的出口与 WebRTC 候选地址，以及 ssh、用户例外等配置。
// 可按委派后端、域名或 IP 设置直连，也可忽略单条记录或交给模型优化。
import { useCallback, useEffect, useRef, useState } from 'react';
import { BACKEND_LABEL } from '../flow/subagentLabels';
import { isDelegateBackendId, type DelegateBackendId } from '@cosyee/shared';
import type { ProxyCheckStatus, ProxyLeakEvent, ProxyMonitorView, ProxySelfCheckResult } from '@cosyee/shared';
import { api } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { Button, StatusDot, Switch } from '../kit';

const POLL_MS = 5000;
const SHOW_EVENTS = 8;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function isProxyMonitorView(v: unknown): v is ProxyMonitorView {
  const o = v as ProxyMonitorView | null;
  return !!o && typeof o === 'object' && typeof o.enabled === 'boolean' && Array.isArray(o.events);
}

export function isSelfCheckResult(v: unknown): v is ProxySelfCheckResult {
  const o = v as ProxySelfCheckResult | null;
  return !!o && typeof o === 'object' && typeof o.at === 'number' && Array.isArray(o.items);
}

export const CHECK_TONE: Record<ProxyCheckStatus, 'ok' | 'danger' | 'warn' | 'muted'> = {
  pass: 'ok',
  fail: 'danger',
  warn: 'warn',
  skip: 'muted',
};
const CHECK_TEXT: Record<ProxyCheckStatus, string> = { pass: '通过', fail: '未通过', warn: '注意', skip: '跳过' };

/** 监控状态一行：开关右侧的说明 */
export function monitorLine(v: ProxyMonitorView, proxyOn: boolean): string {
  if (!proxyOn) return '开启应用代理后才监控';
  if (!v.enabled) return '已关闭';
  if (v.error) return v.error;
  if (!v.running) return '未运行';
  const parts = [`每 ${Math.round(v.intervalMs / 100) / 10} 秒扫描`, `跟踪 ${v.trackedPids} 个进程`];
  if (v.scanMs !== null) parts.push(`单次 ${v.scanMs} ms`);
  return parts.join(' · ');
}

/** 远端落在 TUN fake-ip 段（198.18.0.0/15）：看不到真实目标 */
export function isFakeIp(ip: string): boolean {
  const m = /^198\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(ip);
  return !!m && (m[1] === '18' || m[1] === '19');
}

export function leakIdentity(ev: ProxyLeakEvent): string {
  if (ev.kind === 'claude-main') return 'Claude 主会话';
  if (ev.backend) return (isDelegateBackendId(ev.backend) ? BACKEND_LABEL[ev.backend] : ev.backend) + ' 委派';
  if (ev.kind === 'claude-delegate') return 'Claude 委派';
  if (ev.kind === 'codex') return 'Codex';
  if (ev.kind === 'pi') return 'Pi';
  return ev.name;
}

/** 一条直连「加入直连」时要加的条目：有域名加域名，否则加 IP；fake-ip 返回 null */
export function leakDirectTarget(ev: ProxyLeakEvent): { kind: 'domain' | 'ip'; value: string } | { kind: 'backend'; value: DelegateBackendId } | null {
  if (ev.backend && ev.kind !== 'claude-main') {
    return isDelegateBackendId(ev.backend) ? { kind: 'backend', value: ev.backend } : null;
  }
  if (ev.host) return { kind: 'domain', value: ev.host.toLowerCase() };
  if (isFakeIp(ev.remote)) return null;
  return { kind: 'ip', value: ev.remote + (ev.remote.includes(':') ? '/128' : '/32') };
}

const remoteText = (e: ProxyLeakEvent) => `${e.remote.includes(':') ? `[${e.remote}]` : e.remote}:${e.remotePort}`;

/** 当前直连列表（用户条目），写进优化提示词供模型判断 */
export interface DirectList { cidrs: readonly string[]; domains: readonly string[] }

/** 「优化」发给新会话的提示词：直连事件 + 最近一次自检里未通过 / 需注意的项；都没有返回 null */
export function optimizePrompt(
  events: readonly ProxyLeakEvent[],
  check: ProxySelfCheckResult | null,
  direct?: DirectList,
): string | null {
  const bad = (check?.items ?? []).filter((i) => i.status === 'fail' || i.status === 'warn');
  if (!events.length && !bad.length) return null;
  const lines = ['Cosyee 内置代理的泄露监控发现以下问题，请逐条处理。', ''];
  if (events.length) {
    lines.push(`## 绕过网关的直连（${events.length} 条）`);
    for (const e of events) {
      const host = e.host ? `${e.host}（${remoteText(e)}，域名取自系统 DNS 缓存）` : isFakeIp(e.remote) ? `${remoteText(e)}（TUN fake-ip，真实目标未知）` : `${remoteText(e)}（未识别到域名）`;
      const identity = [e.backend && 'backend=' + e.backend, e.kind && 'kind=' + e.kind].filter(Boolean).join(', ');
      lines.push(`- ${identity ? leakIdentity(e) + ' [' + identity + '] ' : ''}${e.name}（pid ${e.pid}）→ ${host}，${e.count} 次，首次 ${formatAbsoluteTime(e.firstAt)}，最近 ${formatAbsoluteTime(e.lastAt)}；进程链 ${e.chain.join(' › ') || '无'}`);
    }
    lines.push('');
  }
  if (direct) {
    lines.push('## 当前直连列表（用户条目）');
    lines.push(`- 域名：${direct.domains.join('、') || '无'}`);
    lines.push(`- 网段：${direct.cidrs.join('、') || '无'}`);
    lines.push('- 另默认直连本机、局域网、tailnet 与 .local。');
    lines.push('');
  }
  if (bad.length && check) {
    lines.push(`## 自检（${formatAbsoluteTime(check.at)}）未通过或需注意的项`);
    for (const i of bad) lines.push(`- [${CHECK_TEXT[i.status]}] ${i.label}：${i.detail}`);
    lines.push('');
  }
  lines.push(
    '要求：',
    '- 逐条判断原因：是本该直连的目标（如国内服务、内网），还是代码绕过了网关（没走全局 dispatcher、没继承 HTTP(S)_PROXY、自建 socket 等）。',
    '- 本该直连的，建议加进代理页的「直连列表」，写明要加的域名或网段，不要自行修改用户设置。',
    '- 绕过网关的，定位到源码并修复（给出 file:line），让它经网关出网；代理不通时必须失败，不能回落直连。',
    '- 模型 Bash 自己发起的直连（curl --noproxy、ssh、原始 socket）应用层拦不住，说明情况即可。',
  );
  return lines.join('\n');
}

export interface ProxyMonitorPanelProps {
  active: boolean;
  /** 应用代理已开启（mode≠off） */
  proxyOn: boolean;
  enabled: boolean;
  /** 改监控开关：走代理设置 */
  onToggle: (on: boolean) => Promise<void>;
  onNotice: (msg: string) => void;
  /** 「优化」：把直连事件与自检结果交给新会话处理 */
  onOptimize?: (text: string) => void;
  /** 当前直连列表，写进优化提示词 */
  direct?: DirectList;
  savingDirect?: boolean;
  onSetBackendDirect: (backend: DelegateBackendId) => Promise<boolean>;
  /** 「加入直连」：把一条直连的域名或 IP 加进直连列表，成功返回 true */
  onAddDirect: (target: { kind: 'domain' | 'ip'; value: string }) => Promise<boolean>;
}

export function ProxyMonitorPanel({ active, proxyOn, enabled, onToggle, onNotice, onOptimize, direct, onAddDirect, onSetBackendDirect, savingDirect }: ProxyMonitorPanelProps) {
  const [view, setView] = useState<ProxyMonitorView | null>(null);
  const [check, setCheck] = useState<ProxySelfCheckResult | null>(null);
  const [busy, setBusy] = useState<'toggle' | 'check' | 'clear' | null>(null);
  const [handling, setHandling] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(() => {
    api.proxyMonitor().then((v) => { if (alive.current && isProxyMonitorView(v)) setView(v); }, () => undefined);
  }, []);

  useEffect(() => {
    if (!active) return;
    api.proxySelfCheckLast().then((r) => { if (alive.current && isSelfCheckResult(r)) setCheck(r); }, () => undefined);
    return startVisibleInterval(load, POLL_MS, { immediate: true });
  }, [active, load]);

  // 开关变化后立即刷新一次，不等下一轮
  useEffect(() => { if (active) load(); }, [active, enabled, proxyOn, load]);

  const toggle = async (on: boolean) => {
    setBusy('toggle');
    try {
      await onToggle(on);
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const runCheck = async () => {
    setBusy('check');
    try {
      const r = await api.proxySelfCheck();
      if (alive.current && isSelfCheckResult(r)) setCheck(r);
      load();
    } catch (e) {
      onNotice(`自检失败：${errText(e)}`);
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const clear = async () => {
    setBusy('clear');
    try {
      const v = await api.proxyMonitorClear();
      if (alive.current && isProxyMonitorView(v)) setView(v);
    } catch (e) {
      onNotice(`清空失败：${errText(e)}`);
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const handle = async (ev: ProxyLeakEvent, action: 'ignore' | 'direct') => {
    setHandling(true);
    try {
      if (action === 'direct') {
        const t = leakDirectTarget(ev);
        if (!t) return;
        const saved = t.kind === 'backend' ? await onSetBackendDirect(t.value) : await onAddDirect(t);
        if (!saved) return;
      }
      const v = await api.proxyMonitorHandle(ev.id, action);
      if (alive.current && isProxyMonitorView(v)) setView(v);
    } catch (e) {
      onNotice(`处理直连记录失败：${errText(e)}`);
    } finally {
      if (alive.current) setHandling(false);
    }
  };

  const events = view?.events ?? [];
  const shown = showAll ? events : events.slice(0, SHOW_EVENTS);
  const failed = check?.items.filter((i) => i.status === 'fail').length ?? 0;
  const warned = check?.items.filter((i) => i.status === 'warn').length ?? 0;
  // 标题栏「优化」只管自检问题；直连记录的优化入口在直连框里
  const checkPrompt = onOptimize ? optimizePrompt([], check, direct) : null;
  const leakPrompt = onOptimize && proxyOn && enabled ? optimizePrompt(events, check, direct) : null;

  return (
    <div className="cz-evolve-leak">
      <div className="cz-evolve-leak__head">
        <h4 className="cz-evolve-proxy__sub">泄露监控</h4>
        <Button
          size="sm"
          variant="neutral"
          className="cz-evolve-proxy__refresh"
          disabled={busy === 'check' || !proxyOn}
          title={proxyOn ? '核对服务端、子进程、内置浏览器的出口与 WebRTC，约 10–25 秒' : '开启应用代理后才能自检'}
          onClick={() => void runCheck()}
        >
          {busy === 'check' ? '自检中…' : '自检'}
        </Button>
        {onOptimize && checkPrompt && (
          <Button
            size="sm"
            variant="neutral"
            title="把自检未通过的项交给新会话，判断该改配置还是修代码"
            onClick={() => onOptimize(checkPrompt)}
          >
            优化
          </Button>
        )}
      </div>

      <div className="cz-evolve-proxy__opt cz-evolve-leak__opt">
        <Switch
          size="sm"
          aria-label="泄露监控"
          checked={enabled}
          disabled={busy === 'toggle' || !proxyOn}
          onCheckedChange={(v) => void toggle(v)}
        />
        <span>监控直连</span>
        <span className={`cz-evolve-dim${view?.error && proxyOn && enabled ? ' cz-evolve-proxy__err' : ''}`}>
          {view ? monitorLine(view, proxyOn) : proxyOn ? '读取中…' : '开启应用代理后才监控'}
        </span>
      </div>

      {check && (
        <div className="cz-evolve-leak__box" aria-label="自检结果">
          <div className="cz-evolve-leak__box-head">
            <StatusDot tone={failed ? 'danger' : warned ? 'warn' : 'ok'} />
            <span className="cz-evolve-leak__box-title">
              {failed ? `自检 ${failed} 项未通过` : warned ? `自检通过，${warned} 项需注意` : '自检全部通过'}
            </span>
            <span className="cz-evolve-dim">{formatAbsoluteTime(check.at)} · 用时 {(check.durationMs / 1000).toFixed(1)} 秒</span>
          </div>
          <ul className="cz-evolve-leak__checks">
            {check.items.map((it) => (
              <li key={it.id} className={`cz-evolve-leak__check is-${it.status}`}>
                <StatusDot tone={CHECK_TONE[it.status]} />
                <span className="cz-evolve-leak__check-label">{it.label}</span>
                <span className="cz-evolve-leak__check-state">{CHECK_TEXT[it.status]}</span>
                <span className="cz-evolve-leak__check-detail" title={it.detail}>{it.detail}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {proxyOn && enabled && (
        events.length ? (
          <div className="cz-evolve-leak__box is-alert">
            <div className="cz-evolve-leak__box-head">
              <StatusDot tone="danger" />
              <span className="cz-evolve-leak__box-title">发现 {events.length} 条直连</span>
              {view && view.recentCount > 0 && <span className="cz-evolve-dim">近 10 分钟 {view.recentCount} 条</span>}
              <span className="cz-evolve-leak__head-acts">
                <Button size="sm" variant="ghost" disabled={busy === 'clear'} onClick={() => void clear()}>
                  清空
                </Button>
                {onOptimize && leakPrompt && (
                  <Button
                    size="sm"
                    variant="primary"
                    title="把全部直连记录和自检结果交给新会话，判断该加直连列表还是修代码"
                    onClick={() => onOptimize(leakPrompt)}
                  >
                    交给模型优化
                  </Button>
                )}
              </span>
            </div>
            <ul className="cz-evolve-leak__events">
              {shown.map((ev) => (
                <EventRow
                  key={ev.id}
                  ev={ev}
                  disabled={handling || !!savingDirect}
                  onIgnore={() => void handle(ev, 'ignore')}
                  onAdd={() => void handle(ev, 'direct')}
                  onOptimize={onOptimize ? () => { const t = optimizePrompt([ev], null, direct); if (t) onOptimize(t); } : undefined}
                />
              ))}
            </ul>
            {events.length > SHOW_EVENTS && (
              <Button size="sm" variant="ghost" className="cz-evolve-leak__more" onClick={() => setShowAll((v) => !v)}>
                {showAll ? '收起' : `显示全部 ${events.length} 条`}
              </Button>
            )}
          </div>
        ) : view?.running ? (
          <div className="cz-evolve-net__hint">没有发现绕过网关的直连。只看 TCP；存活极短的连接、UDP 和系统 DNS 查询可能漏掉。</div>
        ) : null
      )}
    </div>
  );
}

interface EventRowProps {
  ev: ProxyLeakEvent;
  disabled: boolean;
  onIgnore: () => void;
  onAdd: () => void;
  onOptimize?: () => void;
}

function EventRow({ ev, disabled, onIgnore, onAdd, onOptimize }: EventRowProps) {
  const chain = ev.chain.length > 1 ? ev.chain.join(' › ') : '';
  const target = leakDirectTarget(ev);
  const fake = !ev.host && isFakeIp(ev.remote);
  return (
    <li className="cz-evolve-leak__event">
      <div className="cz-evolve-leak__info" title={`${chain || ev.name}\nPID ${ev.pid} · ${ev.state}\n首次 ${formatAbsoluteTime(ev.firstAt)}`}>
        <div className="cz-evolve-leak__line">
          <span className="cz-evolve-leak__proc" title={ev.cmd}>{leakIdentity(ev)}</span>
          <span className="cz-evolve-leak__arrow" aria-hidden>→</span>
          {ev.host ? (
            <>
              <span className="cz-evolve-leak__remote">{ev.host}</span>
              <span className="cz-evolve-leak__ip">{remoteText(ev)}</span>
            </>
          ) : (
            <span className="cz-evolve-leak__remote">{remoteText(ev)}</span>
          )}
          {fake && <span className="cz-evolve-leak__note">TUN 假 IP，无法确定域名</span>}
        </div>
        {chain && <div className="cz-evolve-leak__chain">{chain}</div>}
      </div>
      <div className="cz-evolve-leak__acts">
        <span className="cz-evolve-leak__when">
          {formatAbsoluteTime(ev.lastAt)}{ev.count > 1 ? ` · ${ev.count} 次` : ''}
        </span>
        {target && (
          <Button
            size="sm"
            variant="neutral"
            disabled={disabled}
            title={target.kind === 'backend' ? BACKEND_LABEL[target.value] + ' 委派及其执行的命令将直接出网'
              : target.kind === 'ip' ? '加入 ' + target.value + '。IP 可能轮换；域名类直连现已经网关登记，不会再误报'
              : '把 ' + target.value + ' 加进直连列表，之后不再报警'}
            onClick={onAdd}
          >
            {target.kind === 'backend' ? '该委派改直连' : '加入直连'}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={disabled} onClick={onIgnore}>忽略</Button>
        {onOptimize && (
          <Button size="sm" variant="neutral" title="只带这一条交给新会话，判断该改配置还是修代码" onClick={onOptimize}>
            优化
          </Button>
        )}
      </div>
    </li>
  );
}
