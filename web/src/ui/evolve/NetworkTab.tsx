// 网络页：本机 tailscaled 到每个节点走的路径（直连 / 对端中继 / DERP）、诊断结论与处置建议。
// 「优化」= 对节点做一轮 disco ping 触发打洞；问题在本机时可以「交给模型修复」（新会话，按工具包 tailnet 子技能改本机代理配置）。
// 「直连保活」开关：后台每 25 秒 ping 一次，让打通的直连不因闲置掉回中继，并统计近 1 小时的路径切换。
// 「绕开代理 TUN」开关（仅 Windows）：Tailscale 的 UDP 与访问路由器的请求走物理网卡；开着打不通时服务端会自动关掉并在这里提示。
// DERP 节点展开后列出可当对端中继的公网节点：装了 Cosyee 的一键开启，其余给命令和 ACL grant。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { NetDiagnosis, NetPathKind, NetPeerPath, NetRelayCandidate, NetworkStatus, TailnetOpResult } from '@cosyee/shared';
import { api } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { Icon } from '../icons/Icon';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { Switch } from '../kit';
import { CopyButton } from '../files/PathActions';
import { ProxySection } from './ProxySection';

const POLL_MS = 15_000;

type Peer = NetPeerPath & { diagnosis: NetDiagnosis };

export const PATH_LABEL: Record<NetPathKind, string> = {
  direct: '直连',
  'peer-relay': '对端中继',
  derp: 'DERP 中继',
  idle: '闲置',
  offline: '离线',
};

export interface NetworkTabProps {
  active: boolean;
  /** 头部刷新按钮的计数：变化时重新拉取 */
  kick: number;
  onNotice: (msg: string) => void;
  /** 新会话直接发送这段提示 */
  onFix: (text: string) => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function isNetworkStatus(v: unknown): v is NetworkStatus {
  return !!v && typeof v === 'object' && Array.isArray((v as NetworkStatus).peers) && typeof (v as NetworkStatus).available === 'boolean';
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** 当前路径保持了多久 */
export function fmtSince(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} 小时 ${m % 60} 分钟` : `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}

/** 行内显示的路径细节：直连地址 / 中继区域 / 闲置上次端点 / 最近一次 ping */
/** 一段可复制的命令 / 规则文本 */
function CopyLine({ text, label }: { text: string; label: string }) {
  return (
    <div className="cz-evolve-relay__copyline">
      <code>{text}</code>
      <CopyButton text={text} label={label} className="cz-pathact cz-evolve-relay__copy" />
    </div>
  );
}

function grantNotice(name: string, r: TailnetOpResult): string {
  if (r.grant === 'added' || r.grant === 'exists') return `${name} 已开启中继，访问策略已授权。稍后对该节点点「优化」`;
  if (r.grant === 'no_permission') return `${name} 已开启中继；OAuth 凭据没有 policy_file 权限，请手动添加下方授权规则`;
  if (r.grant === 'no_credential') return `${name} 已开启中继；未配置 OAuth 凭据，请手动添加下方授权规则`;
  return `${name} 已开启中继`;
}

function pathDetail(p: Peer): string {
  const lat = p.probe?.latencyMs != null ? ` · ${Math.round(p.probe.latencyMs)} ms` : '';
  if (p.path === 'direct') return `${p.curAddr}${lat}`;
  if (p.path === 'peer-relay') return `${p.peerRelay.split(':').slice(0, 2).join(':')}${lat}`;
  if (p.path === 'derp') return `${p.probe?.kind === 'derp' ? p.probe.via : p.relay}${lat}`;
  if (p.path === 'idle' && p.lastProbe?.endpoint) {
    const ep = p.lastProbe.path === 'peer-relay'
      ? p.lastProbe.endpoint.split(':').slice(0, 2).join(':')
      : p.lastProbe.endpoint;
    return `上次 ${ep}`;
  }
  if (p.path === 'offline') return p.lastSeen ? `最后在线 ${formatAbsoluteTime(Date.parse(p.lastSeen))}` : '';
  return '';
}

export function NetworkTab({ active, kick, onNotice, onFix }: NetworkTabProps) {
  const [st, setSt] = useState<NetworkStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [fixing, setFixing] = useState(false);
  const [exitsDraft, setExitsDraft] = useState<string | null>(null);
  const [savingKeep, setSavingKeep] = useState(false);
  const [savingBypass, setSavingBypass] = useState(false);
  /** 中继开启结果，按候选节点 IP 记 */
  const [relayDone, setRelayDone] = useState<Record<string, TailnetOpResult>>({});
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const apply = useCallback((r: unknown) => {
    if (!alive.current) return;
    if (isNetworkStatus(r)) { setSt(r); setError(null); } else setError('网络数据格式不对');
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    api.evolveNetwork().then(
      (r) => { if (alive.current) setLoading(false); apply(r); },
      (e) => {
        if (!alive.current) return;
        setLoading(false);
        setError(errText(e));
      },
    );
  }, [apply]);

  useEffect(() => {
    if (!active) return;
    return startVisibleInterval(load, POLL_MS, { immediate: true });
  }, [active, load, kick]);

  const optimize = async (peer?: Peer) => {
    const key = peer?.id ?? '*';
    setPending((s) => new Set(s).add(key));
    try {
      const r = await api.evolveNetworkOptimize(peer?.id);
      apply(r);
      if (peer && isNetworkStatus(r)) {
        const now = r.peers.find((q) => q.id === peer.id);
        onNotice(now?.path === 'direct' ? `${peer.name} 已直连` : `${peer.name} 仍未直连：${now?.diagnosis.title ?? '未知'}`);
      } else if (isNetworkStatus(r)) {
        const n = r.peers.filter((q) => q.online && q.path === 'direct').length;
        onNotice(`探测完成，${n} 个在线节点已直连`);
      }
    } catch (e) {
      onNotice(`优化失败：${errText(e)}`);
    } finally {
      if (alive.current) setPending((s) => { const n = new Set(s); n.delete(key); return n; });
    }
  };

  const fix = async () => {
    setFixing(true);
    try {
      const r = await api.evolveNetworkFix();
      if (r && typeof r.text === 'string') onFix(r.text);
    } catch (e) {
      onNotice(`生成修复任务失败：${errText(e)}`);
    } finally {
      if (alive.current) setFixing(false);
    }
  };

  const saveExits = async () => {
    if (exitsDraft === null) return;
    const list = exitsDraft.split(/[\s,，、]+/).map((x) => x.trim()).filter(Boolean);
    try {
      await api.evolveNetworkSettings(list);
      setExitsDraft(null);
      onNotice('已保存代理出口');
      load();
    } catch (e) {
      onNotice(`保存失败：${errText(e)}`);
    }
  };

  const toggleKeepAlive = async (on: boolean) => {
    setSavingKeep(true);
    try {
      await api.evolveNetworkKeepAlive(on);
      onNotice(on ? '已开启直连保活' : '已关闭直连保活');
      load();
    } catch (e) {
      onNotice(`保存失败：${errText(e)}`);
    } finally {
      if (alive.current) setSavingKeep(false);
    }
  };

  const toggleBypass = async (on: boolean) => {
    setSavingBypass(true);
    try {
      await api.tailnetBypassTun('self', on);
      onNotice(on ? '已开启绕开代理 TUN，正在重新打洞' : '已关闭绕开代理 TUN');
      load();
    } catch (e) {
      onNotice(`切换失败：${errText(e)}`);
    } finally {
      if (alive.current) setSavingBypass(false);
    }
  };

  const enableRelay = async (c: NetRelayCandidate) => {
    const key = `relay:${c.ip}`;
    setPending((s) => new Set(s).add(key));
    try {
      const r = await api.tailnetRelay(c.ip, true);
      if (alive.current) setRelayDone((m) => ({ ...m, [c.ip]: r }));
      onNotice(grantNotice(c.name, r));
    } catch (e) {
      onNotice(`开启中继失败：${errText(e)}`);
    } finally {
      if (alive.current) setPending((s) => { const n = new Set(s); n.delete(key); return n; });
    }
  };

  if (!st) {
    return (
      <div className="cz-evolve-net">
        {error ? (
          <div className="cz-evolve-state is-error" role="alert">
            <Icon name="alert" size={18} />
            <div className="cz-evolve-state__title">暂时读不到网络状态</div>
            <div className="cz-evolve-state__desc">{error}</div>
            <button type="button" className="cz-evolve-btn is-primary" onClick={load}>重试</button>
          </div>
        ) : (
          loading && <div className="cz-evolve-state" aria-busy="true"><div className="cz-evolve-state__desc">读取中…</div></div>
        )}
      </div>
    );
  }

  if (!st.available || !st.self) {
    return (
      <div className="cz-evolve-net">
        <div className="cz-evolve-state">
          <Icon name="alert" size={18} />
          <div className="cz-evolve-state__title">本机没有可用的系统级 Tailscale</div>
          <div className="cz-evolve-state__desc">{st.reason || '没有找到 tailscale 命令行'}</div>
          <button type="button" className="cz-evolve-btn" onClick={load}>重新检测</button>
        </div>
        <ProxySection active={active} kick={kick} onNotice={onNotice} />
      </div>
    );
  }

  const self = st.self;
  const local = st.peers.filter((p) => p.diagnosis.scope === 'local');
  const optimizable = st.peers.filter((p) => p.online && p.path !== 'direct' && p.diagnosis.verdict !== 'key_expired');
  const direct = st.peers.filter((p) => p.online && p.path === 'direct').length;
  const online = st.peers.filter((p) => p.online).length;
  const busyAll = pending.has('*');

  return (
    <div className="cz-evolve-net">
      <section className="cz-evolve-net__self">
        <div className="cz-evolve-net__self-row">
          <span className="cz-evolve-net__name">{self.name}</span>
          <span className="cz-evolve-net__mono">{self.ip}</span>
          {self.derp && <span className="cz-evolve-tag" title="首选 DERP 中继区域">DERP {self.derp}</span>}
          {self.version && <span className="cz-evolve-dim">v{self.version.split('-')[0]}</span>}
          <span className="cz-evolve-net__acts">
            <button
              type="button"
              className="cz-evolve-btn is-small"
              disabled={busyAll || optimizable.length === 0}
              title={optimizable.length ? `对 ${optimizable.length} 个未直连的在线节点各做一轮打洞` : '在线节点都已直连'}
              onClick={() => void optimize()}
            >
              {busyAll ? '探测中…' : '全部优化'}
            </button>
          </span>
        </div>
        <div className="cz-evolve-net__cands" title="本机候选端点">
          {self.addrs.length ? self.addrs.map((a) => <code key={a}>{a}</code>) : <span className="cz-evolve-dim">没有候选端点</span>}
        </div>
        <div className="cz-evolve-net__hint">
          {online} 个节点在线，{direct} 个已直连
          {st.proxyProcs.length > 0 && <> · 本机代理软件：{st.proxyProcs.join('、')}</>}
          {st.netcheck && (
            <span title="路由器为本机 Tailscale 打开的端口（UPnP / NAT-PMP / PCP）。对端在对称 NAT（如手机流量）后面时，需要它才能直连">
              {' · '}路由器端口映射：{st.netcheck.portMapping.length ? st.netcheck.portMapping.join(' / ') : '无'}
            </span>
          )}
          {st.watchedAt ? <> · 上次巡检 {formatAbsoluteTime(st.watchedAt)}</> : st.watching ? <> · 后台巡检即将开始首轮</> : <> · 后台巡检未开启</>}
        </div>
      </section>

      {local.length > 0 && (
        <div className="cz-evolve-net__fix" role="status">
          <Icon name="alert" size={14} />
          <span>
            {local.map((p) => p.name).join('、')} 没打通，问题在本机配置。
          </span>
          <button type="button" className="cz-evolve-btn is-small is-primary" disabled={fixing} onClick={() => void fix()}>
            交给模型修复
          </button>
        </div>
      )}

      <ProxySection active={active} kick={kick} onNotice={onNotice} />

      <section className="cz-evolve-sec">
        <h3 className="cz-evolve-sec__title">节点<em>{st.peers.length}</em></h3>
        {st.peers.length === 0 ? (
          <div className="cz-evolve-sec__empty">tailnet 里没有其他节点</div>
        ) : (
          <div className="cz-evolve-net__list">
            {st.peers.map((p) => {
              const isOpen = open === p.id;
              const busy = pending.has(p.id) || st.optimizing.includes(p.id);
              const canOpt = p.online && p.path !== 'direct' && p.diagnosis.verdict !== 'key_expired';
              const verdictTitle = p.path === 'idle' && !p.lastProbe && busy ? '闲置 · 探测中…' : p.diagnosis.title;
              const lp = p.lastProbe ?? (p.probe ? { path: p.probe.kind, endpoint: p.probe.via, at: p.probe.at } : undefined);
              return (
                <div className={`cz-evolve-peer is-${p.path}${isOpen ? ' is-open' : ''}`} key={p.id}>
                  <div className="cz-evolve-peer__row">
                    <button type="button" className="cz-evolve-peer__main" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : p.id)}>
                      <span className={`cz-evolve-peer__dot is-${p.path}`} />
                      <span className="cz-evolve-peer__name" title={p.dns}>{p.name}</span>
                      <span className={`cz-evolve-peer__path is-${p.path}`}>{PATH_LABEL[p.path]}</span>
                      <span className="cz-evolve-peer__via">{pathDetail(p)}</span>
                      <span className={`cz-evolve-peer__verdict is-${p.diagnosis.scope}`}>
                        {verdictTitle}
                        {p.diagnosis.persistent && <span className="cz-evolve-tag is-warn">持续中继</span>}
                        {(p.flips ?? 0) > 0 && (
                          <span className={`cz-evolve-tag${p.diagnosis.verdict === 'unstable' ? ' is-warn' : ''}`} title="保活观察到的近 1 小时路径切换">
                            切换 {p.flips} 次
                          </span>
                        )}
                      </span>
                    </button>
                    {canOpt && (
                      <button type="button" className="cz-evolve-btn is-small" disabled={busy || busyAll} onClick={() => void optimize(p)}>
                        {busy ? '探测中…' : '优化'}
                      </button>
                    )}
                  </div>
                  {isOpen && (
                    <div className="cz-evolve-peer__more">
                      <div className="cz-evolve-peer__detail">{p.diagnosis.detail}</div>
                      {p.diagnosis.advice.length > 0 && (
                        <ol className="cz-evolve-peer__advice">
                          {p.diagnosis.advice.map((a) => <li key={a}>{a}</li>)}
                        </ol>
                      )}
                      {(p.diagnosis.relayCandidates?.length ?? 0) > 0 && (
                        <div className="cz-evolve-relay">
                          <div className="cz-evolve-relay__title">对端中继 · 可选（需要有公网节点）</div>
                          <div className="cz-evolve-relay__desc">两端打不通时，由一台公网直连的节点转发，通常比 DERP 快。开启后还要在 Tailscale 访问策略的 grants 里授权：OAuth 凭据有 policy_file 权限时自动写入，否则复制下面的授权规则手动添加。</div>
                          {p.diagnosis.relayCandidates!.map((c) => {
                            const done = relayDone[c.ip];
                            const busyRelay = pending.has(`relay:${c.ip}`);
                            const needGrant = c.mode === 'manual' || (done && done.grant !== 'added' && done.grant !== 'exists');
                            return (
                              <div className="cz-evolve-relay__item" key={c.id}>
                                <div className="cz-evolve-relay__head">
                                  <span className="cz-evolve-relay__name">{c.name}</span>
                                  <span className="cz-evolve-net__mono">{c.ip}</span>
                                  <span className="cz-evolve-dim">{c.os} · 直连 {c.curAddr}</span>
                                  {c.mode === 'managed' && (
                                    <button
                                      type="button"
                                      className="cz-evolve-btn is-small"
                                      disabled={busyRelay || !!done}
                                      onClick={() => void enableRelay(c)}
                                    >
                                      {busyRelay ? '开启中…' : done ? '已开启' : '开启中继'}
                                    </button>
                                  )}
                                </div>
                                {c.mode === 'manual' && c.command && (
                                  <>
                                    <div className="cz-evolve-relay__step">这台没装 Cosyee 客户端，在它上面运行：</div>
                                    <CopyLine text={c.command} label="复制命令" />
                                    {c.hint && <div className="cz-evolve-relay__step is-dim">{c.hint}</div>}
                                  </>
                                )}
                                {needGrant && (
                                  <>
                                    <div className="cz-evolve-relay__step">授权规则：</div>
                                    <CopyLine text={done?.grantText ?? c.grantText} label="复制授权规则" />
                                  </>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <dl className="cz-evolve-peer__kv">
                        <dt>地址</dt><dd className="cz-evolve-net__mono">{p.ip}{p.os ? ` · ${p.os}` : ''}</dd>
                        <dt>候选</dt>
                        <dd className="cz-evolve-net__cands">
                          {p.endpoints.length ? p.endpoints.map((a) => <code key={a}>{a}</code>) : <span className="cz-evolve-dim">无</span>}
                        </dd>
                        {(p.rxBytes > 0 || p.txBytes > 0) && (<><dt>流量</dt><dd>收 {fmtBytes(p.rxBytes)} · 发 {fmtBytes(p.txBytes)}</dd></>)}
                        {lp && (
                          <>
                            <dt>最近探测</dt>
                            <dd>
                              {formatAbsoluteTime(lp.at)} · {lp.path === 'timeout' ? '超时' : PATH_LABEL[lp.path]}
                              {lp.endpoint ? ` ${lp.endpoint}` : ''}
                            </dd>
                          </>
                        )}
                        {p.pathSince != null && (
                          <><dt>当前路径</dt><dd>已保持 {fmtSince(st.at - p.pathSince)}，近 1 小时切换 {p.flips ?? 0} 次</dd></>
                        )}
                        {p.keyExpiry && (<><dt>key 到期</dt><dd>{formatAbsoluteTime(Date.parse(p.keyExpiry))}</dd></>)}
                        {p.diagnosis.sameMachine && (<><dt>同一台机器</dt><dd>{p.diagnosis.sameMachine}</dd></>)}
                      </dl>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {self.bypassTun === null && self.os.toLowerCase() === 'windows' && (
        <div>绕开代理 TUN · 组件待升级</div>
      )}
      {typeof self.bypassTun === 'boolean' && (
        <section className="cz-evolve-sec">
          <h3 className="cz-evolve-sec__title">绕开代理 TUN</h3>
          <div className="cz-evolve-net__exits">
            <Switch
              size="sm"
              aria-label="绕开代理 TUN"
              checked={self.bypassTun}
              disabled={savingBypass}
              onCheckedChange={(v) => void toggleBypass(v)}
            />
            <span>{self.bypassTun ? '已开启' : st.bypassAutoOff ? '已自动关闭' : '已关闭'}</span>
          </div>
          {!self.bypassTun && st.bypassAutoOff && (
            <div className="cz-evolve-net__hint is-warn" role="status">
              {formatAbsoluteTime(st.bypassAutoOff.at)} {st.bypassAutoOff.reason}，已改回经代理发送。换网络后会按直连记忆调整。
            </div>
          )}
          <div className="cz-evolve-net__hint">
            开着时，Tailscale 打洞用的 UDP 和访问路由器的请求直接走物理网卡，不经过代理软件的 TUN 网卡：端口不被改写，路由器端口映射也能用上。登录和 DERP 中继仍走代理；只影响 Tailscale 自己的流量，内容端到端加密。
          </div>
        </section>
      )}

      <section className="cz-evolve-sec">
        <h3 className="cz-evolve-sec__title">直连保活</h3>
        <div className="cz-evolve-net__exits">
          <Switch
            size="sm"
            aria-label="直连保活"
            checked={st.keepAliveSetting}
            disabled={savingKeep}
            onCheckedChange={(v) => void toggleKeepAlive(v)}
          />
          <span>{st.keepAlive ? '保活中' : st.keepAliveSetting ? '随后台巡检开启' : '已关闭'}</span>
        </div>
        <div className="cz-evolve-net__hint">
          每 25 秒对在线的电脑和服务器节点 ping 一次（手机仅在直连时保活）。Tailscale 闲置 45 秒就停止心跳，NAT 映射随后过期，下次用时会先走中继；保活让打通的直连一直保持，并统计近 1 小时的路径切换。
        </div>
      </section>

      <section className="cz-evolve-sec">
        <h3 className="cz-evolve-sec__title">代理出口</h3>
        <div className="cz-evolve-net__exits">
          <input
            className="cz-evolve-net__input"
            placeholder="代理节点的出口 IP，多个用空格或逗号分隔"
            aria-label="代理出口 IP"
            value={exitsDraft ?? st.proxyExits.join(', ')}
            onChange={(e) => setExitsDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void saveExits(); }}
          />
          <button type="button" className="cz-evolve-btn is-small" disabled={exitsDraft === null} onClick={() => void saveExits()}>保存</button>
        </div>
        <div className="cz-evolve-net__hint">节点候选里出现这些 IP，说明那台机器的 Tailscale UDP 被代理接走了。只存本机，不查询 IP 归属。</div>
      </section>
    </div>
  );
}
