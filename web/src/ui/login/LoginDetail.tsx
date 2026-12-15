import { useLayoutEffect, useRef, useState } from 'react';
import type { KeepLoginGroup, KeepLoginItem } from '@cosyee/shared';
import { Button, Select, StatusDot } from '../kit';
import { BrowserProfilePicker } from '../browser/useBrowserProfiles';
import { errText } from './loginClient';
import { GroupNameField, groupNameError, newGroupId } from './LoginList';
import { loginStatus, moveSite, OTHER_GROUP, siteKey } from './loginFormat';
import type { useLoginData } from './useLoginData';
import { RuleButton, sourceLabel } from './RuleButton';

const NEW_GROUP = '__new__';
function GroupSelect({ item, groups, saveGroups }: {
  item: KeepLoginItem;
  groups: readonly KeepLoginGroup[];
  saveGroups: (next: KeepLoginGroup[]) => Promise<void>;
}) {
  const key = siteKey(item);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const cur = groups.find(g => g.sites.includes(key))?.id ?? OTHER_GROUP;
  if (creating) {
    return (
      <GroupNameField label="新分组名称" onCancel={() => setCreating(false)}
        onSubmit={async name => {
          const bad = groupNameError(groups, name);
          if (bad) throw new Error(bad);
          const id = newGroupId();
          await saveGroups(moveSite([...groups, { id, name, sites: [] }], key, id));
        }} />
    );
  }
  return (
    <span className="cz-login-detail__group">
      <Select size="sm" aria-label="分组" value={cur}
        options={[
          ...groups.map(g => ({ value: g.id, label: g.name })),
          { value: OTHER_GROUP, label: '其他' },
          ...(groups.length < 30 ? [{ value: NEW_GROUP, label: '新建分组…' }] : []),
        ]}
        onValueChange={v => {
          setError('');
          if (v === NEW_GROUP) return setCreating(true);
          if (v !== cur) void saveGroups(moveSite([...groups], key, v)).catch(e => setError(errText(e)));
        }} />
      {error && <span role="alert">{error}</span>}
    </span>
  );
}


export const when = (time?: number) => time ? new Date(time).toLocaleString() : '暂无';

export function LoginDetail({ item, data, onOpenUrl }: {
  item: KeepLoginItem;
  data: ReturnType<typeof useLoginData>;
  onOpenUrl: (url: string, profile: string) => boolean | void;
}) {
  const { now, client, load, profileLabel } = data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [opened, setOpened] = useState(false);
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [choice, choose] = useState(item.profile);
  const status = loginStatus(item, now);
  const profile = item.profile ? profileLabel(item.profile) : item.logicalId ? '本机缺少身份' : '未绑定';
  const cooling = (item.cooldownUntil ?? 0) > now;
  const ready = item.profile && item.logicalId && !item.conflict && data.browserProfiles.some(p => p.id === item.profile);
  const openRequest = useRef(0);
  useLayoutEffect(() => () => { openRequest.current++; }, [item.revision, item.profile, ready]);
  const run = async (operation: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await operation(); }
    catch (e) { setError(errText(e)); }
    finally { setBusy(false); load(); }
  };
  const open = async () => {
    const seq = ++openRequest.current;
    const target = await client.action(item.id, 'open', { revision: item.revision });
    if (seq !== openRequest.current) return;
    if (!target.profile || target.profile !== item.profile || target.url !== item.url) throw new Error('绑定已变化，请重新核对');
    if (onOpenUrl(target.url, target.profile) === false) throw new Error('内置浏览器暂不可用');
    setOpened(true);
  };
  const save = (patch: { profile?: string; paused?: boolean }) => run(() =>
    client.upsert({ id: item.id, ...patch }));
  return <section className="vh-dscroll cz-login-account" aria-label={item.account}>
    <header>
      <div className="cz-login-line"><strong>{item.name || item.siteId}</strong>
        <GroupSelect item={item} groups={data.siteGroups} saveGroups={data.saveGroups} />
      </div>
      <h2>{item.account}</h2>
      <div className="cz-login-line">
        <StatusDot tone={status.tone} />
        <strong>{status.label}</strong>
        <RuleButton item={item} client={client} load={load} />
        <span>{profile}</span>
      </div>
      <p>{item.reason}</p>
      {ready && <div className="cz-login-line">
        <Button variant="primary" disabled={busy} onClick={() => void run(open)}>{item.status === 'in' ? '打开网站' : '去登录'} · {profile}</Button>
        <Button disabled={busy || cooling} onClick={() => void run(() => client.check(item.id))}>
          {opened ? '我已登录，重新检查' : '立即检查'}
        </Button>
      </div>}
      {error && <p role="alert">{error}</p>}
    </header>
    <details open={!ready}>
      <summary><strong>{item.conflict ? '解决绑定冲突' : !item.logicalId ? '绑定身份' : !item.profile ? '选择本机身份' : '更改浏览器身份'}</strong></summary>
      {item.conflictDetails?.map((c, index) => <p key={index}>{c.account} · {c.profile || '未映射'} · {c.device}</p>)}
      <div className="cz-login-line">
        <BrowserProfilePicker allowEmpty emptyLabel="未绑定" profiles={data.browserProfiles} value={choice}
          suggestedName={item.account} onChange={choose} onCreateProfile={data.createProfile} />
        {item.logicalId && !item.conflict && <Button disabled={busy || !choice || choice === item.profile}
          onClick={() => void run(() => client.action(item.id, 'map', { profile: choice, revision: item.revision }))}>仅映射到本机</Button>}
        <Button disabled={busy || !choice || (choice === item.profile && !item.conflict)}
          onClick={() => void save({ profile: choice })}>{item.logicalId ? '更改所有设备的绑定' : '绑定身份'}</Button>
        {(item.logicalId || item.conflict) && <Button variant="ghost" disabled={busy} onClick={() => setConfirmUnbind(true)}>所有设备解绑</Button>}
      </div>
      {confirmUnbind && <div className="cz-login-line">
        <span>解绑后所有设备都将停止检查此账号。</span>
        <Button disabled={busy} size="sm" onClick={() => setConfirmUnbind(false)}>取消</Button>
        <Button disabled={busy} size="sm" variant="danger" onClick={() => void save({ profile: '' })}>确认解绑</Button>
      </div>}
    </details>
    <div>
      <strong>核验记录</strong>
      <dl>
        <dt>识别账号</dt><dd>{item.actual || item.reason}</dd>
        <dt>上次尝试</dt><dd>{when(item.attemptAt)}</dd>
        <dt>上次确认</dt><dd>{when(item.confirmedAt)}{item.confirmedAt && (item.manual ? ' · 手动确认' : ' · 网站核验')}</dd>
        {cooling && <><dt>冷却结束</dt><dd>{when(item.cooldownUntil)}</dd></>}
        <dt>下次检查</dt><dd>{item.paused ? '已暂停' : item.nextAt ? when(item.nextAt) : '等待用户操作'} {item.nextReason}</dd>
        <dt>判断规则</dt><dd>{sourceLabel[item.ruleSource]} · {item.ruleVersion}</dd>
      </dl>
      <div className="cz-login-line">
        <Button size="sm" disabled={busy} onClick={() => void save({ paused: !item.paused })}>{item.paused ? '恢复自动检查' : '暂停自动检查'}</Button>
        {ready && item.status === 'unknown' && !cooling && <Button size="sm" disabled={busy}
          onClick={() => void run(() => client.action(item.id, item.candidateUserId ? 'verifyId' : 'confirm', { verifiedId: item.candidateUserId, revision: item.revision }))}>
          {item.candidateUserId ? '确认标识 ' + item.candidateUserId + ' 属于当前账号' : '手动确认已登录'}
        </Button>}
      </div>
      {!!item.history?.length && <details>
        <summary>最近检查依据 · {item.history.length}</summary>
        {item.history.map((entry, index) => <p key={index}>{when(entry.at)} · {entry.reason} · {entry.ruleVersion}</p>)}
      </details>}
    </div>
  </section>;
}
