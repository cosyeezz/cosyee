// 工具箱工具定义单一来源：网页 ToolboxMenu 与桌面客户端 __cosyeeToolbox 注册共用。
import type { IconName } from '../../ui/icons/Icon';
import type { ToolboxToolId } from './prefs';

export interface ToolDef {
  id: ToolboxToolId;
  name: string;
  iconName: IconName;
}

export const TOOL_DEFS: readonly ToolDef[] = [
  { id: 'vault', name: '隐私', iconName: 'folder-lock' },
  { id: 'browser', name: '内置浏览器', iconName: 'globe' },
  { id: 'checkin', name: '每日签到', iconName: 'checkin' },
  { id: 'tailnet', name: 'Tailscale', iconName: 'tailnet' },
  { id: 'speech', name: '语音用量', iconName: 'waveform' },
  { id: 'files', name: '文件传输', iconName: 'transfer' },
  { id: 'design', name: '设计系统', iconName: 'palette' },
  { id: 'collab', name: '跨机协同', iconName: 'collab-pc' },
  { id: 'android', name: '安卓模拟器', iconName: 'android' },
  { id: 'address', name: '测试地址', iconName: 'address' },
  { id: 'tasks', name: '定时任务', iconName: 'schedule' },
  { id: 'chromeext', name: 'Chrome 扩展', iconName: 'puzzle' },
];

export const OPTIONAL_TOOLS: readonly ToolDef[] = [
  { id: 'usage', name: '用量', iconName: 'chart' },
  { id: 'health', name: '系统健康', iconName: 'pulse' },
];

export const TOOL_DEF_BY_ID: ReadonlyMap<ToolboxToolId, ToolDef> = new Map(
  [...TOOL_DEFS, ...OPTIONAL_TOOLS].map((t) => [t.id, t]),
);
