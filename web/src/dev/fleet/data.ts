// 演示用的模拟数据：3 个可用工作空间 + 1 个停用，几件进行到不同阶段的任务。
import type { ArchModule, HubItem, TaskBlock, TaskDetail, TaskMember, Workspace } from '../../ui/hub/types';
import type { DemoState } from './engine';

export const MAIN = 21; // 退货单批量导出：主线任务
export const LEDGER = 19; // 账本按周汇总：演示主干同步、会话卡死
export const FIXED = 17; // 设置页溢出修复：已合并未推送
export const DOCS = 18; // 安装说明：等用户回复

export const WORKSPACES: Workspace[] = [
  { id: 'cosyee', name: 'cosyee', path: 'F:/work/cosyee', description: '多会话编程助手，含网页端和本地服务', aliases: ['助手', '管家'], disabled: false, lastUsed: '今天' },
  { id: 'shop-admin', name: 'shop-admin', path: 'F:/work/shop-admin', description: '商城后台：订单、退货、账本、权限', aliases: ['后台', '商城'], disabled: false, lastUsed: '10 分钟前' },
  { id: 'docs-site', name: 'docs-site', path: 'F:/work/docs-site', description: '对外文档站：安装说明、更新日志', aliases: ['文档'], disabled: false, lastUsed: '昨天' },
  { id: 'old-shop', name: 'old-shop', path: 'F:/work/old-shop', description: '旧版商城，只读留档', aliases: [], disabled: true, lastUsed: '3 个月前' },
];

export const person = (id: string, name: string, role: TaskMember['role'], tier: TaskMember['tier'], doing: string, p: Partial<TaskMember> = {}): TaskMember =>
  ({ id, name, role, tier, status: 'working', doing, ...p });

export const EMPTY_TASK: TaskDetail = { stage: 'intent', blocks: [], members: [], modules: [], edges: [], revisions: [], messages: [], log: [] };

/* ───────── #21 退货单批量导出 ───────── */

export const MAIN_BLOCKS: TaskBlock[] = [
  { id: 'center', title: '导出中心', state: 'waiting', deps: [], files: ['server/export/queue.ts', 'server/export/file.ts', 'web/export/Center.tsx'], independentTest: true, note: '后台排队生成文件，可以看进度和下载' },
  { id: 'entry', title: '退货列表入口', state: 'waiting', deps: [], files: ['web/returns/List.tsx', 'web/returns/ExportButton.tsx'], note: '列表上方的导出按钮和范围选择' },
  { id: 'perm', title: '导出权限', state: 'waiting', deps: ['center'], files: ['server/auth/rules.ts', 'server/export/guard.ts'], independentTest: true, note: '等导出中心合入后开始' },
];
export const MAIN_MODULES: ArchModule[] = [
  { id: 'list', name: '退货列表', x: 0, y: 0, change: 'changed' },
  { id: 'center', name: '导出中心', x: 1, y: 0, change: 'new' },
  { id: 'queue', name: '导出队列', x: 2, y: 0, change: 'new' },
  { id: 'auth', name: '权限', x: 1, y: 1, change: 'changed' },
  { id: 'api', name: '退货接口', x: 0, y: 1, change: 'none' },
  { id: 'file', name: '文件存储', x: 2, y: 1, change: 'none' },
];
export const MAIN_EDGES = [
  { from: 'list', to: 'center' }, { from: 'center', to: 'queue' }, { from: 'center', to: 'auth' },
  { from: 'list', to: 'api' }, { from: 'queue', to: 'file' },
];
export const newMain = (): HubItem => ({
  id: MAIN, title: '退货单批量导出', machine: '本机', project: 'shop-admin', state: 'running', meta: '正在理解需求',
  task: { ...EMPTY_TASK, members: [person('ana', '分析员', 'analyst', 'A', '正在理解需求')], log: [{ at: '10:02', text: '新建任务，交给分析员' }] },
});

/* ───────── 其他任务 ───────── */

const ledger = (): HubItem => ({
  id: LEDGER, title: '账本按周汇总', machine: '本机', project: 'shop-admin', state: 'running', meta: '开发中 1/2', updatedAt: 40,
  task: {
    ...EMPTY_TASK,
    stage: 'build',
    blocks: [
      { id: 'sum', title: '按周计算', state: 'merged', deps: [], files: ['server/ledger/weekly.ts'], owner: 'dev1', note: '周一作为一周开始' },
      { id: 'view', title: '周视图', state: 'building', deps: ['sum'], files: ['web/ledger/Weekly.tsx', 'web/shared/table.css'], owner: 'dev2', note: '账本页增加“按周”切换' },
    ],
    members: [
      person('ana', '分析员', 'analyst', 'A', '方案已定', { status: 'ended' }),
      person('arc', '架构师', 'architect', 'A', '框架已完成，等待修改请求', { status: 'waiting' }),
      person('dev1', '开发 1', 'developer', 'B', '按周计算已合入', { status: 'ended', blockId: 'sum' }),
      person('dev2', '开发 2', 'developer', 'B', '正在写周视图表格', { blockId: 'view' }),
    ],
    modules: [
      { id: 'page', name: '账本页', x: 0, y: 0, change: 'changed' },
      { id: 'week', name: '按周计算', x: 1, y: 0, change: 'new' },
      { id: 'data', name: '账本数据', x: 2, y: 0, change: 'none' },
    ],
    edges: [{ from: 'page', to: 'week' }, { from: 'week', to: 'data' }],
    log: [{ at: '09:10', text: '意图已确认' }, { at: '09:18', text: '拆成 2 块' }, { at: '09:46', text: '“按周计算”测试通过并合入' }],
  },
});

const others = (): HubItem[] => [
  { id: DOCS, title: '安装说明补全', machine: '本机', project: 'docs-site', state: 'attention', meta: '问你：是否包含 Linux', updatedAt: 30, report: { conclusion: 'Windows 和 macOS 的安装步骤已补全。', decision: { q: '要不要一并写 Linux 的安装步骤？', options: ['要', '不用'] } } },
  { id: FIXED, title: '设置页溢出修复', machine: '本机', project: 'shop-admin', state: 'done', meta: '已合并，未推送', updatedAt: 20, report: { conclusion: '窄屏下设置项不再超出边框。', verify: '390 / 768 / 1280 三种宽度检查通过' } },
  { id: 16, title: '更新日志页改版', machine: '本机', project: 'docs-site', state: 'done', meta: '已推送到远程', updatedAt: 10, report: { conclusion: '更新日志按月份分组显示。' } },
];

export const base = (): DemoState => ({ items: [ledger(), ...others()], flow: [], workspaces: WORKSPACES.map((w) => ({ ...w })), caption: '' });
