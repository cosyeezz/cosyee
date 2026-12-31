import { useEffect, useState, type FormEvent } from 'react';
import { topologyMemberKey, DIRECT_NAMESPACE_ID, type VmPolicyView, type EngineVmStatus, type TopologyImpact, type TopologyView } from '@cosyee/shared';
import { api, ApiError } from '../../../core/api';
import { Button, Switch, TextField } from '../../kit';
import { namespaceName, plainText, type Review } from './topology';

export function vmStateLabel(vm: EngineVmStatus) {
  switch (vm.state) {
    case 'unsupported': return '不可用';
    case 'missing': return vm.needs === 'restart' ? '需要重启电脑' : '未安装';
    case 'installing': return '安装中';
    case 'stopped': return vm.version ? '已关闭' : '安装未完成';
    case 'starting': return '启动中';
    case 'running': return '运行中';
    case 'fault': return '启动失败';
    default: return String(vm.state);
  }
}

export function vmUnavailable(vm: EngineVmStatus) {
  return vm.kind === 'none' || vm.state === 'unsupported';
}

export function vmUnavailableReason(vm: EngineVmStatus) {
  return vm.reason || '当前平台不支持 Linux 虚拟机';
}

export function formatBytes(n: number | undefined | null) {
  if (n == null || !Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n;
  let unit = 'B';
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

/** 每个节点有几个账号在用 */
export function nodeUsage(view: TopologyView) {
  const counts = new Map<string, number>();
  for (const info of view.members) {
    const id = info.namespaceId && view.namespaces.find(ns => ns.id === info.namespaceId)?.nodeId;
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

export function VmPolicyForm({ service = api }: { service?: Pick<typeof api, 'vmPolicy' | 'saveVmPolicy'> }) {
  const [policy, setPolicy] = useState<VmPolicyView>();
  const [minutes, setMinutes] = useState('');
  const [resident, setResident] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  function accept(data: VmPolicyView) {
    if (!Number.isInteger(data.activeUses) || !Number.isInteger(data.idleMinutes) || typeof data.resident !== 'boolean') {
      throw new Error('虚拟机策略数据无效');
    }
    setPolicy(data);
    setMinutes(String(data.idleMinutes));
    setResident(data.resident);
  }
  useEffect(() => {
    const controller = new AbortController();
    service.vmPolicy(controller.signal).then(data => {
      if (!controller.signal.aborted) accept(data);
    }).catch(e => {
      if (controller.signal.aborted) return;
      const reason = e instanceof ApiError ? e.data.error : undefined;
      setError(typeof reason === 'string' ? reason : '无法读取虚拟机策略');
    });
    return () => controller.abort();
  }, [attempt, service]);
  if (!policy) return <div className="setting">{error ? <>
    <span role="alert">{error}</span>
    <Button size="sm" onClick={() => { setError(''); setAttempt(n => n + 1); }}>重试读取</Button>
  </> : '正在读取虚拟机策略…'}</div>;
  const idleMinutes = Number(minutes);
  const invalid = !Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 1440;
  const disabled = busy || invalid || (idleMinutes === policy.idleMinutes && resident === policy.resident);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled) return;
    setBusy(true);
    setError('');
    try {
      accept(await service.saveVmPolicy({ idleMinutes, resident }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试');
    } finally { setBusy(false); }
  };
  return <form onSubmit={save}>
    <label className="setting"><span>空闲关闭（分钟）</span>
      <TextField type="number" required min={1} max={1440} invalid={invalid} disabled={busy} value={minutes} onChange={e => setMinutes(e.target.value)} />
    </label>
    <label className="setting"><span>后台常驻</span>
      <Switch checked={resident} disabled={busy} onCheckedChange={setResident} />
    </label>
    <div className="setting"><Button size="sm" type="submit" disabled={disabled}>保存</Button></div>
    {(invalid || error) && <div className="setting" role="alert">{invalid ? '请输入 1 至 1440 的整数分钟数' : error}</div>}
  </form>;
}

function impactGroups<T>(items: T[], effect: (item: T) => 'stop' | 'reconnect') {
  const stop: T[] = [];
  const reconnect: T[] = [];
  for (const item of items) (effect(item) === 'stop' ? stop : reconnect).push(item);
  return { stop, reconnect };
}

export interface ReviewProps {
  view: TopologyView;
  review: Review;
  /** 配置页：移动写成从哪个节点换到哪个节点 */
  plain?: boolean;
  error?: string;
  flowMode: 'checking' | 'auto' | 'review' | 'replaying' | 'confirming';
  busy?: string;
  onCancel: () => void;
  onConfirm: () => void;
  onReplay: () => void;
}

export function ReviewContent({ view, review, plain, error, flowMode, busy, onCancel, onConfirm, onReplay }: ReviewProps) {
  const impact: Omit<TopologyImpact, 'token'> | undefined = review.impact;
  const blocked = impact?.blocked;
  const place = (id: string | null) => {
    if (!plain) return namespaceName(view, id);
    if (id === DIRECT_NAMESPACE_ID) return '直连';
    const nodeId = id && view.namespaces.find(ns => ns.id === id)?.nodeId;
    return id === null ? '没选网络' : view.nodes.find(n => n.id === nodeId)?.name ?? '新选的节点';
  };
  const pending = flowMode === 'replaying' || flowMode === 'confirming' || busy === 'preview' || busy === 'apply';
  const showReplay = !blocked && !review.invalid && (!!review.conflict || !impact || !!error);
  const showConfirm = !!impact && !blocked && !review.invalid;
  const moveList = impact?.moves ?? [];
  const sessions = impact?.sessions ?? [];
  const browsers = impact?.browsers ?? [];
  const sGroups = impactGroups(sessions, item => item.effect);
  const bGroups = impactGroups(browsers, item => item.effect);
  return (
    <>
      <div className="settings">
        {review.conflict ? (
          <div className="setting" role="alert">
            <span>
              <b>配置已更新</b>
              <span className="details">预览期间配置发生了变化，请重新预览后再确认。</span>
            </span>
          </div>
        ) : null}
        {pending ? (
          <p className="review-note" role="status">
            {flowMode === 'confirming' || busy === 'apply'
              ? '正在应用修改…'
              : flowMode === 'replaying' ? '正在重新检查受影响的会话和浏览器…' : '正在检查受影响的会话和浏览器…'}
          </p>
        ) : null}
        {review.invalid ? <div role="alert" id="err">{plainText(review.invalid)}</div> : null}
        {error ? <div role="alert" id="err">{error}</div> : null}
        {impact?.blocked ? (
          <div className="setting" role="alert">
            <span>
              <b>无法应用</b>
              <span className="details">{plainText(impact.blocked)}</span>
            </span>
          </div>
        ) : null}
        {impact?.warnings.map((warning, index) => (
          <div className="setting" role="alert" key={`warning-${index}`}>
            <span>
              <b>注意</b>
              <span className="details">{plainText(warning)}</span>
            </span>
          </div>
        ))}
        {moveList.length > 0 ? (
          <>
            <h3>{plain ? '会更换网络的账号' : '会移动的账号'}</h3>
            {moveList.map(move => (
              <div className="setting" key={topologyMemberKey(move.member)}>
                <span>
                  <b>{move.label}{move.linked ? '（共用登录，一起更换）' : ''}</b>
                  <span className="details">
                    {place(move.from)} → {place(move.to)}
                  </span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {sGroups.stop.length > 0 ? (
          <>
            <h3>将停止的会话</h3>
            {sGroups.stop.map(session => (
              <div className="setting" key={session.sessionId}>
                <span>
                  <b>{session.title || session.kind}</b>
                  <span className="details">
                    停止 · {session.type} · {session.running ? '运行中' : '未运行'}
                  </span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {sGroups.reconnect.length > 0 ? (
          <>
            <h3>将重连的会话</h3>
            {sGroups.reconnect.map(session => (
              <div className="setting" key={session.sessionId}>
                <span>
                  <b>{session.title || session.kind}</b>
                  <span className="details">
                    重连 · {session.type} · {session.running ? '运行中' : '未运行'}
                  </span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {bGroups.stop.length > 0 ? (
          <>
            <h3>将停止的浏览器</h3>
            {bGroups.stop.map(browser => (
              <div className="setting" key={browser.profileId}>
                <span>
                  <b>{browser.label}</b>
                  <span className="details">停止 · {browser.tabs} 个页签</span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {bGroups.reconnect.length > 0 ? (
          <>
            <h3>将重连的浏览器</h3>
            {bGroups.reconnect.map(browser => (
              <div className="setting" key={browser.profileId}>
                <span>
                  <b>{browser.label}</b>
                  <span className="details">重连 · {browser.tabs} 个页签</span>
                </span>
              </div>
            ))}
          </>
        ) : null}
        {impact && !impact.sessions.length && !impact.browsers.length ? (
          <p className="review-note">没有运行中的会话或浏览器需要中断。</p>
        ) : null}
      </div>
      <div className="settings-foot">
        <span>{review.destructive ? '此操作不可撤销' : ''}</span>
        <div className="row">
          <Button onClick={onCancel}>取消</Button>
          {showReplay ? (
            <Button disabled={pending} onClick={onReplay}>重新预览</Button>
          ) : null}
          {showConfirm ? (
            <Button variant={review.destructive ? 'danger' : 'primary'} disabled={pending} onClick={onConfirm}>确认应用</Button>
          ) : null}
        </div>
      </div>
    </>
  );
}
