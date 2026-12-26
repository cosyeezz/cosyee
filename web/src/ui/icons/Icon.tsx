// 统一图标组件。所有 UI 只用 <Icon name="..." />，不要直接写 SVG 或引入别的图标库。
// 会话流图标由设计会话提供（F:\Cosyee\icons\icons.js，别名 @icons），其余名字先用占位方框。
// 设计会话补齐图标后，只需要改这一个文件。
import { Fragment, isValidElement, memo, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
// @ts-ignore 设计会话产出的是 JS 模块
import { ICONS as DESIGN_ICONS, icon as designIcon } from '@icons/icons.js';
import '@icons/icons.css';

export type IconName =
  // 会话流（icons.js，共 25 个）
  | 'understanding' | 'streaming' | 'done' | 'error' | 'stopped' | 'chevron' | 'agent-running' | 'agent-done' | 'agent-error' | 'agent-stopped' | 'open'
  | 'tool-bash' | 'tool-read' | 'tool-edit' | 'tool-search' | 'tool-web' | 'tool-agent' | 'tool-mcp'
  | 'tool-todo' | 'tool-skill' | 'tool-generic' | 'tool-fail' | 'thought' | 'note' | 'close'
  // 其余（设计稿未提供，用下方 SIMPLE 线条图标）
  | 'new-chat' | 'sidebar-collapse' | 'sidebar-expand' | 'panel-collapse' | 'panel-expand' | 'folder' | 'folder-open' | 'chevron-down' | 'chevron-up'
  | 'chevron-right' | 'settings' | 'branch' | 'plus' | 'mic' | 'send' | 'stop' | 'check' | 'info'
  | 'file' | 'image' | 'compact'
  // 选中回复
  | 'reply' | 'copy'
  // 选中翻译
  | 'translate'
  // 朗读
  | 'volume'
  // 通话模式
  | 'phone'
  // 会话流滚动导航（回到上一个 / 下一个交付点）
  | 'arrow-up' | 'arrow-down'
  // 侧栏
  | 'search' | 'bookmark' | 'bookmark-on' | 'pin' | 'trash' | 'restore' | 'folder-reveal' | 'pencil'
  // 会话流里的「思考」行（线条火花，替代设计稿的 'thought' 云朵；'thought' 保留不删）
  | 'thinking'
  // Skills 面板：三种状态（开 / 手动 / 关）、撤销
  | 'skill-on' | 'skill-manual' | 'skill-off' | 'wand' | 'undo' | 'lock'
  // 本地文件预览浮窗：终端、最大化 / 还原、刷新、自动换行、用外部应用打开、下载
  | 'terminal' | 'maximize' | 'window-restore' | 'refresh' | 'wrap' | 'open-external' | 'download'
  // 权限模式：自动（闪电）/ 计划（清单）
  | 'mode-auto' | 'mode-plan'
  // 内置浏览器：地球、后退 / 前进、抓取元素（准星）
  | 'globe' | 'arrow-left' | 'arrow-right' | 'pick'
  // 内置浏览器：远程手机唤起键盘、页签已暂停（手）
  | 'keyboard' | 'hand'
  // 内置浏览器：弹出成独立窗口 / 停靠回主窗口
  | 'pop-out' | 'dock-in' | 'star' | 'star-on'
  // 顶栏：打开 GitHub 项目主页
  | 'github'
  | 'briefcase' | 'person' | 'graduation' | 'browser-window' | 'funnel' | 'login' | 'activity-list'
  // 账号弹层：管理账号
  | 'users'
  // 两步验证（2FA）与隐私
  | 'shield' | 'folder-lock' | 'twofa' | 'lock' | 'key' | 'puzzle' | 'upload' | 'cloud' | 'more' | 'grip' | 'tag' | 'folder-plus'
  // 内置终端：历史、重新执行
  | 'history' | 'play'
  // 视频文件 / 视频任务
  | 'video'
  // 2FA 添加方式：扫码、链接
  | 'qr' | 'link'
  // 订阅用量统计：趋势柱状图、警告
  | 'chart' | 'alert'
  // Markdown 编辑器：左右互换、分栏、预览
  | 'swap-h' | 'md-split' | 'md-preview'
  // 侧栏「跨机协作」组：显示器里一对反向箭头
  | 'collab-pc'
  // 账号线路：本机、虚拟机（电脑里套一台小电脑）、直连（网口）、没测出地区的节点（服务器）、添加代理节点（服务器加号）
  | 'host-pc' | 'vm' | 'direct' | 'node-server' | 'node-add'
  // 图片查看器：缩小、左箭头
  | 'minus' | 'chevron-left'
  // 委派任务暂停
  | 'pause'
  // 顶栏工具箱与每日签到
  | 'toolbox' | 'checkin'
  // 工具箱：Tailscale 节点管理、文件传输、设计系统、安卓模拟器（手机外框，不是通话听筒 phone）
  | 'tailnet' | 'transfer' | 'palette' | 'android'
  // 工具箱：邮件聚合（信封）、附件（回形针）
  | 'mail' | 'paperclip'
  // 工具箱：测试地址（定位针）
  | 'address'
  // 顶栏：语音用量（声波）
  | 'waveform'
  // 自我优化：解决 bug、修复提交
  | 'bug' | 'commit'
  // 计划标记；会话行的互动会话标记（两个对话气泡，线条版）
  | 'plan' | 'talk'
  // 工具图标补齐（原先落到 tool-generic 兜底的内置工具）
  | 'pulse' | 'shell-kill' | 'code' | 'schedule' | 'alarm' | 'bell' | 'inbox' | 'question' | 'feedback' | 'message'
  | 'flag' | 'file-send' | 'exit' | 'workflow' | 'cloud-up' | 'artifact' | 'database' | 'plug' | 'hourglass'
  // 管理账号：在额度面板显示 / 不显示；顶栏外观：跟随系统 / 浅色 / 深色
  | 'eye' | 'eye-off' | 'theme-auto' | 'sun' | 'moon';

export interface IconProps {
  name: IconName;
  size?: number;
  /** 工具图标的执行中动效 */
  running?: boolean;
  /** 展开 / 收起状态（仅 chevron 有效）：切换 svg 上的 is-open 类，由 icons.css 做 90° 旋转过渡 */
  open?: boolean;
  className?: string;
  title?: string;
}

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const hasDesign = (name: string): boolean =>
  !!DESIGN_ICONS && Object.prototype.hasOwnProperty.call(DESIGN_ICONS, name);

/** 输入框与菜单用的简单线条图标（设计稿未提供前的实现），16×16 画布 */
const SIMPLE: Record<string, JSX.Element> = {
  plus: <path d="M8 3v10M3 8h10" />,
  minus: <path d="M3 8h10" />,
  // 权限模式：自动 = 闪电；计划 = 带勾选行的清单
  'mode-auto': <path d="M9 2L3.8 9h3.7L7 14l5.2-7H8.5z" />,
  'mode-plan': (
    <>
      <rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2.4" />
      <path d="M5.4 6l.9.9 1.6-1.8M5.4 10.4l.9.9 1.6-1.8M9.6 6.2h1.6M9.6 10.6h1.6" />
    </>
  ),
  // 计划标记：计划清单文档
  plan: (
    <>
      <rect x="2.6" y="2.2" width="10.8" height="11.6" rx="2" />
      <path d="M5.2 6h5.6M5.2 8.8h5.6M5.2 11.6h3.2" />
    </>
  ),
  // 互动会话：左上气泡被右下气泡挡住的部分不画，两笔之间留出空隙
  talk: (
    <>
      <path d="M10.8 4.9V3.8A1.8 1.8 0 009 2H3.8A1.8 1.8 0 002 3.8v2.9a1.8 1.8 0 001.5 1.8l-.4 1.9 2.4-1.8h.3" />
      <path d="M8 6.6h4.2A1.8 1.8 0 0114 8.4v2.4a1.8 1.8 0 01-1.3 1.7l.5 1.9-2.7-1.8H8a1.8 1.8 0 01-1.8-1.8V8.4A1.8 1.8 0 018 6.6z" />
    </>
  ),
  // skill 状态：开=圆里打勾；手动=圆角方框里一道斜杠（/名字）；关=圆里斜线
  'skill-on': (
    <>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M5.4 8.2l1.8 1.8 3.4-3.7" />
    </>
  ),
  'skill-manual': (
    <>
      <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="3.2" />
      <path d="M9.3 5.2L6.7 10.8" />
    </>
  ),
  'skill-off': (
    <>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M3.9 12.1l8.2-8.2" />
    </>
  ),
  // 魔法棒 + 两颗火花
  wand: (
    <>
      <path d="M2.8 13.2L9.6 6.4" />
      <path d="M8.4 5.2l2.4 2.4" />
      <path d="M12.4 1.8v3.2M10.8 3.4H14" />
      <path d="M4.2 2.6v2M3.2 3.6h2" />
    </>
  ),
  undo: (
    <>
      <path d="M3.6 6.4h5.8a3.3 3.3 0 010 6.6H6" />
      <path d="M6.1 3.7L3.4 6.4l2.7 2.7" />
    </>
  ),
  'chevron-left': <path d="M10 4L6 8l4 4" />,
  'chevron-right': <path d="M6 4l4 4-4 4" />,
  // 新建会话：缺一角的方框 + 铅笔
  'new-chat': (
    <>
      <path d="M7.5 2.5H4.5a2 2 0 00-2 2v7a2 2 0 002 2h7a2 2 0 002-2V8.5" />
      <path d="M12.3 2.2l1.5 1.5-5.6 5.6-2.1.6.6-2.1z" />
    </>
  ),
  // 收起 / 展开侧栏：带左栏分隔线的面板 + 方向箭头
  'sidebar-collapse': (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2.5" />
      <path d="M6 2.5v11M11 6.2L9.2 8l1.8 1.8" />
    </>
  ),
  'sidebar-expand': (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2.5" />
      <path d="M6 2.5v11M9.2 6.2L11 8 9.2 9.8" />
    </>
  ),
  // 收起 / 展开右侧上下文栏：与侧栏图标镜像（分隔线在右）
  'panel-collapse': (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2.5" />
      <path d="M10 2.5v11M5 6.2L6.8 8 5 9.8" />
    </>
  ),
  'panel-expand': (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2.5" />
      <path d="M10 2.5v11M6.8 6.2L5 8l1.8 1.8" />
    </>
  ),
  folder: <path d="M2 4.5A1.5 1.5 0 013.5 3H6l1.5 1.8h5A1.5 1.5 0 0114 6.3v5.7a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 12z" />,
  'folder-open': (
    <>
      <path d="M2 12V4.5A1.5 1.5 0 013.5 3H6l1.5 1.8h5A1.5 1.5 0 0114 6.3v1.2" />
      <path d="M2 13l1.6-4.6a1 1 0 01.95-.7h9.1a.7.7 0 01.66.93l-1.5 4.2a1 1 0 01-.94.67H2z" />
    </>
  ),
  // 在文件管理器中显示：文件夹 + 右上箭头
  'folder-reveal': (
    <>
      <path d="M8 13.5H3.5A1.5 1.5 0 012 12V4.5A1.5 1.5 0 013.5 3H6l1.5 1.8h5A1.5 1.5 0 0114 6.3V8" />
      <path d="M9.5 13.5l4-4M10.2 9.5h3.3v3.3" />
    </>
  ),
  // 设置：齿轮（24 画布的路径缩放到 16，线宽同比放大以保持 1.4）
  settings: (
    <g transform="scale(.6667)" strokeWidth="2.1">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </g>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.4 10.4l3.1 3.1" />
    </>
  ),
  // 置顶（S2 书签）：未置顶描边，已置顶实心填充
  bookmark: <path d="M4.5 2.5h7v11L8 11l-3.5 2.5z" />,
  'bookmark-on': <path d="M4.5 2.5h7v11L8 11l-3.5 2.5z" fill="currentColor" />,
  // 固定到行（图钉）：与置顶的书签区分
  pin: <path d="M5.5 2.5h5M6.5 2.5v3.8L4.5 9h7L9.5 6.3V2.5M8 9v4.5" />,
  // 顶栏工具箱（T1）与每日签到（C1 日历打勾）
  toolbox: (
    <>
      <rect x="2.2" y="5.2" width="11.6" height="8" rx="1.6" />
      <path d="M6 5.2V3.8a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.4" />
      <path d="M2.2 8.6h4.4M9.4 8.6h4.4" />
      <rect x="6.6" y="7.6" width="2.8" height="2" rx=".6" />
    </>
  ),
  checkin: (
    <>
      <rect x="2.5" y="3.5" width="11" height="10" rx="1.8" />
      <path d="M5.5 2.1v2.5M10.5 2.1v2.5M2.5 7h11" />
      <path d="M5.8 10.2l1.5 1.5 2.9-3" />
    </>
  ),
  // 官方九宫格 T：中排 + 底中实心，其余淡
  tailnet: (
    <g fill="currentColor" stroke="none">
      <circle cx="3" cy="3" r="1.85" fillOpacity=".32" />
      <circle cx="8" cy="3" r="1.85" fillOpacity=".32" />
      <circle cx="13" cy="3" r="1.85" fillOpacity=".32" />
      <circle cx="3" cy="8" r="1.85" fillOpacity="1" />
      <circle cx="8" cy="8" r="1.85" fillOpacity="1" />
      <circle cx="13" cy="8" r="1.85" fillOpacity="1" />
      <circle cx="3" cy="13" r="1.85" fillOpacity=".32" />
      <circle cx="8" cy="13" r="1.85" fillOpacity="1" />
      <circle cx="13" cy="13" r="1.85" fillOpacity=".32" />
    </g>
  ),
  // 五根高低不一的竖线：声波，代表语音用量
  waveform: <path d="M2.5 7v2M5.25 4.5v7M8 2.5v11M10.75 5v6M13.5 6.8v2.4" />,
  // 上下两个相反的箭头：发出与接收
  transfer: (
    <>
      <path d="M5 13V3M2.6 5.4L5 3l2.4 2.4" />
      <path d="M11 3v10M8.6 10.6L11 13l2.4-2.4" />
    </>
  ),
  // 手机外框 + 听筒槽 + 底部圆点：安卓模拟器
  android: (
    <>
      <rect x="4.25" y="1.75" width="7.5" height="12.5" rx="1.6" />
      <path d="M7 3.9h2" />
      <circle cx="8" cy="11.9" r=".45" fill="currentColor" stroke="none" />
    </>
  ),
  // 信封：邮件聚合
  mail: (
    <>
      <rect x="2" y="3.5" width="12" height="9" rx="1.6" />
      <path d="M2.6 4.6L8 8.6l5.4-4" />
    </>
  ),
  // 回形针：附件
  paperclip: <path d="M10.6 5.2L6 9.8a1.3 1.3 0 0 0 1.8 1.8l4.8-4.8a2.6 2.6 0 0 0-3.7-3.7L4 8a3.9 3.9 0 0 0 5.5 5.5l4-4" />,
  // 定位针：测试地址
  address: (
    <>
      <path d="M8 1.8c-2.5 0-4.4 1.9-4.4 4.4 0 3.3 4.4 8 4.4 8s4.4-4.7 4.4-8c0-2.5-1.9-4.4-4.4-4.4Z" />
      <circle cx="8" cy="6.2" r="1.55" />
    </>
  ),
  // 调色板：设计系统
  palette: (
    <>
      <path d="M8 2.2a5.8 5.8 0 1 0 0 11.6h.8a1.4 1.4 0 0 0 1.4-1.4c0-.4-.15-.7-.4-1a1.3 1.3 0 0 1 1-2.1h1.1A1.9 1.9 0 0 0 13.8 7.4C13.8 4.4 11.2 2.2 8 2.2z" />
      <circle cx="5.4" cy="6.6" r=".7" fill="currentColor" stroke="none" />
      <circle cx="8" cy="5.1" r=".7" fill="currentColor" stroke="none" />
      <circle cx="10.6" cy="6.6" r=".7" fill="currentColor" stroke="none" />
      <circle cx="5.5" cy="9.6" r=".7" fill="currentColor" stroke="none" />
    </>
  ),
  trash: (
    <>
      <path d="M2.5 4.2h11M6 4.2V2.5h4v1.7" />
      <path d="M4 4.2l.6 8.4A1.4 1.4 0 006 14h4a1.4 1.4 0 001.4-1.4l.6-8.4M6.7 7v4M9.3 7v4" />
    </>
  ),
  // 编辑：斜放的铅笔（竖向 y 2.5–13.5，与置顶 / 删除视觉等高）
  pencil: <path d="M10.6 2.9l2.5 2.5-7.4 7.4-3.2.7.7-3.2zM9.3 4.2l2.5 2.5" />,
  users: (
    <>
      <circle cx="6" cy="5.5" r="2.3" />
      <path d="M1.8 13c.4-2.3 2.1-3.6 4.2-3.6s3.8 1.3 4.2 3.6M10.4 3.4a2.2 2.2 0 010 4.3M11.6 9.6c1.4.4 2.3 1.6 2.6 3.4" />
    </>
  ),
  // 恢复：逆时针回转的箭头
  restore: <path d="M3 3v3.2h3.2M3.4 6.2A5 5 0 118 13" />,
  check: <path d="M3.5 8.5l3 3 6-7" />,
  // git 分支：主干竖线 + 右上分支节点弯回主干
  branch: (
    <>
      <circle cx="4.5" cy="12" r="1.8" />
      <circle cx="11.5" cy="4" r="1.8" />
      <path d="M4.5 2.2v8M11.5 5.8a5.4 5.4 0 01-5.4 5.4" />
    </>
  ),
  // 提交：横线穿过的圆点（git commit）
  commit: (
    <>
      <circle cx="8" cy="8" r="2.4" />
      <path d="M1.8 8h3.8M10.4 8h3.8" />
    </>
  ),
  // 虫子：圆头、椭圆身、中缝与左右各三条腿
  bug: (
    <>
      <path d="M6 4.6a2 2 0 014 0" />
      <rect x="4.6" y="4.6" width="6.8" height="9" rx="3.4" />
      <path d="M8 7.2v6.2M4.6 8.4H2.4M11.4 8.4h2.2M4.8 11.2l-2 1.2M11.2 11.2l2 1.2M5 6.2L3.2 4.8M11 6.2l1.8-1.4" />
    </>
  ),
  // 说明：圆圈里的 i
  info: (
    <>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 7.3v3.6M8 5.1v.01" />
    </>
  ),
  // 文件：右上折角的纸
  file: (
    <>
      <path d="M9 2H4.8A1.5 1.5 0 003.3 3.5v9A1.5 1.5 0 004.8 14h6.4a1.5 1.5 0 001.5-1.5V5.7z" />
      <path d="M9 2v3.7h3.7" />
    </>
  ),
  // 图片：画框 + 太阳 + 两座山
  image: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <circle cx="5.6" cy="6" r="1.1" />
      <path d="M2.3 11.6l3.3-3.3a1 1 0 011.4 0l4.6 4.9M9.4 10.9l1.4-1.4a1 1 0 011.4 0l1.7 1.7" />
    </>
  ),
  // 压缩会话：上下两个箭头向中线收拢
  compact: <path d="M3 8h10M5.5 2.5L8 5l2.5-2.5M5.5 13.5L8 11l2.5 2.5" />,
  'chevron-down': <path d="M4 6l4 4 4-4" />,
  // 小锁（内置、不能更改）
  lock: <path d="M4.5 7.5h7v5.5h-7zM6 7.5V5.6a2 2 0 014 0v1.9" />,
  'chevron-up': <path d="M4 10l4-4 4 4" />,
  'arrow-up': <path d="M8 13V3M3.8 7.2L8 3l4.2 4.2" />,
  'arrow-down': <path d="M8 3v10M3.8 8.8L8 13l4.2-4.2" />,
  'arrow-left': <path d="M13 8H3M7.2 3.8L3 8l4.2 4.2" />,
  'arrow-right': <path d="M3 8h10M8.8 3.8L13 8l-4.2 4.2" />,
  globe: (
    <>
      <circle cx="8" cy="8" r="5.7" />
      <path d="M2.3 8h11.4M8 2.3c1.7 1.6 2.6 3.5 2.6 5.7S9.7 12.1 8 13.7C6.3 12.1 5.4 10.2 5.4 8S6.3 3.9 8 2.3z" />
    </>
  ),
  // GitHub 线条猫头（24 画布缩放到 16，线宽同比放大）
  github: (
    <g transform="scale(.6667)" strokeWidth="2.1">
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 3.5c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </g>
  ),
  // 抓取元素：准星
  pick: (
    <>
      <circle cx="8" cy="8" r="4.6" />
      <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <path d="M8 1.6v2.2M8 12.2v2.2M1.6 8h2.2M12.2 8h2.2" />
    </>
  ),
  // 键盘：圆角框 + 两排键 + 空格
  keyboard: (
    <>
      <rect x="1.8" y="4" width="12.4" height="8" rx="1.6" />
      <path d="M4.4 6.6h.01M6.8 6.6h.01M9.2 6.6h.01M11.6 6.6h.01M4.4 8.6h.01M11.6 8.6h.01M6 10.2h4" strokeLinecap="round" strokeWidth="1.6" />
    </>
  ),
  // 手：页签已暂停
  hand: <path d="M5.6 8.4V3.6a1 1 0 012 0v3.8M7.6 7V2.8a1 1 0 012 0V7M9.6 7.2V3.8a1 1 0 012 0v5.4c0 2.6-1.7 4.6-4.2 4.6-1.6 0-2.6-.8-3.4-2L2.6 9.4a1 1 0 011.5-1.3l1.5 1.4" />,
  mic: (
    <>
      <rect x="6" y="1.8" width="4" height="7.4" rx="2" />
      <path d="M3.6 7.6a4.4 4.4 0 008.8 0M8 12v2.2" />
    </>
  ),
  send: <path d="M12.5 4v4.5h-9M6.5 5.5l-3 3 3 3" />,
  stop: <rect x="3.5" y="3.5" width="9" height="9" rx="2" fill="currentColor" stroke="none" />,
  // 回复：向左弯的箭头
  reply: <path d="M6.5 3.5l-4 4 4 4M2.5 7.5H9a4.5 4.5 0 014.5 4.5v.5" />,
  // 翻译：左上「文」字笔画 + 右下字母 A
  translate: <path d="M2 3.5h6M5 2v1.5M3.2 3.5c.5 2.2 2 3.8 4.3 4.6M6.8 3.5c-.4 2-1.7 3.9-4.3 5.1M8.5 14l2.5-6.5 2.5 6.5M9.3 12h3.4" />,
  // 朗读：喇叭 + 两道声波
  phone: <path d="M5.4 2.4l-2 .6c-.6.2-1 .8-.9 1.4.5 4.5 4.1 8.1 8.6 8.6.6.1 1.2-.3 1.4-.9l.6-2-2.7-1.5-1.3 1.3c-1.6-.7-2.9-2-3.6-3.6l1.3-1.3z" />,
  volume: (
    <>
      <path d="M2.5 6h2.3L8 3.3v9.4L4.8 10H2.5z" />
      <path d="M10.4 6a2.8 2.8 0 010 4M12.2 4.2a5.3 5.3 0 010 7.6" />
    </>
  ),
  // 复制：两张叠放的卡片
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="2" />
      <path d="M10.5 5.5V4.5a2 2 0 00-2-2h-4a2 2 0 00-2 2v4a2 2 0 002 2h1" />
    </>
  ),
  // 终端：圆角窗口 + 提示符 > 与光标线
  terminal: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="2.2" />
      <path d="M5 6.6l2 1.6-2 1.6M8.8 10.2h2.4" />
    </>
  ),
  // 最大化：两支沿对角线向外撑开的箭头；还原：两支向中心收拢的箭头（两组分开，悬停时可各自位移）
  maximize: (
    <>
      <path className="icon-part-a" d="M9.6 2.6h3.8v3.8M13.2 2.8L9.4 6.6" />
      <path className="icon-part-b" d="M6.4 13.4H2.6V9.6M2.8 13.2l3.8-3.8" />
    </>
  ),
  'window-restore': (
    <>
      <path className="icon-part-a" d="M13.4 2.6L9.8 6.2M9.6 3.1v3.3h3.3" />
      <path className="icon-part-b" d="M2.6 13.4l3.6-3.6M3.1 9.6h3.3v3.3" />
    </>
  ),
  // 刷新：从三点钟方向顺时针绕回右上的箭头
  refresh: (
    <>
      <path d="M13.4 8a5.4 5.4 0 11-5.4-5.4c1.5 0 2.9.6 3.9 1.6l1.5 1.5" />
      <path d="M13.4 2.6v3.1h-3.1" />
    </>
  ),
  // 自动换行：中间一行到右端折回下一行
  wrap: (
    <>
      <path d="M2.5 3.5h11M2.5 12.5h3.5" />
      <path d="M2.5 8h8.6a2.25 2.25 0 010 4.5H8.6M10 11.1l-1.4 1.4 1.4 1.4" />
    </>
  ),
  // 用外部 / 默认应用打开：缺右上角的圆角方框 + 右上箭头
  'open-external': (
    <>
      <path d="M7.5 2.8H4.3a1.8 1.8 0 00-1.8 1.8v7.1a1.8 1.8 0 001.8 1.8h7.1a1.8 1.8 0 001.8-1.8V8.5" />
      <path d="M9.5 2.5h4v4M13.3 2.7L7.8 8.2" />
    </>
  ),
  // 弹出成独立窗口：左下的小窗 + 指向右上大窗口的箭头；停靠回主窗口：大窗口里右侧一栏 + 指向它的箭头
  'pop-out': (
    <>
      <path d="M6.5 2.5h5.2a1.8 1.8 0 011.8 1.8v5.2a1.8 1.8 0 01-1.8 1.8H9.5" />
      <rect x="2.5" y="8.5" width="5" height="5" rx="1.4" />
      <path d="M6.2 9.8l3.6-3.6M7.2 6.2h2.6v2.6" />
    </>
  ),
  'dock-in': (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2.5" />
      <path d="M10 2.5v11M3.8 8h4.2M6.4 6.4L8 8 6.4 9.6" />
    </>
  ),
  // 收藏（五角星，实心表示已收藏）
  star: <path d="M8 2.3l1.75 3.55 3.9.57-2.82 2.75.67 3.88L8 11.22l-3.5 1.83.67-3.88-2.82-2.75 3.9-.57z" />,
  'star-on': <path d="M8 2.3l1.75 3.55 3.9.57-2.82 2.75.67 3.88L8 11.22l-3.5 1.83.67-3.88-2.82-2.75 3.9-.57z" fill="currentColor" />,
  // 下载：向下箭头 + 底部托盘
  download: (
    <>
      <path d="M8 2.5v7.8M4.8 7.3L8 10.5l3.2-3.2" />
      <path d="M2.8 11.2v1.3a1.2 1.2 0 001.2 1.2h8a1.2 1.2 0 001.2-1.2v-1.3" />
    </>
  ),
  // 思考：一大一小两颗四角火花
  thinking: (
    <>
      <path d="M7 3.2C7.4 6.2 8.8 7.6 11.8 8 8.8 8.4 7.4 9.8 7 12.8 6.6 9.8 5.2 8.4 2.2 8 5.2 7.6 6.6 6.2 7 3.2z" />
      <path d="M12.6 1.8v3M11.1 3.3h3" />
    </>
  ),
  shield: <path d="M8 2.1L3.4 4v3.5c0 3 1.9 5.2 4.6 6.2 2.7-1 4.6-3.2 4.6-6.2V4z" />,
  // 两步验证：盾牌 + 钥匙（与 titlebar.js 里的 twofa 同形）
  twofa: (
    <>
      <path d="M8 2.1L3.4 4v3.5c0 3 1.9 5.2 4.6 6.2 2.7-1 4.6-3.2 4.6-6.2V4z" />
      <circle cx="8" cy="6.7" r="1.4" />
      <path d="M8 8.1v2.9M8 9.8h1.3" />
    </>
  ),
  more: (
    <>
      <circle cx="3.8" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.2" cy="8" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  // 拖动把手：两列三行小圆点（可排序列表的移动图标）
  grip: (
    <>
      <circle cx="6" cy="4" r="1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="4" r="1" fill="currentColor" stroke="none" />
      <circle cx="6" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="6" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="12" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  tag: (
    <>
      <path d="M2.5 7.7V3.6A1.1 1.1 0 013.6 2.5h4.1a1.2 1.2 0 01.85.35l4.6 4.6a1.2 1.2 0 010 1.7l-4 4a1.2 1.2 0 01-1.7 0l-4.6-4.6a1.2 1.2 0 01-.35-.85z" />
      <circle cx="5.6" cy="5.6" r=".8" fill="currentColor" stroke="none" />
    </>
  ),
  'folder-plus': (
    <>
      <path d="M2 4.5A1.5 1.5 0 013.5 3H6l1.5 1.8h5A1.5 1.5 0 0114 6.3v5.7a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 12z" />
      <path d="M8 7.2v3.6M6.2 9h3.6" />
    </>
  ),
  // Chrome 扩展：拼图块（上、右各一个凸起）
  puzzle: <path d="M2.9 4.9h2.5a1.75 1.75 0 113.5 0h2.5v2.25a1.75 1.75 0 110 3.5v2.25H2.9z" />,
  key: (
    <>
      <circle cx="5.6" cy="8.4" r="2.6" />
      <path d="M7.9 7.4L13.5 3.8M11.5 5.1l1.2 1.8M9.8 6.2l1.1 1.6" />
    </>
  ),
  upload: (
    <>
      <path d="M8 10.5V2.7M4.8 5.9L8 2.7l3.2 3.2" />
      <path d="M2.8 11.2v1.3a1.2 1.2 0 001.2 1.2h8a1.2 1.2 0 001.2-1.2v-1.3" />
    </>
  ),
  cloud: (
    <path d="M4.8 12.5h6.7a2.6 2.6 0 00.5-5.1A3.7 3.7 0 004.9 6.3a2.4 2.4 0 00-.1 6.2z" />
  ),
  history: (
    <>
      <path d="M2.8 4.2v3h3" />
      <path d="M3.1 7.2a5.2 5.2 0 101.2-3.3L2.8 5.4" />
      <path d="M8 5.4V8l2 1.2" />
    </>
  ),
  play: <path d="M5 3.6l7.5 4.4L5 12.4z" fill="currentColor" stroke="none" />,
  // 视频：圆角画框 + 居中播放三角
  video: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M6.8 6.1v3.8L10 8z" fill="currentColor" />
    </>
  ),
  // 扫码：四个取景角 + 中间扫描线
  qr: <path d="M2.5 5.5v-2a1 1 0 011-1h2M10.5 2.5h2a1 1 0 011 1v2M13.5 10.5v2a1 1 0 01-1 1h-2M5.5 13.5h-2a1 1 0 01-1-1v-2M4.8 8h6.4" />,
  // 链接：两个互扣的链环
  link: <path d="M6.8 9.2a2.6 2.6 0 003.7 0l2-2a2.6 2.6 0 00-3.7-3.7l-.6.6M9.2 6.8a2.6 2.6 0 00-3.7 0l-2 2a2.6 2.6 0 003.7 3.7l.6-.6" />,
  chart: (
    <>
      <path d="M2.5 13.2h11" />
      <path d="M4.5 13.2V9.2M8 13.2V5.8M11.5 13.2V3.6" />
    </>
  ),
  alert: (
    <>
      <path d="M8 2.6L13.8 13H2.2z" />
      <path d="M8 6.4v3.2M8 11.4v.01" />
    </>
  ),
  // 跨机协作：带底座的显示器，屏内上下两支反向水平箭头
  // 线路图标：和国旗并排，画成 3:2 横向并带浅填充；按 21px 使用，线宽按比例减细后与其他图标一致
  'host-pc': (
    <g strokeWidth="1.05">
      <rect x="1.2" y="2.9" width="13.6" height="8" rx="1.3" fill="currentColor" fillOpacity=".18" />
      <path d="M8 10.9v2.2M5.6 13.1h4.8" />
    </g>
  ),
  vm: (
    <g strokeWidth="1.05">
      <rect x=".9" y="2.9" width="14.2" height="10.2" rx="1.5" />
      <rect x="4.6" y="5.1" width="6.8" height="3.9" rx=".7" fill="currentColor" fillOpacity=".18" />
      <path d="M8 9v1.8M6.3 10.8h3.4" />
    </g>
  ),
  // 网口，参考 Lucide ethernet-port（ISC）
  direct: (
    <g strokeWidth="1.05">
      <path d="M2.3 2.9h11.4a1.4 1.4 0 0 1 1.4 1.4v5a1.2 1.2 0 0 1-1.2 1.2h-1.2v1.3a1.3 1.3 0 0 1-1.3 1.3H4.6a1.3 1.3 0 0 1-1.3-1.3v-1.3H2.1A1.2 1.2 0 0 1 .9 9.3v-5a1.4 1.4 0 0 1 1.4-1.4z" fill="currentColor" fillOpacity=".18" />
      <path d="M4.7 5.3v1.8M6.9 5.3v1.8M9.1 5.3v1.8M11.3 5.3v1.8" />
    </g>
  ),
  // 服务器、服务器加号，参考 Lucide server / server-plus（ISC）
  'node-server': (
    <g strokeWidth="1.05">
      <rect x=".9" y="2.9" width="14.2" height="4.4" rx="1.2" fill="currentColor" fillOpacity=".18" />
      <rect x=".9" y="8.7" width="14.2" height="4.4" rx="1.2" fill="currentColor" fillOpacity=".18" />
      <path d="M3.3 5.1h.01M3.3 10.9h.01M9.6 5.1h3M9.6 10.9h3" />
    </g>
  ),
  'node-add': (
    <g strokeWidth="1.05">
      <rect x=".9" y="2.9" width="14.2" height="4.1" rx="1.2" fill="currentColor" fillOpacity=".18" />
      <path d="M8.8 13.1H2.1a1.2 1.2 0 0 1-1.2-1.2v-1.7A1.2 1.2 0 0 1 2.1 9h6.7" fill="currentColor" fillOpacity=".18" />
      <path d="M3.3 4.95h.01M3.3 11.05h.01M12.9 9v4.1M10.85 11.05h4.1" />
    </g>
  ),
  'collab-pc': (
    <>
      <rect x="1.8" y="2" width="12.4" height="9" rx="1.8" />
      <path d="M8 11v2.5M5.8 13.5h4.4" />
      <path className="icon-part-a" d="M5.6 5.2h4.8M9.5 4.3l.9.9-.9.9" />
      <path className="icon-part-b" d="M10.4 7.8H5.6M6.5 6.9l-.9.9.9.9" />
    </>
  ),
  // 左右互换：上下两支反向水平箭头（分开命名，悬停时可各自做轻微方向位移）
  'swap-h': (
    <>
      <path className="icon-part-a" d="M3 5.5h10M10.4 3L13 5.5 10.4 8" />
      <path className="icon-part-b" d="M13 10.5H3M5.6 8L3 10.5 5.6 13" />
    </>
  ),
  // 分栏：圆角画框 + 中间竖线
  'md-split': (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2.2" />
      <path d="M8 2.5v11" />
    </>
  ),
  // 预览：眼睛轮廓 + 瞳孔
  'md-preview': (
    <>
      <path d="M1.8 8c1.5-2.9 3.7-4.3 6.2-4.3s4.7 1.4 6.2 4.3c-1.5 2.9-3.7 4.3-6.2 4.3S3.3 10.9 1.8 8z" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  // 暂停：圆圈内双竖线
  pause: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M6.3 5.5v5M9.7 5.5v5" />
    </>
  ),
  // ───── 工具图标补齐 ─────
  // 监视后台输出：心电脉冲线
  pulse: <path d="M1.8 8.4h2.6l1.5-3.6 2.5 7 1.8-4.8 1 1.4h3" />,
  // 结束后台命令：终端窗口里提示符 + 叉
  'shell-kill': (
    <>
      <rect x="2" y="3" width="12" height="10" rx="2.2" />
      <path d="M4.8 6.6l2 1.6-2 1.6M9.2 6.8l2.4 2.4M11.6 6.8L9.2 9.2" />
    </>
  ),
  // 代码智能（LSP）：尖括号 + 斜杠
  code: <path d="M5.2 4.4L1.9 8l3.3 3.6M10.8 4.4L14.1 8l-3.3 3.6M9.2 3L6.8 13" />,
  // 定时任务：带循环箭头的钟面
  schedule: (
    <>
      <path d="M8 2.4a5.6 5.6 0 105.1 3.3" />
      <path d="M13.6 2.9v2.9h-2.9M8 5.2V8l2 1.2" />
    </>
  ),
  // 自我唤醒：闹钟（两只耳朵 + 两条腿）
  alarm: (
    <>
      <circle cx="8" cy="8.6" r="4.9" />
      <path d="M8 6.3v2.5l1.6 1M2.6 4.4l2.2-2M13.4 4.4l-2.2-2M4.6 12.1l-1.2 1.4M11.4 12.1l1.2 1.4" />
    </>
  ),
  // 通知：铃铛
  bell: (
    <>
      <path d="M4.2 7.2a3.8 3.8 0 017.6 0v3l1.4 1.8H2.8l1.4-1.8z" />
      <path d="M6.5 13.6a1.6 1.6 0 003 0M8 2.1v1.3" />
    </>
  ),
  // 收件箱：带凹槽的托盘
  inbox: (
    <>
      <path d="M2.4 9h3.1l1 1.7h3l1-1.7h3.1" />
      <path d="M4.4 3h7.2a1 1 0 01.95.7L13.6 9v3.5a1 1 0 01-1 1H3.4a1 1 0 01-1-1V9l1.05-5.3a1 1 0 01.95-.7z" />
    </>
  ),
  // 气泡三件套（同一外形）：提问 = 问号；反馈 = 感叹号；消息 = 两行字
  question: (
    <>
      <path d="M4 2.8h8a1.8 1.8 0 011.8 1.8v5a1.8 1.8 0 01-1.8 1.8H8.4l-2.9 2.3v-2.3H4a1.8 1.8 0 01-1.8-1.8v-5A1.8 1.8 0 014 2.8z" />
      <path d="M6.6 5.4a1.45 1.45 0 012.8.5c0 .95-1.4 1.1-1.4 1.9M8 9.2v.01" />
    </>
  ),
  feedback: (
    <>
      <path d="M4 2.8h8a1.8 1.8 0 011.8 1.8v5a1.8 1.8 0 01-1.8 1.8H8.4l-2.9 2.3v-2.3H4a1.8 1.8 0 01-1.8-1.8v-5A1.8 1.8 0 014 2.8z" />
      <path d="M8 4.9v2.6M8 9.2v.01" />
    </>
  ),
  message: (
    <>
      <path d="M4 2.8h8a1.8 1.8 0 011.8 1.8v5a1.8 1.8 0 01-1.8 1.8H8.4l-2.9 2.3v-2.3H4a1.8 1.8 0 01-1.8-1.8v-5A1.8 1.8 0 014 2.8z" />
      <path d="M5.2 6h5.6M5.2 8.4h3.6" />
    </>
  ),
  // 设定目标：旗帜
  flag: <path d="M3.6 13.8V2.6M3.6 3.2h8.6l-2 3 2 3H3.6" />,
  // 交付文件：折角文件 + 向右送出的箭头
  'file-send': (
    <>
      <path d="M8.6 2H4.6A1.4 1.4 0 003.2 3.4v9.2A1.4 1.4 0 004.6 14h2.6M8.6 2l3.6 3.6V8.4M8.6 2v3.6h3.6" />
      <path d="M9.2 12.2h4.6M12 10.4l1.8 1.8-1.8 1.8" />
    </>
  ),
  // 结束对话：出门（半框 + 向外箭头）
  exit: <path d="M6.4 13.5H4A1.5 1.5 0 012.5 12V4A1.5 1.5 0 014 2.5h2.4M10.2 5l3 3-3 3M13.2 8H6.2" />,
  // 工作流：三个节点连成的流程图
  workflow: (
    <>
      <rect x="2" y="2.2" width="5" height="3.8" rx="1.1" />
      <circle cx="11.6" cy="4.1" r="1.9" />
      <rect x="9" y="10" width="5" height="3.8" rx="1.1" />
      <path d="M7 4.1h2.7M4.5 6v4.5a1.4 1.4 0 001.4 1.4H9" />
    </>
  ),
  // 发到云端项目：云 + 上传箭头
  'cloud-up': (
    <>
      <path d="M4.8 12.5h6.7a2.6 2.6 0 00.5-5.1A3.7 3.7 0 004.9 6.3a2.4 2.4 0 00-.1 6.2z" />
      <path d="M8 11.2V8M6.6 9.4L8 8l1.4 1.4" />
    </>
  ),
  // Artifact 页面：带标题栏的网页窗口
  artifact: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M2 5.7h12M5 8.4h6M5 10.8h3.6" />
    </>
  ),
  // 数据：圆柱数据库
  database: (
    <>
      <ellipse cx="8" cy="4.2" rx="5" ry="1.9" />
      <path d="M3 4.2v7.6c0 1.05 2.24 1.9 5 1.9s5-.85 5-1.9V4.2M3 8c0 1.05 2.24 1.9 5 1.9s5-.85 5-1.9" />
    </>
  ),
  // 插件：插头
  plug: <path d="M5.8 2.2v3M10.2 2.2v3M3.8 5.2h8.4v2.2a4.2 4.2 0 01-8.4 0zM8 11.6v2.4" />,
  // 等待：沙漏
  hourglass: <path d="M4.2 2.4h7.6M4.2 13.6h7.6M5.2 2.4c0 3.2 2.8 3.6 2.8 5.6s-2.8 2.4-2.8 5.6M10.8 2.4c0 3.2-2.8 3.6-2.8 5.6s2.8 2.4 2.8 5.6" />,
  eye: (
    <>
      <path d="M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8 11.9 12.2 8 12.2 1.8 8 1.8 8z" />
      <circle cx="8" cy="8" r="1.9" fill="currentColor" stroke="none" />
    </>
  ),
  'eye-off': (
    <>
      <path d="M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8 11.9 12.2 8 12.2 1.8 8 1.8 8z" />
      <path d="M3 13L13 3" />
    </>
  ),
  'theme-auto': (
    <>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 2.4a5.6 5.6 0 010 11.2z" fill="currentColor" stroke="none" />
    </>
  ),
  sun: (
    <>
      <circle cx="8" cy="8" r="2.8" />
      <path d="M8 1.6v1.5M8 12.9v1.5M1.6 8h1.5M12.9 8h1.5M3.5 3.5l1 1M11.5 11.5l1 1M3.5 12.5l1-1M11.5 4.5l1-1" />
    </>
  ),
  moon: <path d="M13 9.6A5.4 5.4 0 016.4 3a5.4 5.4 0 106.6 6.6z" />,
};

const SIMPLE_24: Partial<Record<IconName, ReactNode>> = {
  briefcase: <g strokeWidth="1.75"><rect x="2.5" y="6.5" width="19" height="14.5" rx="3" /><path d="M9 6V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V6M3 12q9 4 18 0m-9 1v3" /></g>,
  person: <g strokeWidth="1.7"><circle cx="12" cy="7.5" r="4" /><path d="M4.5 21a7.5 7.5 0 0 1 15 0" /></g>,
  graduation: <path strokeWidth="1.65" d="m1.5 9 10.5-5 10.5 5L12 14 1.5 9Zm4 2v6c4 3.5 9 3.5 13 0v-6m4-2v8" />,
  'browser-window': <g strokeWidth="1.7"><rect x="2.5" y="4" width="19" height="16" rx="2.5" /><path d="M3 9h18m-15-2.5h.1m3 0h.1" /></g>,
  funnel: <path strokeWidth="1.7" d="M2.5 4h19L14 13v7.5l-4-2V13Z" />,
  login: <path strokeWidth="1.7" d="M14 3h5a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5M2.5 12H15m-5-5 5 5-5 5" />,
  'activity-list': <path strokeWidth="1.75" d="M9 5h12M9 12h12M9 19h12M3 5h.5M3 12h.5M3 19h.5" />,
  'folder-lock': (
    <>
      <rect width="8" height="5" x="14" y="17" rx="1" />
      <path d="M10 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v2.5" />
      <path d="M20 17v-2a2 2 0 1 0-4 0v2" />
    </>
  ),
};

/** 设计图标：icons.js 每次调用都会生成新的 id（let uid），所以按 (name, size, running) 只生成一次 */
function DesignIcon({ name, size, running, open, className, title }: IconProps & { size: number }) {
  // useMemo 按实例缓存：同一个实例重渲染时 __html 字符串不变，React 不会重写 innerHTML，
  // done / error / stopped / tool-fail 的一次性动画就不会重播；各实例的渐变 id 也互不重复。
  const html = useMemo(() => designIcon(name, { size, running }), [name, size, running]);
  const ref = useRef<HTMLSpanElement>(null);
  // chevron 的展开状态不进 html（否则换 innerHTML 会丢掉旋转过渡），而是直接切 svg 上的 is-open
  useIsoLayoutEffect(() => {
    ref.current?.firstElementChild?.classList.toggle('is-open', !!open);
  }, [html, open]);
  return (
    <span
      ref={ref}
      className={`icon icon-${name}${className ? ' ' + className : ''}`}
      style={{ display: 'inline-flex', width: size, height: size, flex: 'none' }}
      title={title}
      aria-hidden={title ? undefined : true}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export const Icon = memo(function Icon({ name, size = 16, running, open, className, title }: IconProps) {
  if (hasDesign(name)) {
    return <DesignIcon name={name} size={size} running={running} open={open} className={className} title={title} />;
  }
  const simple24 = SIMPLE_24[name];
  const simple = simple24 ?? SIMPLE[name];
  if (simple) {
    return (
      <svg
        className={`icon icon-${name}${className ? ' ' + className : ''}`}
        width={size}
        height={size}
        viewBox={simple24 ? '0 0 24 24' : '0 0 16 16'}
        fill="none"
        stroke="currentColor"
        strokeWidth={simple24 ? '2' : '1.4'}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden={title ? undefined : true}
        style={{ flex: 'none' }}
      >
        {title ? <title>{title}</title> : null}
        {simple}
      </svg>
    );
  }
  // 占位：带名字缩写的圆角方框
  return (
    <svg
      className={`icon icon-${name} icon-placeholder${className ? ' ' + className : ''}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      aria-hidden={title ? undefined : true}
      style={{ flex: 'none' }}
    >
      {title ? <title>{title}</title> : null}
      <rect x="1.5" y="1.5" width="13" height="13" rx="3" fill="none" stroke="currentColor" strokeOpacity=".55" />
      <text x="8" y="10.5" textAnchor="middle" fontSize="6" fill="currentColor" fillOpacity=".8" fontFamily="sans-serif">
        {name.slice(0, 2)}
      </text>
    </svg>
  );
});

const escAttr = (v: unknown) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const svgAttrName = (k: string) =>
  k === 'className' ? 'class' : k === 'viewBox' ? 'viewBox' : k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

function serializeSvgNode(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  if (Array.isArray(node)) return node.map(serializeSvgNode).join('');
  if (!isValidElement(node)) return '';
  const props = node.props as Record<string, unknown>;
  if (node.type === Fragment) return serializeSvgNode(props.children as ReactNode);
  if (typeof node.type !== 'string') return '';
  let attrs = '';
  for (const [k, v] of Object.entries(props)) {
    if (k === 'children' || v == null || v === false) continue;
    attrs += ` ${svgAttrName(k)}="${escAttr(v)}"`;
  }
  const inner = serializeSvgNode(props.children as ReactNode);
  return inner ? `<${node.type}${attrs}>${inner}</${node.type}>` : `<${node.type}${attrs}/>`;
}

/** 将静态图标序列化为 SVG 标记（供 contenteditable 标签等非 React DOM 使用，避免引入 react-dom/server） */
export function renderIconMarkup(name: IconName, size = 16): string {
  if (hasDesign(name)) {
    const html = designIcon(name, { size });
    return `<span class="icon icon-${escAttr(name)}" style="display:inline-flex;width:${size}px;height:${size}px;flex:none" aria-hidden="true">${html}</span>`;
  }
  const simple = SIMPLE[name];
  if (simple) {
    return `<svg class="icon icon-${escAttr(name)}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex:none">${serializeSvgNode(simple)}</svg>`;
  }
  return `<svg class="icon icon-${escAttr(name)} icon-placeholder" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true" style="flex:none"><rect x="1.5" y="1.5" width="13" height="13" rx="3" fill="none" stroke="currentColor" stroke-opacity=".55"/><text x="8" y="10.5" text-anchor="middle" font-size="6" fill="currentColor" fill-opacity=".8" font-family="sans-serif">${escAttr(name.slice(0, 2))}</text></svg>`;
}
