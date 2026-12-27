import type { StaticToolMeta } from '../declarations.js';

/** agy 1.5.30 静态原生与固定内置工具目录 */
const AGY_NATIVE_META: Record<string, StaticToolMeta> = {
  read_file: { description: '读取工作区文件内容（支持按行号范围读取）', source: 'native' },
  write_file: { description: '创建新文件或覆写已有文件内容', source: 'native' },
  edit_file: { description: '在已有文件中精确查找并替换片段', source: 'native' },
  run_command: { description: '在工作区终端执行命令', source: 'native' },
  manage_task: { description: '查看、交互或终止后台命令任务', source: 'native' },
  search_web: { description: '联网搜索最新资料与网页摘要', source: 'native' },
  // 兼容别名
  view_file: { description: '读取工作区文件内容（兼容名）', source: 'native' },
  write_to_file: { description: '写入工作区文件内容（兼容名）', source: 'native' },
  replace_file_content: { description: '局部替换文件内容（兼容名）', source: 'native' },
  multi_replace_file_content: { description: '多处局部替换文件内容（兼容名）', source: 'native' },
  grep_search: { description: '在工作区按文本或正则检索内容', source: 'native' },
  find_by_name: { description: '按文件名模式查找工作区文件', source: 'native' },
  // CLI 闭源固定内置
  ask_question: { description: 'Antigravity CLI 内置多选问答交互', source: 'builtin' },
  update_steps: { description: 'Antigravity CLI 内置任务步骤进度清单', source: 'builtin' },
  schedule: { description: 'Antigravity CLI 内置定时或延时触发调度', source: 'builtin' },
  list_resources: { description: '列出已连接 MCP 服务器暴露的资源', source: 'builtin' },
  read_resource: { description: '读取指定 MCP 服务器的资源内容', source: 'builtin' },
  generate_image: { description: '调用内置图像能力生成或编辑图片', source: 'builtin' },
  call_mcp_tool: { description: '直接调用已接入的 MCP 工具', source: 'builtin' },
  // 宿主永久封禁原生工具
  invoke_subagent: { description: 'CLI 原生子代理启动（由 Cosyee 委派接管，已封禁）', source: 'native' },
  define_subagent: { description: 'CLI 原生子代理定义（由 Cosyee 委派接管，已封禁）', source: 'native' },
  manage_subagents: { description: 'CLI 原生子代理管理（由 Cosyee 委派接管，已封禁）', source: 'native' },
  send_message: { description: 'CLI 原生代理间消息（由 Cosyee 委派接管，已封禁）', source: 'native' },
  swarm: { description: 'CLI 原生多代理协作（由 Cosyee 委派接管，已封禁）', source: 'native' },
  run_workflow: { description: 'CLI 原生工作流编排（由 Cosyee 委派接管，已封禁）', source: 'native' },
  enter_plan_mode: { description: 'CLI 原生计划模式入口（由 Cosyee 计划模式接管，已封禁）', source: 'native' },
  exit_plan_mode: { description: 'CLI 原生计划模式退出（由 Cosyee 计划模式接管，已封禁）', source: 'native' },
  submit_plan: { description: 'CLI 原生计划提交（由 Cosyee 计划模式接管，已封禁）', source: 'native' },
};

const AGY_STATIC_VISIBLE: readonly string[] = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'manage_task',
  'search_web',
  'ask_question',
  'update_steps',
  'schedule',
  'list_resources',
  'read_resource',
];

export const agyCatalog = {
  meta: AGY_NATIVE_META,
  visible: () => [...AGY_STATIC_VISIBLE],
  resident: AGY_STATIC_VISIBLE,
};

export const agyPrompt = {
  prefix: 'mcp_cosyee_',
  planByPermission: true,
  agentRestriction: '不要使用原生子代理，invoke_subagent 和 define_subagent 会被拒绝。委派请用 mcp_cosyee_delegate。',
  delegatePreview: (text: string) => ({
    id: 'sub:backend', title: '后端前置（Antigravity）', text,
    source: { kind: 'backend', ref: 'server/src/accounts/agy-prompt.ts:AGY_DELEGATE_SYSTEM_PROMPT' },
    condition: 'Antigravity 后端', editable: 'backend',
  } as const),
};
