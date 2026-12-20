import { useState } from 'react';
import type { KeepLoginGroup, KeepLoginItem } from '@cosyee/shared';
import { Button, Dialog, DropdownMenuItem, IconButton, SegmentedControl, Select } from '../kit';
import { BrowserProfilePicker } from '../browser/useBrowserProfiles';
import { errText } from './loginClient';
import { GroupNameField, groupNameError, newGroupId } from './LoginList';
import { labels, moveSite, OTHER_GROUP, siteKey } from './loginFormat';
import { Icon } from '../icons/Icon';
import { siteHost } from '../icons/serviceNames';
import type { LoginData, LoginNavigation } from './useLoginNavigation';
import { isReady, LoginMenu, LoginState, profileName, RefreshSwitch, SiteMark, siteName } from './LoginControls';
import { confirmedPeriods, duration, holdingTime, recentTime, when } from './loginTimeline';
import { RuleDialog, sourceLabel } from './RuleButton';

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


function BindingDialog({ item, data, close }: { item: KeepLoginItem; data: LoginData; close: () => void }) {
  const [choice, choose] = useState(item.profile);
  const canMap = !!item.logicalId && !item.conflict;
  const [scope, setScope] = useState<'all' | 'map'>(canMap && !item.profile ? 'map' : 'all');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const occupied = !!choice && data.items?.some(i => i.id !== item.id && i.siteId === item.siteId && i.profile === choice);
  const mapped = scope === 'map' && !!choice && data.items?.some(i =>
    i.profile === choice && !!i.logicalId && i.logicalId !== item.logicalId);
  const affected = data.items?.filter(i => i.logicalId === item.logicalId).length ?? 1;
  const disabled = !choice || occupied || mapped || (choice === item.profile && !item.conflict);
  const save = async () => {
    if (busy || (!confirm && disabled)) return;
    setBusy(true);
    setError('');
    try {
      if (!confirm && canMap && scope === 'map') await data.client.action(item.id, 'map', { profile: choice, revision: item.revision });
      else await data.client.upsert({ id: item.id, profile: confirm ? '' : choice });
      data.load();
      close();
    } catch (e) { setError(errText(e)); setBusy(false); }
  };
  return <Dialog scrimClassName="cz-login-dialog-scrim" title={item.conflict ? '解决绑定冲突' : '浏览器身份'}
    size="md" dismiss="form" busy={busy} onClose={close}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={confirm ? () => { setConfirm(false); setError(''); } : close}>取消</Button>
      <Button variant={confirm ? 'danger' : 'primary'} loading={busy} disabled={!confirm && disabled} onClick={() => void save()}>
        {confirm ? '确认解绑' : !item.logicalId ? '绑定身份' : scope === 'map' ? '保存本机映射' : '更新绑定'}
      </Button>
    </>}>
    <div className="cz-login-form">
      <div className="cz-login-line"><SiteMark item={item} />
        <div className="cz-login-subject"><strong>{siteName(item)}</strong><bdi>{item.account}</bdi></div>
      </div>
      {item.conflictDetails?.map((c, index) => <span key={index}>{c.account} · {c.profile || '未映射'} · {c.device}</span>)}
      {confirm ? <p>解绑后所有设备都将停止检查此账号。</p> : <>
        <BrowserProfilePicker disabled={busy} allowEmpty={!item.profile} emptyLabel="请选择身份" profiles={data.browserProfiles} value={choice}
          suggestedName={item.account} onChange={v => { choose(v); setError(''); }} onCreateProfile={data.createProfile} />
        {canMap && <SegmentedControl<'all' | 'map'> className="cz-bind-scope" aria-label="生效范围" value={scope}
          disabled={busy} onChange={value => { setScope(value); setError(''); }}
          items={[{ value: 'all', label: '所有设备' }, { value: 'map', label: '仅本机' }]} />}
        {occupied ? <span role="alert">该身份已绑定此网站的其他账号。请选择其他身份或新建身份。</span>
          : mapped ? <span role="alert">此本机身份已有其他映射，请选择空闲身份。</span>
          : <span className="cz-login-form__hint">{canMap && scope === 'map'
            ? '本机使用此身份的 ' + affected + ' 条登录会一起切换，其他设备不变。'
            : '仅更改此账号的绑定，同步到其他设备。'}</span>}
        {(item.logicalId || item.conflict) && <div><Button className="cz-login-destructive" variant="ghost" disabled={busy}
          onClick={() => { setConfirm(true); setError(''); }}>解除所有设备的绑定</Button></div>}
      </>}
      {error && <span role="alert">{error}</span>}
    </div>
  </Dialog>;
}

interface Props {
  item: KeepLoginItem;
  data: LoginData;
  nav: LoginNavigation;
  onLogin: () => void;
  onAdd: () => void;
}

export function LoginDetail({ item, data, nav, onLogin, onAdd }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<'binding' | 'rule' | 'group'>();
  const close = () => setDialog(undefined);
  const ready = isReady(item, data);
  const profile = profileName(item, data);
  const cooling = (item.cooldownUntil ?? 0) > data.now;
  const periods = confirmedPeriods(item.history);
  const history = [...(item.history ?? [])].reverse();
  const run = async (action: 'check' | 'confirm') => {
    if (!ready || busy || cooling) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'check') data.updateItem(await data.client.check(item.id));
      else await data.client.action(item.id, item.candidateUserId ? 'verifyId' : 'confirm',
        { verifiedId: item.candidateUserId, revision: item.revision });
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); data.load(); }
  };
  const expanded = (name: string) => nav.page.expanded.includes(item.id + ':' + name);
  const toggle = (name: string) => nav.toggleDetail(item.id + ':' + name);
  const binding = item.conflict ? '解决绑定冲突' : !item.logicalId ? '绑定身份' : !ready ? '选择本机身份' : '更改浏览器身份';
  return <section className="cz-login-account" aria-label={item.account}>
    <header className="vh-dhead cz-login-head">
      <SiteMark item={item} large />
      <div className="vh-dhead__text">
        <h2>{siteName(item)}</h2>
        <bdi>{siteHost(item.url) || item.siteId}</bdi>
      </div>
      <div className="cz-login-actions">
        <LoginMenu label="网站操作">
          <DropdownMenuItem onSelect={onAdd}><Icon name="plus" size={15} />添加其他账号</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog('group')}><Icon name="folder" size={15} />调整网站分组</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog('binding')}><Icon name="swap-h" size={15} />{binding}</DropdownMenuItem>
        </LoginMenu>
        <Button variant="primary" onClick={ready ? onLogin : () => setDialog('binding')}>
          <Icon name={ready ? 'login' : 'link'} size={16} />{ready ? '手动登录' : '绑定身份'}
        </Button>
      </div>
    </header>
    <dl className="cz-login-fields">
      <div><dt>账号</dt><dd><bdi>{item.account}</bdi></dd></div>
      <div><dt>身份</dt><dd>{ready ?
        <Button variant="ghost" className="cz-login-jump" title="查看该身份的网站" onClick={() => nav.jump(item)}>
          <bdi>{profile}</bdi><Icon name="arrow-right" size={15} />
        </Button> : profile}</dd>
        <dd><IconButton aria-label={binding} onClick={() => setDialog('binding')}><Icon name="swap-h" size={16} /></IconButton></dd>
      </div>
    </dl>
    <dl className="cz-login-fields">
      <div>
        <dt>登录状态</dt><dd><LoginState item={item} now={data.now} /></dd>
        <dd><RefreshSwitch item={item} data={data} /></dd>
      </div>
      <div><dt>保持时长</dt><dd>{holdingTime(item)}</dd></div>
      <div><dt>最近检查</dt><dd title={when(item.attemptAt)}>{recentTime(item.attemptAt, data.now)}</dd>
        <dd><Button variant="ghost" aria-label="立即复检" disabled={busy || cooling || !ready} onClick={() => void run('check')}>
          <Icon name="refresh" size={15} />复检
        </Button></dd>
      </div>
    </dl>
    {(error || !ready || item.status !== 'in' || cooling || item.ruleForked) && <div className="cz-login-note">
      {error && <span role="alert">{error}</span>}
      {!ready ? <Button variant="ghost" onClick={() => setDialog('binding')}>{binding}</Button> : <>
        {item.status !== 'in' && <span>{item.reason}</span>}
        {cooling && <span>检查冷却至 {when(item.cooldownUntil)}</span>}
        {item.status === 'unknown' && !cooling && <Button disabled={busy} onClick={() => void run('confirm')}>
          {item.candidateUserId ? '确认标识 ' + item.candidateUserId + ' 属于当前账号' : '手动确认已登录'}
        </Button>}
      </>}
      {item.ruleForked && <span role="alert">规则存在多个版本，请在登录规则中确认。</span>}
    </div>}

    <div className="cz-login-sections">
      <Button className="cz-login-fold" variant="ghost" aria-expanded={expanded('history')} onClick={() => toggle('history')}>
        <Icon name="history" size={16} />历次登录<span>{periods.length} 次</span>
        <Icon name={expanded('history') ? 'chevron-up' : 'chevron-down'} size={15} />
      </Button>
      {expanded('history') && <div className="cz-login-history">
        {periods.length ? <>
          <p>按连续核验结果统计，仅计入首次到最近一次确认的时长。</p>
          {periods.map((p, i) => <div key={i}>
            <span>首次确认 {when(p.first)}{p.manual && ' · 手动'}</span>
            <span>最近确认 {when(p.last)}</span>
            <strong>{p.first === p.last ? '仅一次确认' : duration(p.last - p.first)}</strong>
            <span>{p.end ? labels[p.end] : labels[item.status]}</span>
          </div>)}
        </> : <p>{item.confirmedAt ? '上次确认 ' + when(item.confirmedAt) : '暂无已确认的登录记录'}</p>}
      </div>}
      <Button className="cz-login-fold" variant="ghost" onClick={() => setDialog('rule')}>
        <Icon name="shield" size={16} />登录规则<span>{sourceLabel[item.ruleSource]} · {item.ruleVersion}</span>
        <Icon name="chevron-right" size={15} />
      </Button>
      <Button className="cz-login-fold" variant="ghost" aria-expanded={expanded('log')} onClick={() => toggle('log')}>
        <Icon name="activity-list" size={16} />操作流水<span>{history.length} 条</span>
        <Icon name={expanded('log') ? 'chevron-up' : 'chevron-down'} size={15} />
      </Button>
      {expanded('log') && <div className="cz-login-history">
        <p>识别账号 · {item.actual || item.reason}</p>
        <p>上次确认 · {item.confirmedAt ? when(item.confirmedAt) + (item.manual ? ' · 手动确认' : ' · 网站核验') : '暂无'}</p>
        <p>下次检查 · {item.paused ? '已暂停' : [item.nextAt && when(item.nextAt), item.nextReason].filter(Boolean).join(' · ') || '等待用户操作'}</p>
        {history.map((entry, i) => <div key={i}>
          <span>{when(entry.at)} · {entry.manual ? '手动确认' : labels[entry.status]}</span>
          <span>{entry.reason} · {entry.ruleVersion}</span>
        </div>)}
      </div>}
    </div>
    {dialog === 'binding' && <BindingDialog item={item} data={data} close={close} />}
    {dialog === 'rule' && <RuleDialog item={item} profile={profile} client={data.client} load={data.load} close={close}
      title={item.ruleSource === 'generic' ? '新增专用判断逻辑' : '优化判断逻辑'} />}
    {dialog === 'group' && <Dialog title="调整网站分组" size="md" dismiss="form" onClose={close}
      scrimClassName="cz-login-dialog-scrim" footer={<Button onClick={close}>完成</Button>}>
      <div className="cz-login-form">
        <span>{siteName(item)}</span>
        <GroupSelect item={item} groups={data.siteGroups} saveGroups={data.saveGroups} />
      </div>
    </Dialog>}
  </section>;
}
