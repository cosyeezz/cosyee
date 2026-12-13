// 「网络 → 代理」页：服务端出网统一走本地网关（127.0.0.1），网关再转给上游代理。
// 总开关关闭 = 全部直连，页面只剩开关；开启后选方式：跟随系统 / 自定义上游 / 内置内核（订阅与节点见 ProxyKernelPanel），各方式只显示自己的设置。
// 上游不可达或网关起不来时一律失败，不会回落直连；直连只能经「直连列表」放行（默认已直连本机、局域网与 tailnet）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { BACKEND_LABEL } from '../flow/subagentLabels';
import { DELEGATE_BACKEND_IDS, type DelegateBackendId, BROWSER_LANGS, VIDEO_DIRECT_DOMAINS, type BrowserLang, type ProxyMode, type ProxySettings, type ProxyStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { Icon } from '../icons/Icon';
import { isProxyStatus } from '../app/ProxyBanner';
import { ProxyKernelPanel } from './ProxyKernelPanel';
import { ProxyMonitorPanel } from './ProxyMonitorPanel';
import { Badge, Button, Chip, SegmentedControl, Select, StatusDot, Switch, TextField, type SegmentedItem, type SelectOption } from '../kit';

const POLL_MS = 15_000;

type OnMode = Exclude<ProxyMode, 'off'>;
const MODE_ITEMS: readonly SegmentedItem<OnMode>[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'custom', label: '自定义上游' },
  { value: 'kernel', label: '内置内核' },
];
const VIDEO_SET = new Set(VIDEO_DIRECT_DOMAINS);
/** 浏览器语言下拉：本族文字 · 中文名（「跟随出口地区」不重复） */
export const LANG_OPTIONS: readonly SelectOption<BrowserLang>[] = BROWSER_LANGS.map((l) => ({
  value: l.value,
  label: l.value === 'auto' ? l.label : `${l.label} · ${l.zh}`,
}));

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** 白名单输入归类：带 / 或纯 IP 的当 CIDR（单个 IP 补 /32、/128），其余当域名后缀 */
export function classifyDirectEntry(raw: string): { kind: 'cidr' | 'domain'; value: string } | null {
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (v.includes('/')) return { kind: 'cidr', value: v };
  if (IPV4.test(v)) return { kind: 'cidr', value: `${v}/32` };
  if (v.includes(':')) return { kind: 'cidr', value: `${v}/128` };
  return { kind: 'domain', value: v };
}

/** 把一个域名或 IP 加进直连列表要提交的补丁；已在列表里 patch 为 null，无法识别返回 null */
export function leakDirectPatch(settings: ProxySettings, raw: string): { value: string; patch: Partial<ProxySettings> | null } | null {
  const e = classifyDirectEntry(raw);
  if (!e) return null;
  const list = e.kind === 'cidr' ? settings.directCidrs : settings.directDomains;
  if (list.includes(e.value)) return { value: e.value, patch: null };
  return {
    value: e.value,
    patch: e.kind === 'cidr'
      ? { directCidrs: [...settings.directCidrs, e.value] }
      : { directDomains: [...settings.directDomains, e.value] },
  };
}

export function isProxySettings(v: unknown): v is ProxySettings {
  const o = v as ProxySettings | null;
  return !!o && typeof o === 'object' && typeof o.mode === 'string' && Array.isArray(o.directCidrs) && Array.isArray(o.directDomains);
}

export function proxyBadge(st: ProxyStatus | null): { variant: 'neutral' | 'ok' | 'danger'; text: string } {
  if (!st || st.mode === 'off') return { variant: 'neutral', text: '未启用' };
  if (st.gatewayError) return { variant: 'danger', text: '网关未启动 · 已阻断外网' };
  if (st.health.reachable === true) return { variant: 'ok', text: '已连通' };
  if (st.health.reachable === false) return { variant: 'danger', text: '上游不可达 · 已拦截外网' };
  return { variant: 'neutral', text: '检测中' };
}

export interface ProxySectionProps {
  active: boolean;
  kick: number;
  onNotice: (msg: string) => void;
  /** 泄露监控「优化」：把直连事件与自检结果交给新会话 */
  onOptimize?: (text: string) => void;
}

export function ProxySection({ active, kick, onNotice, onOptimize }: ProxySectionProps) {
  const [settings, setSettings] = useState<ProxySettings | null>(null);
  const [status, setStatus] = useState<ProxyStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 选了「自定义」但还没填上游：先展开输入框，保存时一起提交 */
  const [draftMode, setDraftMode] = useState<OnMode | null>(null);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [entryDraft, setEntryDraft] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true);
  const urlRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const loadStatus = useCallback(() => {
    api.proxyStatus().then(
      (s) => { if (alive.current && isProxyStatus(s)) { setStatus(s); setError(null); } },
      (e) => { if (alive.current) setError(errText(e)); },
    );
  }, []);

  useEffect(() => {
    if (!active) return;
    api.proxySettings().then(
      (s) => { if (alive.current) { if (isProxySettings(s)) setSettings(s); else setError('代理设置格式不对'); } },
      (e) => { if (alive.current) setError(errText(e)); },
    );
    return startVisibleInterval(loadStatus, POLL_MS, { immediate: true });
  }, [active, loadStatus, kick]);

  /** quiet：不弹重启确认（从泄露记录加入直连：那条连接本就直连，加入只为不再报警；服务端与网关即时生效） */
  const save = async (key: string, patch: Partial<ProxySettings>, ok?: string, quiet = false): Promise<boolean> => {
    setBusy(key);
    try {
      const r = await api.saveProxySettings(patch);
      if (r.restartRequired && !quiet) {
        const manual = '代理设置已更改，请手动重启服务端和客户端。已启动的浏览器和子进程可能仍使用旧设置。';
        const restart = window.cosyeeDesktop?.restartProxy;
        if (!restart) {
          onNotice(manual);
          window.alert(manual);
        } else if (window.confirm('代理设置已更改，将重启服务与客户端。现在重启吗？')) {
          if (!await restart().catch(() => false)) window.alert(manual);
        } else onNotice(manual);
      }
      if (!alive.current) return true;
      if (isProxySettings(r.settings)) setSettings(r.settings);
      if (isProxyStatus(r.status)) setStatus(r.status);
      if (ok && (quiet || !r.restartRequired)) onNotice(ok);
      return true;
    } catch (e) {
      onNotice(`保存失败：${errText(e)}`);
      return false;
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const pickMode = (m: OnMode) => {
    if (!settings) return;
    if (m === 'custom' && !settings.customUrl) {
      setDraftMode('custom');
      requestAnimationFrame(() => urlRef.current?.focus());
      return;
    }
    // 还没有订阅：先展开导入框，导入成功再启用，避免一切到内核档就断网
    if (m === 'kernel' && !settings.kernel.subscriptions.length) {
      setDraftMode('kernel');
      return;
    }
    setDraftMode(null);
    void save('mode', { mode: m }, '已切换代理方式');
  };

  /** 总开关：关 = mode off（保留 lastMode）；开 = 恢复上次方式，没有则跟随系统 */
  const toggleMaster = (v: boolean) => {
    if (!settings) return;
    if (v) { pickMode(settings.lastMode ?? 'system'); return; }
    if (settings.mode === 'off') { setDraftMode(null); setUrlDraft(null); return; }
    setDraftMode(null);
    void save('mode', { mode: 'off' }, '已关闭内置代理，所有请求直连');
  };

  const saveUrl = async () => {
    const url = (urlDraft ?? settings?.customUrl ?? '').trim();
    if (!url) { onNotice('请填写上游代理地址'); return; }
    const done = await save('url', { mode: 'custom', customUrl: url }, '已保存自定义上游');
    if (done && alive.current) { setUrlDraft(null); setDraftMode(null); }
  };

  const refreshExit = async () => {
    setBusy('exit');
    try {
      const s = await api.proxyExitRefresh();
      if (alive.current && isProxyStatus(s)) setStatus(s);
    } catch (e) {
      onNotice(`探测出口失败：${errText(e)}`);
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const addEntry = async () => {
    if (!settings) return;
    const e = classifyDirectEntry(entryDraft);
    if (!e) return;
    const patch: Partial<ProxySettings> = e.kind === 'cidr'
      ? { directCidrs: [...settings.directCidrs, e.value] }
      : { directDomains: [...settings.directDomains, e.value] };
    if (await save('entry', patch) && alive.current) setEntryDraft('');
  };

  /** 泄露记录「加入直连」：域名加 directDomains，IP 补 /32、/128 加 directCidrs；已在列表里就只提示 */
  const addLeakDirect = async (t: { kind: 'domain' | 'ip'; value: string }): Promise<boolean> => {
    if (!settings) return false;
    const r = leakDirectPatch(settings, t.value);
    if (!r) return false;
    if (!r.patch) { onNotice(`${r.value} 已在直连列表里`); return true; }
    return save('entry', r.patch, `已把 ${r.value} 加进直连列表，不再报警`, true);
  };

  const directBackends = settings?.directBackends ?? [];
  const setBackendDirect = async (backend: DelegateBackendId, direct: boolean) => {
    if (directBackends.includes(backend) === direct) return true;
    const next = direct ? [...directBackends, backend] : directBackends.filter((id) => id !== backend);
    return save('backend', { directBackends: next }, undefined, true);
  };

  const removeEntry = (kind: 'cidr' | 'domain', value: string) => {
    if (!settings) return;
    void save('entry', kind === 'cidr'
      ? { directCidrs: settings.directCidrs.filter((x) => x !== value) }
      : { directDomains: settings.directDomains.filter((x) => x !== value) });
  };

  const badge = proxyBadge(status);

  if (!settings) {
    return (
      <section className="cz-evolve-sec cz-evolve-proxy">
        <div className="cz-evolve-sec__empty">{error ? `读不到代理设置：${error}` : '读取中…'}</div>
      </section>
    );
  }

  const on = settings.mode !== 'off';
  const shown = on || draftMode !== null;
  const mode: OnMode = draftMode ?? (settings.mode === 'off' ? settings.lastMode ?? 'system' : settings.mode);
  const h = status?.health;
  const exit = status?.exit;
  const urlValue = urlDraft ?? settings.customUrl;
  const urlDirty = urlDraft !== null && urlDraft.trim() !== settings.customUrl;
  const entries = [
    ...settings.directCidrs.map((v) => ({ kind: 'cidr' as const, value: v })),
    ...settings.directDomains.filter((v) => !VIDEO_SET.has(v)).map((v) => ({ kind: 'domain' as const, value: v })),
  ];
  const videoEntries = settings.directDomains.filter((v) => VIDEO_SET.has(v));
  const blockedText = on && status
    ? status.gatewayError
      ? `网关未启动，已阻断全部外网：${status.gatewayError}`
      : h?.reachable === false
        ? '上游不可达，已拦截外网。直连列表里的地址不受影响。'
        : null
    : null;
  const entryChip = (kind: 'cidr' | 'domain', value: string) => (
    <Chip
      key={`${kind}:${value}`}
      size="sm"
      className="cz-evolve-proxy__chip"
      disabled={busy === 'entry'}
      onRemove={() => removeEntry(kind, value)}
      removeLabel={`删除 ${value}`}
    >
      {value}
    </Chip>
  );

  return (
    <section className="cz-evolve-sec cz-evolve-proxy">
      <div className="cz-evolve-proxy__master">
        <div className="cz-evolve-proxy__master-text">
          <div className="cz-evolve-proxy__master-title">
            内置代理
            {on && !blockedText && <Badge variant={badge.variant}>{badge.text}</Badge>}
          </div>
          <div className="cz-evolve-dim">
            {shown
              ? '会话、子进程、内置浏览器和服务端出网都经本机网关；代理不通就失败，不会直连。'
              : '关闭后所有请求直连。'}
          </div>
        </div>
        <Switch
          aria-label="内置代理"
          checked={shown}
          disabled={busy === 'mode' || busy === 'url'}
          onCheckedChange={toggleMaster}
        />
      </div>

      {shown && (
        <>
          <div className="cz-evolve-proxy__card">
            <SegmentedControl
              size="sm"
              aria-label="代理方式"
              items={MODE_ITEMS}
              value={mode}
              disabled={busy === 'mode' || busy === 'url'}
              onChange={pickMode}
            />

            {mode === 'system' && (
              <div className="cz-evolve-net__hint">上游取系统代理设置，每 30 秒同步一次。</div>
            )}

            {mode === 'custom' && (
              <>
                <div className="cz-evolve-proxy__row">
                  <TextField
                    ref={urlRef}
                    size="sm"
                    className="cz-evolve-proxy__url"
                    aria-label="上游代理地址"
                    placeholder="http://127.0.0.1:7890 或 socks5://用户:密码@主机:1080"
                    spellCheck={false}
                    autoComplete="off"
                    value={urlValue}
                    onChange={(e) => setUrlDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') void saveUrl(); }}
                  />
                  <Button
                    size="sm"
                    variant={draftMode === 'custom' ? 'primary' : 'neutral'}
                    disabled={busy === 'url' || (!urlDirty && draftMode !== 'custom')}
                    onClick={() => void saveUrl()}
                  >
                    {draftMode === 'custom' ? '保存并启用' : '保存'}
                  </Button>
                  {draftMode === 'custom' && (
                    <Button size="sm" variant="ghost" onClick={() => { setDraftMode(null); setUrlDraft(null); }}>取消</Button>
                  )}
                </div>
                <div className="cz-evolve-net__hint">支持 http 与 socks5，可带用户名密码。</div>
              </>
            )}

            {mode === 'kernel' && (
              <ProxyKernelPanel
                active={active}
                pending={draftMode === 'kernel'}
                onActivate={async () => {
                  if (await save('mode', { mode: 'kernel' }, '已启用内置内核') && alive.current) setDraftMode(null);
                }}
                onCancel={() => setDraftMode(null)}
                onChanged={() => {
                  loadStatus();
                  api.proxySettings().then((s) => { if (alive.current && isProxySettings(s)) setSettings(s); }, () => undefined);
                }}
                onNotice={onNotice}
              />
            )}

            {on && draftMode === null && status && h && (
              <dl className="cz-evolve-proxy__kv">
                <dt>上游</dt>
                <dd>
                  <StatusDot tone={h.reachable === true ? 'ok' : h.reachable === false ? 'danger' : 'muted'} />
                  <span className="cz-evolve-net__mono">{h.upstream ?? '未设置'}</span>
                  {h.reachable === false && h.error && <span className="cz-evolve-proxy__err">{h.error}</span>}
                  {h.reachable === true && h.httpOk === false && <span className="cz-evolve-proxy__err">TCP 通，HTTP 探测失败</span>}
                </dd>
                <dt>出口</dt>
                <dd>
                  {exit ? (
                    <>
                      <span className="cz-evolve-net__mono">{exit.ip}</span>
                      {exit.country && <span className="cz-evolve-tag">{exit.country}</span>}
                      {exit.timezone && <span className="cz-evolve-dim">{exit.timezone}</span>}
                    </>
                  ) : (
                    <span className="cz-evolve-dim">{h.reachable === false ? '无法探测' : '尚未探测'}</span>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="cz-evolve-proxy__refresh"
                    title={exit ? `上次探测 ${formatAbsoluteTime(exit.at)}（${exit.source}）` : undefined}
                    disabled={busy === 'exit' || h.reachable === false} onClick={() => void refreshExit()}>
                    {busy === 'exit' ? '探测中…' : '重新探测'}
                  </Button>
                </dd>
                <dt>网关</dt>
                <dd>
                  <span className="cz-evolve-net__mono">{status.gatewayRunning ? `127.0.0.1:${status.gatewayPort}` : '未运行'}</span>
                  <span className="cz-evolve-dim">· 直连列表放行 {status.directSockets} 条连接</span>
                </dd>
              </dl>
            )}

            {blockedText && (
              <div className="cz-evolve-proxy__block" role="alert">
                <Icon name="alert" size={14} />
                <span>{blockedText}</span>
              </div>
            )}
            {on && status?.portChanged && (
              <div className="cz-evolve-proxy__warn" role="status">
                <Icon name="alert" size={14} />
                <span>原端口被占用，网关已改用 {status.gatewayPort}。重启服务与客户端后全部生效。</span>
              </div>
            )}
            {on && status?.chromeNeedsRestart && (
              <div className="cz-evolve-proxy__warn" role="status">
                <Icon name="alert" size={14} />
                <span>内置浏览器还在用旧的代理设置，重启服务与客户端后生效。</span>
              </div>
            )}
          </div>

          <div className="cz-evolve-proxy__opt">
            <span>浏览器语言</span>
            <Select
              size="sm"
              aria-label="浏览器语言"
              className="cz-evolve-proxy__lang"
              value={settings.browserLang}
              options={LANG_OPTIONS}
              disabled={busy === 'lang'}
              onValueChange={(v) => {
                const name = LANG_OPTIONS.find((o) => o.value === v)?.label ?? v;
                void save('lang', { browserLang: v }, v === 'auto' ? '浏览器语言跟随出口地区' : `浏览器语言改为 ${name}`);
              }}
            />
            <span className="cz-evolve-dim">代理开启时生效；时区始终跟随出口</span>
          </div>

          <h4 className="cz-evolve-proxy__sub">直连列表</h4>
          <div className="cz-evolve-proxy__chips">
            {entries.map((e) => entryChip(e.kind, e.value))}
            <TextField
              size="sm"
              className="cz-evolve-proxy__add"
              aria-label="添加直连条目"
              placeholder="IP、网段或域名，回车添加"
              spellCheck={false}
              value={entryDraft}
              disabled={busy === 'entry'}
              onChange={(e) => setEntryDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void addEntry(); }}
            />
          </div>
          {videoEntries.length > 0 && (
            <div className="cz-evolve-proxy__preset">
              <span className="cz-evolve-dim">预置 · 国内视频</span>
              <div className="cz-evolve-proxy__chips">
                {videoEntries.map((v) => entryChip('domain', v))}
              </div>
            </div>
          )}
          <div className="cz-evolve-net__hint">
            列表里的地址会绕过代理直连；改动后重启服务与客户端生效。另已默认直连本机、局域网（10/8、172.16/12、192.168/16）、tailnet（100.64/10、.ts.net）与 .local。域名后缀同时匹配子域。
          </div>

          <h4 className="cz-evolve-proxy__sub">委派走代理</h4>
          <div className="cz-evolve-proxy__opt">
            {DELEGATE_BACKEND_IDS.map((id) => (
              <label key={id} className="cz-evolve-proxy__backend">
                <Switch
                  size="sm"
                  aria-label={BACKEND_LABEL[id] + ' 委派走代理'}
                  checked={!directBackends.includes(id)}
                  disabled={busy === 'backend'}
                  onCheckedChange={(on) => void setBackendDirect(id, !on)}
                />
                {BACKEND_LABEL[id]}
              </label>
            ))}
          </div>
          <div className="cz-evolve-net__hint">关闭后该后端及其执行的命令直接出网，空闲进程立即重启生效。</div>

          <ProxyMonitorPanel
            onSetBackendDirect={(id) => setBackendDirect(id, true)}
            savingDirect={busy === 'backend' || busy === 'entry'}
            active={active}
            proxyOn={on}
            enabled={settings.monitor.enabled}
            onToggle={async (v) => {
              await save('monitor', { monitor: { ...settings.monitor, enabled: v } }, v ? '已开启泄露监控' : '已关闭泄露监控');
            }}
            onNotice={onNotice}
            onOptimize={onOptimize}
            direct={{ cidrs: settings.directCidrs, domains: settings.directDomains }}
            onAddDirect={addLeakDirect}
          />
        </>
      )}
    </section>
  );
}
