// Codex 委派共用的账号类型与停用功能清单。

// 提示词挪到了 prompts.ts；这里保留再导出给还在从本文件 import 的调用方

// ───────────── 账号来源 ─────────────

export interface CodexAccountRef {
  id: string;
  generation?: number;
  /** CODEX_HOME 目录；null = 沿用宿主环境（委派账号都带独立目录，含默认账号） */
  dir: string | null;
  label?: string;
}

/** 组件 / 账号模块需要实现的最小接口 */
export interface CodexAccountSource {
  /** 当前活跃账号 */
  active(): CodexAccountRef;
  /** 按 id 取账号（续接会话 / 委派路线用）；账号已移除返回 null */
  accountFor(id: string): CodexAccountRef | null;
  /** 当前活跃账号是否已登录：false = 明确未登录；true = 已登录；'unknown' = 未知 / 探测中 */
  activeLoggedIn(): boolean | 'unknown';
  /** 指定账号是否已登录（不起进程不联网）；账号不存在返回 null */
  loggedIn?(id: string): boolean | 'unknown' | null;
}

// ───────────── 进程 ─────────────

/**
 * 委派进程关掉的 Codex 功能：
 * - computer_use：操作用户桌面；委派是免审批 + 完全访问，不能让它接管键鼠。
 * - 下级代理：委派本身就是子代理，再派下级的话工具步骤全在下级线程里，界面看不到、额度和时长也不可控。
 *   v1（features.multi_agent）关开关即可；v2 由模型目录的 multi_agent_version 强制开启，features.multi_agent_v2=false 关不掉，
 *   同时用 agents.enabled=false 关闭原生多代理工具、features.multi_agent_v2.disable_native_tools=true 隐藏 v2 工具，
 *   并把每个会话的线程上限压到 1（只剩根线程），spawn_agent 会直接返回 "agent thread limit reached"。
 *   0.179.0 离线 prompt-input 实测 v1/v2 模型均不再出现 spawn_agent 等原生工具；用户配置里 multi_agent_v2
 *   写成布尔或表都能被这条覆盖（离线假模型实测）。旧版必须按版本分层（见 codexNativeSubagentArgs）：
 *   0.144.x 把 agents.enabled=false 解析成角色表项（AgentRoleToml）导致启动失败，且无法隐藏原生子代理工具，
 *   因此最低支持版本提升到 0.145.0（创建会话前直接拒绝并提示升级）；0.145.0–0.162.x 支持 agents.enabled=false，
 *   但不支持 disable_native_tools；disable_native_tools 从 0.163.0 起支持（离线旧版实测 + 源码标签核对）。
 * - 其余是委派用不上、只会撑大首请求的内容：整块 skill 清单与自带 skill（委派只用主代理传入的），
 *   以及目标、休眠、插件、应用、工具推荐、生图、浏览器这些功能的工具。
 * - 向用户提问：request_user_input / request_user_input_async 由 tools.experimental_request_user_input.enabled（默认开）控制，
 *   与 features 无关，关掉后两者都不再注册；委派没人回答提问。send_message_to_user_async 由模型目录的
 *   experimental_supported_tools 强制加入，只能整体替换模型目录才能去掉，代价太大，保留。
 * 原生自动压缩只作兜底（宿主在 19 万主动压缩，见 compact.ts），不再在进程级写死 19 万：
 * 按线程模型窗口在 thread/start、thread/resume 的 config 里设 nativeCompactTokens(window)（约窗口 90%），
 * 窗口未知时不设（Codex 默认约 90% 窗口）。
 */
export const CODEX_DELEGATE_DISABLED_FEATURES = [
  'computer_use',
  'multi_agent',
  'goals',
  'sleep_tool',
  'plugins',
  'apps',
  'tool_suggest',
  'image_generation',
  'browser_use',
] as const;
