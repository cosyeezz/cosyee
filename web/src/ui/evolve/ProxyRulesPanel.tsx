// 「网络 → 代理」页的分流规则：推荐规则集（Loyalsoldier：国内域名 / 国内 IP 直连、广告拦截）+ 自定义直连 / 代理 / 拦截。
// 判定在本机网关：默认直连（本机、局域网、tailnet）> 自定义代理 > 自定义拦截 > 自定义直连 > 规则集 > 其余走代理。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProxyRulesView, ProxySettings } from '@cosyee/shared';
import { api } from '../../core/api';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { Button, Chip, StatusDot, Switch, TextField, type StatusDotTone } from '../kit';
import { classifyDirectEntry } from './ProxySection';

type SetId = ProxyRulesView['sets'][number]['id'];
type ListKind = 'direct' | 'proxy' | 'block';

const SET_META: Record<SetId, { name: string; action: string; tone: StatusDotTone; desc: string }> = {
  cnDomains: { name: '国内域名', action: '直连', tone: 'ok', desc: '常见国内网站与 CDN' },
  cnIp: { name: '国内 IP', action: '直连', tone: 'ok', desc: '仅直接用 IP 访问时生效' },
  ads: { name: '广告与跟踪', action: '拦截', tone: 'danger', desc: '广告、统计与跟踪域名' },
};
const SET_ORDER: readonly SetId[] = ['cnDomains', 'cnIp', 'ads'];

const LISTS: readonly { kind: ListKind; label: string; tone: StatusDotTone; placeholder: string }[] = [
  { kind: 'direct', label: '直连', tone: 'ok', placeholder: 'IP、网段或域名，回车添加' },
  { kind: 'proxy', label: '代理', tone: 'accent', placeholder: '域名，回车添加' },
  { kind: 'block', label: '拦截', tone: 'danger', placeholder: '域名，回车添加' },
];

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 条数：一万以上写「x.x 万」 */
export function formatRuleCount(n: number): string {
  if (n >= 10_000) return `${(n / 10_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')} 万`;
  return n.toLocaleString('zh-CN');
}

export function isProxyRulesView(v: unknown): v is ProxyRulesView {
  const o = v as ProxyRulesView | null;
  return !!o && typeof o === 'object' && Array.isArray(o.sets);
}

export interface ProxyRulesPanelProps {
  active: boolean;
  settings: ProxySettings;
  busy: string | null;
  save: (key: string, patch: Partial<ProxySettings>, ok?: string, quiet?: boolean) => Promise<boolean>;
  onNotice: (msg: string) => void;
}

export function ProxyRulesPanel({ active, settings, busy, save, onNotice }: ProxyRulesPanelProps) {
  const [view, setView] = useState<ProxyRulesView | null>(null);
  const [updating, setUpdating] = useState(false);
  const [drafts, setDrafts] = useState<Record<ListKind, string>>({ direct: '', proxy: '', block: '' });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(() => {
    api.proxyRules().then(
      (v) => { if (alive.current && isProxyRulesView(v)) setView(v); },
      () => {},
    );
  }, []);
  useEffect(() => { if (active) load(); }, [active, load]);
  // 后台在下载（开关刚打开或自动更新）时轮询到结束
  useEffect(() => {
    if (!active || !view?.updating) return;
    const t = window.setInterval(load, 2000);
    return () => window.clearInterval(t);
  }, [active, view?.updating, load]);

  const rules = settings.rules;
  const toggleSet = async (id: SetId, on: boolean) => {
    const m = SET_META[id];
    await save('rules', { rules: { ...rules, [id]: on } }, `已${on ? '开启' : '关闭'}「${m.name}${m.action}」`);
    load();
  };
  const toggleAuto = async (on: boolean) => {
    await save('rules', { rules: { ...rules, autoUpdate: on } }, on ? '规则集每 24 小时自动更新' : '已关闭规则集自动更新');
    load();
  };
  const updateNow = async () => {
    setUpdating(true);
    try {
      const v = await api.proxyRulesUpdate();
      if (alive.current && isProxyRulesView(v)) setView(v);
      onNotice(v.lastError ? `规则集更新失败：${v.lastError}` : '规则集已更新');
    } catch (e) {
      onNotice(`规则集更新失败：${errText(e)}`);
      load();
    } finally {
      if (alive.current) setUpdating(false);
    }
  };

  const listOf = (kind: ListKind): { kind: 'cidr' | 'domain'; value: string }[] =>
    kind === 'direct'
      ? [...settings.directCidrs.map((v) => ({ kind: 'cidr' as const, value: v })), ...settings.directDomains.map((v) => ({ kind: 'domain' as const, value: v }))]
      : (kind === 'proxy' ? settings.proxyDomains : settings.blockDomains).map((v) => ({ kind: 'domain' as const, value: v }));

  const addEntry = async (kind: ListKind) => {
    const e = classifyDirectEntry(drafts[kind]);
    if (!e) return;
    let patch: Partial<ProxySettings>;
    if (kind === 'direct') {
      patch = e.kind === 'cidr'
        ? { directCidrs: [...settings.directCidrs, e.value] }
        : { directDomains: [...settings.directDomains, e.value] };
    } else {
      if (e.kind === 'cidr') { onNotice('代理、拦截只支持域名'); return; }
      patch = kind === 'proxy'
        ? { proxyDomains: [...settings.proxyDomains, e.value] }
        : { blockDomains: [...settings.blockDomains, e.value] };
    }
    if (await save(`list-${kind}`, patch) && alive.current) setDrafts((d) => ({ ...d, [kind]: '' }));
  };

  const removeEntry = (kind: ListKind, e: { kind: 'cidr' | 'domain'; value: string }) => {
    const drop = (xs: string[]) => xs.filter((x) => x !== e.value);
    void save(`list-${kind}`, kind === 'direct'
      ? (e.kind === 'cidr' ? { directCidrs: drop(settings.directCidrs) } : { directDomains: drop(settings.directDomains) })
      : kind === 'proxy' ? { proxyDomains: drop(settings.proxyDomains) } : { blockDomains: drop(settings.blockDomains) });
  };

  const busyUpdate = updating || !!view?.updating;
  const setView_ = (id: SetId) => view?.sets.find((s) => s.id === id);
  const metaLine = view
    ? [
        view.lastCheckAt ? `上次检查 ${formatAbsoluteTime(view.lastCheckAt)}` : '还没有下载过',
        view.via ? `经${view.via}` : null,
      ].filter(Boolean).join(' · ')
    : '读取中…';

  return (
    <div className="cz-proxy-rules">
      <h4 className="cz-evolve-proxy__sub">分流规则</h4>
      <div className="cz-proxy-rules__sets">
        {SET_ORDER.map((id) => {
          const m = SET_META[id];
          const s = setView_(id);
          const on = rules[id];
          const loaded = !!s && s.count > 0;
          return (
            <div key={id} className={`cz-proxy-rules__set${on ? '' : ' is-off'}`}>
              <div className="cz-proxy-rules__set-head">
                <span className="cz-proxy-rules__set-name">
                  <StatusDot tone={on ? m.tone : 'muted'} />
                  {m.name}
                  <span className="cz-proxy-rules__set-action">{m.action}</span>
                </span>
                <Switch
                  size="sm"
                  aria-label={`${m.name}${m.action}`}
                  checked={on}
                  disabled={busy === 'rules'}
                  onCheckedChange={(v) => void toggleSet(id, v)}
                />
              </div>
              <div className="cz-proxy-rules__count">
                {loaded ? formatRuleCount(s.count) : '—'}
                <span className="cz-proxy-rules__unit">{loaded ? '条' : on ? (busyUpdate ? '下载中' : '未下载') : ''}</span>
              </div>
              <div className="cz-proxy-rules__set-desc" title={s?.version ? `版本 ${s.version}` : undefined}>
                {m.desc}
                {s?.updatedAt ? ` · ${formatAbsoluteTime(s.updatedAt)}` : ''}
              </div>
            </div>
          );
        })}
      </div>
      <div className="cz-proxy-rules__update">
        <label className="cz-proxy-rules__auto">
          <Switch
            size="sm"
            aria-label="规则集自动更新"
            checked={rules.autoUpdate}
            disabled={busy === 'rules'}
            onCheckedChange={(v) => void toggleAuto(v)}
          />
          每 24 小时自动更新
        </label>
        <span className="cz-proxy-rules__meta">{metaLine}</span>
        <Button size="sm" variant="ghost" loading={busyUpdate} onClick={() => void updateNow()}>
          {busyUpdate ? '更新中' : '立即更新'}
        </Button>
      </div>
      {view?.lastError && (
        <div className="cz-proxy-rules__err" role="alert">更新失败：{view.lastError}</div>
      )}

      <h4 className="cz-evolve-proxy__sub">自定义规则</h4>
      <div className="cz-proxy-rules__lists">
        {LISTS.map((l) => (
          <div key={l.kind} className="cz-proxy-rules__list">
            <span className="cz-proxy-rules__list-label">
              <StatusDot tone={l.tone} />
              {l.label}
            </span>
            <div className="cz-evolve-proxy__chips">
              {listOf(l.kind).map((e) => (
                <Chip
                  key={`${e.kind}:${e.value}`}
                  size="sm"
                  className="cz-evolve-proxy__chip"
                  disabled={busy === `list-${l.kind}`}
                  onRemove={() => removeEntry(l.kind, e)}
                  removeLabel={`删除 ${e.value}`}
                >
                  {e.value}
                </Chip>
              ))}
              <TextField
                size="sm"
                className="cz-evolve-proxy__add"
                aria-label={`添加${l.label}条目`}
                placeholder={l.placeholder}
                spellCheck={false}
                value={drafts[l.kind]}
                disabled={busy === `list-${l.kind}`}
                onChange={(e) => { const v = e.target.value; setDrafts((d) => ({ ...d, [l.kind]: v })); }}
                onKeyDown={(e) => { if (e.key === 'Enter') void addEntry(l.kind); }}
              />
            </div>
          </div>
        ))}
      </div>
      <div className="cz-evolve-net__hint">
        优先级：自定义代理 &gt; 自定义拦截 &gt; 自定义直连 &gt; 规则集，其余走代理。域名后缀同时匹配子域；本机、局域网、tailnet 与 .local 始终直连。直连列表改动后需重启服务与客户端，其余即时生效。
      </div>
    </div>
  );
}
