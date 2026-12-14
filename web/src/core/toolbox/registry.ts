// 工具箱工具定义单一来源：网页 ToolboxMenu 与桌面客户端 __cosyeeToolbox 注册共用。
import type { IconName } from '../../ui/icons/Icon';
import type { ToolboxToolId } from './prefs';

export interface ToolDef {
  id: ToolboxToolId;
  name: string;
  iconName: IconName;
}

export const TOOL_DEFS: readonly ToolDef[] = [
  { id: 'twofa', name: '动态验证码', iconName: 'twofa' },
  { id: 'vault', name: '保险箱', iconName: 'lock' },
  { id: 'browser', name: '内置浏览器', iconName: 'globe' },
  { id: 'checkin', name: '每日签到', iconName: 'checkin' },
  { id: 'tailnet', name: 'Tailscale', iconName: 'tailnet' },
  { id: 'speech', name: '语音用量', iconName: 'waveform' },
  { id: 'files', name: '文件传输', iconName: 'transfer' },
  { id: 'design', name: '设计系统', iconName: 'palette' },
  { id: 'collab', name: '跨机协同', iconName: 'collab-pc' },
  { id: 'android', name: '安卓模拟器', iconName: 'android' },
  { id: 'mail', name: '邮件', iconName: 'mail' },
  { id: 'address', name: '测试地址', iconName: 'address' },
  { id: 'tasks', name: '定时任务', iconName: 'schedule' },
  { id: 'login', name: '登录态', iconName: 'key' },
  { id: 'chromeext', name: 'Chrome 扩展', iconName: 'puzzle' },
];

export const TOOL_DEF_BY_ID: ReadonlyMap<ToolboxToolId, ToolDef> = new Map(
  TOOL_DEFS.map((t) => [t.id, t]),
);
