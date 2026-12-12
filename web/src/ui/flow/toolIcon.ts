// 展开区的工具图标选择（纯函数，无 React 依赖，便于单测）。
import { isCosyeeTool } from '../../core/reducer/util';
import type { IconName } from '../icons/Icon';

const BY_NAME: Record<string, IconName> = {
  Bash: 'tool-bash',
  PowerShell: 'tool-bash',
  Cmd: 'tool-bash',
  Read: 'tool-read',
  NotebookRead: 'tool-read',
  Edit: 'tool-edit',
  Write: 'tool-edit',
  MultiEdit: 'tool-edit',
  NotebookEdit: 'tool-edit',
  Grep: 'tool-search',
  Glob: 'tool-search',
  ToolSearch: 'tool-search',
  WebFetch: 'tool-web',
  WebSearch: 'tool-web',
  // 子代理工具：新版叫 Agent，旧版叫 Task（注意它不是任务清单）
  Agent: 'tool-agent',
  Task: 'tool-agent',
  // 子代理的后续操作：继续发消息、列出、停止、读输出
  SendMessage: 'tool-agent',
  ListAgents: 'tool-agent',
  TaskStop: 'tool-agent',
  TaskOutput: 'tool-agent',
  TodoWrite: 'tool-todo',
  // 任务清单类：TaskCreate / TaskUpdate / TaskList / TaskGet
  TaskCreate: 'tool-todo',
  TaskUpdate: 'tool-todo',
  TaskList: 'tool-todo',
  TaskGet: 'tool-todo',
  // 加载 skill：书 + 星光
  Skill: 'tool-skill',
  // 交互：提问气泡、进出计划模式用清单、设定目标用旗帜
  AskUserQuestion: 'question',
  EnterPlanMode: 'mode-plan',
  ExitPlanMode: 'mode-plan',
  SetGoal: 'flag',
  // 文件与代码：列目录、代码智能
  LS: 'folder-open',
  LSP: 'code',
  // 后台命令：读输出仍是终端，结束用带叉的终端，监视用脉冲线，等待用沙漏
  BashOutput: 'tool-bash',
  KillShell: 'shell-kill',
  KillBash: 'shell-kill',
  Monitor: 'pulse',
  Sleep: 'hourglass',
  // 子代理与协作
  ListPeers: 'tool-agent',
  SubagentHandback: 'reply',
  Workflow: 'workflow',
  TeamCreate: 'users',
  TeamDelete: 'users',
  // skill / 命令 / 插件
  SlashCommand: 'skill-manual',
  ListSkills: 'tool-skill',
  SearchSkills: 'tool-skill',
  ListPlugins: 'plug',
  // MCP 资源与状态
  WaitForMcpServers: 'tool-mcp',
  McpTaskCheck: 'tool-mcp',
  ListMcpResourcesTool: 'tool-mcp',
  ReadMcpResourceTool: 'tool-mcp',
  ReadMcpResourceDirTool: 'tool-mcp',
  // 和你沟通
  SendUserMessage: 'message',
  Brief: 'message',
  SendUserFile: 'file-send',
  EndConversation: 'exit',
  SendFeedback: 'feedback',
  // 定时 / 唤醒 / 通知
  CronCreate: 'schedule',
  CronDelete: 'schedule',
  CronList: 'schedule',
  RemoteTrigger: 'schedule',
  ScheduleWakeup: 'alarm',
  PushNotification: 'bell',
  ReadNotifications: 'bell',
  FetchInboxMessage: 'inbox',
  // 工作区与云端项目
  EnterWorktree: 'branch',
  ExitWorktree: 'branch',
  Projects: 'cloud',
  SendToProjectContext: 'cloud',
  SendToProject: 'cloud-up',
  Artifact: 'artifact',
  ArtifactComments: 'message',
  ArtifactData: 'database',
  ClaudeDesign: 'palette',
  DesignSync: 'palette',
  // 审查 / 引导 / 设置
  ReportFindings: 'bug',
  OfferChromeSetup: 'globe',
  ShareOnboardingGuide: 'link',
  ShowOnboardingRolePicker: 'users',
  Config: 'settings',
};

/**
 * 工具名 → 图标名。出错（tool_result 带 is_error）时一律换成 tool-fail。
 * mcp__ 开头的是外部连接器的工具（Cosyee 自带工具除外）；TaskOutput / TaskStop 操作的是后台子代理 / 任务，归到子代理图标，不是清单。
 */
export function toolIconName(name: string, isError = false): IconName {
  if (isError) return 'tool-fail';
  // Cosyee 自带的委派工具：按子代理显示，不当外部连接器
  if (isCosyeeTool(name)) return 'tool-agent';
  if (name.startsWith('mcp__')) return 'tool-mcp';
  return Object.prototype.hasOwnProperty.call(BY_NAME, name) ? BY_NAME[name] : 'tool-generic';
}
