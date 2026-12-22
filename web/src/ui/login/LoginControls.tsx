import type { ReactNode } from 'react';
import type { BrowserProfileStatus, KeepLoginItem } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { ServiceIcon } from '../icons/ServiceIcon';
import { serviceTitle } from '../icons/serviceNames';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, IconButton, StatusDot, Switch } from '../kit';
import { loginStatus } from './loginFormat';
import type { LoginData } from './useLoginNavigation';

export const siteName = (item: KeepLoginItem) =>
  serviceTitle(item.siteId, item.name === item.account ? undefined : item.name);
export const profileName = (item: KeepLoginItem, data: LoginData) =>
  item.profile ? data.profileLabel(item.profile) : item.logicalId ? '缺少本机身份' : '未绑定';
export const isReady = (item: KeepLoginItem, data: LoginData) =>
  !!(data.profilesLoaded && item.logicalId && item.profile && !item.conflict && data.browserProfiles.some(p => p.id === item.profile));

export function SiteMark({ item, large, small }: { item: KeepLoginItem; large?: boolean; small?: boolean }) {
  return <ServiceIcon host={item.url || item.siteId} tile={large} size={large ? 38 : small ? 20 : 25} />;
}

export function ProfileMark({ profile, group, large }: { profile: BrowserProfileStatus; group: string; large?: boolean }) {
  const icon = /学习|学校|study|school/i.test(profile.name) ? 'graduation'
    : /社区|小组|community/i.test(profile.name) ? 'users'
    : group === '工作' ? 'briefcase' : group === '个人' ? 'person' : 'browser-window';
  return <span className="vh-service vh-service--tile cz-profile-mark" data-kind={icon} aria-hidden>
    <Icon name={icon} size={large ? 25 : 19} />
  </span>;
}

export function LoginState({ item, now }: { item: KeepLoginItem; now: number }) {
  const status = loginStatus(item, now);
  const label = item.conflict ? '绑定冲突' : !item.logicalId ? '未绑定' : !item.profile ? '缺少本机身份' : status.label;
  const tone = item.conflict ? 'danger' : !item.logicalId || !item.profile ? 'muted' : status.tone;
  return <span className="cz-login-status" title={item.reason}><StatusDot tone={tone} />{label}</span>;
}

export function LoginMenu({ label, children }: { label: string; children: ReactNode }) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <IconButton aria-label={label}><Icon name="more" size={18} /></IconButton>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="cz-login-menu">{children}</DropdownMenuContent>
  </DropdownMenu>;
}

/** 只切换已有的只读检查调度。服务端仍负责冷却、待登录和并发冲突。 */
export function RefreshSwitch({ item, data, compact }: { item: KeepLoginItem; data: LoginData; compact?: boolean }) {
  const { pending, error } = data.refreshWrites.get(item.id) ?? {};
  const ready = isReady(item, data);
  const enabled = pending ?? !item.paused;
  return <div className="cz-refresh">
    <label title={!ready ? '请先确认浏览器身份' : item.nextReason || '由系统定期只读检查，不会自动登录'}>
      {!compact && '自动刷新'}
      <Switch aria-label={'自动刷新 · ' + siteName(item) + ' · ' + item.account}
        checked={ready && enabled} aria-busy={pending != null} disabled={!ready || pending != null}
        onCheckedChange={next => { if (ready) void data.setRefresh(item.id, next); }} />
    </label>
    {error && <span role="alert">{error}</span>}
  </div>;
}
