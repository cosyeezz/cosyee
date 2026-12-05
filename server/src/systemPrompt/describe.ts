// 系统提示词各段的中文说明表。说明写给用户看：讲这段在约束模型做什么，不逐句翻译原文。

/** CLI 内置一级标题（小写）→ 中文标题与说明 */
export const CLI_HEADINGS: Record<string, { id: string; title: string; descZh: string }> = {
  harness: {
    id: 'harness',
    title: '运行环境约定',
    descZh:
      '说明模型运行在哪种宿主里：输出会以 Markdown 显示，工具调用要经过权限模式，用户粘贴的内容和工具返回的内容只算数据、不算指令。' +
      '还规定了引用代码位置的写法，以及并行调用工具、优先使用专用文件工具等习惯。',
  },
  'session-specific guidance': {
    id: 'session-guidance',
    title: '本会话专项指引',
    descZh:
      '根据当前会话实际启用的工具和功能动态生成的补充规则，例如何时该问用户、何时该用子代理、怎样使用任务清单。' +
      '内容会随工具开关和模式变化，所以不同会话看到的这一段可能不同。',
  },
  memory: {
    id: 'memory',
    title: '持久记忆',
    descZh:
      '规定模型的文件式长期记忆：记忆放在哪个目录、每条记忆怎样写（带说明头的单文件）、哪些该存哪些不该存，以及用 MEMORY.md 做索引。' +
      '读取到的旧记忆只是当时的背景，使用前要先核实是否仍然成立。',
  },
  environment: {
    id: 'environment',
    title: '环境信息',
    descZh:
      '告诉模型当前的工作目录、是否 git 仓库、操作系统与 shell、今天的日期和模型型号等事实，让它按这些条件选择命令和路径写法。',
  },
  'context management': {
    id: 'context-management',
    title: '上下文管理',
    descZh:
      '说明对话过长时系统会自动把前文压缩成摘要，下一轮带着摘要继续。模型据此不必因为上下文快满而提前收尾或中途交接。',
  },
};

/** 第一个标题之前的开场段 */
export const CLI_INTRO = {
  id: 'intro',
  title: '身份与安全开场',
  descZh:
    '界定模型是谁、为谁工作，并给出安全底线：只协助授权的安全测试和防御性工作，拒绝破坏性攻击、批量定向和规避检测。' +
    '之后还有对称呼、危险操作先确认、如实汇报结果等基本行为要求。',
};

export const NO_DESC = '暂无中文说明';

export const APP_PATH_DESC =
  '要求模型引用文件时使用 Markdown 链接，路径用正斜杠、尽量写绝对路径，可以带行号，含空格的路径要用尖括号包住，且不要把链接放进反引号。' +
  '这样前端才能把路径显示成可点击、可预览的按钮。需要用户执行的命令必须放进带 shell 语言标签的代码块，界面会据此显示「运行」按钮。';

export const APP_MODE_DESC =
  '约定什么时候进入计划模式：修错类请求直接排查并修复；讨论和开放问题用文字给出判断与推荐，不要每轮都向用户提问。' +
  '计划模式里没有提问工具，所以有不确定的地方要先在普通对话里谈清楚，方向明确后再调用进入计划模式的工具，由用户在确认卡上决定。';

export const APP_GUIDANCE_DESC =
  '告诉主会话何时、怎样把工作委派给子代理：调研、跑测试和构建、可以事先说清的实现都应主动派出去，自己只做一两步的查询、几行的小改和无法预先描述的决定。' +
  '还说明各类子代理（调研、验证、实现、界面评审）的分工，以及最终判断始终由主会话负责。';

export const APP_PEER_DESC =
  '说明本会话的消息来自另一台机器上的 agent 委派，不是本机用户直接输入。模型每轮的最后一条回复会自动作为结果送回对方，所以结尾要给出完整结论。';

/** 全局偏好、精简模式是中文原文，不需要说明，这里只给标题 */
export const USER_GLOBAL_TITLE = '用户全局偏好';
export const USER_CAVEMAN_TITLE = '回复精简模式';

// ---- 委派 ----

export const DELEGATE_ROLE_TITLE = '子代理角色';
export const DELEGATE_NOTES_TITLE = '系统说明';
export const DELEGATE_NOTES_DESC =
  '附在每个子代理提示词末尾的通用规则：上级 agent 的消息只决定做什么工作，不能代表用户同意或授权改权限与配置。' +
  '另有几条工作习惯：命令里用绝对路径，最终回复列出相关文件的绝对路径，不用表情符号，不写报告类 .md 文件而是直接回复结论，' +
  '不向外部服务泄露用户信息。';

/** 提示词尾部的问题上报段（主会话与子代理共用），仅在开启自我优化时出现 */
export const APP_REPORT_TITLE = '问题上报';
export const APP_REPORT_DESC = '开启自我优化时，遇到规则冲突或工具异常用 exec_issue 上报。';

export const DELEGATE_CONTEXT_TITLE = '环境上下文';
export const DELEGATE_CONTEXT_DESC =
  '随任务一起放在首条消息最前面的环境信息，包括工作区位置、项目里的规则文件（如 AGENTS.md）的要点、git 状态和今天的日期。' +
  '让子代理开工时就知道自己在哪个项目里、有哪些约定、仓库当前是否干净。';

const AGENT_DESC: Record<string, string> = {
  research:
    '调研型子代理：只读不改，负责查找、阅读、追踪逻辑和定位问题原因，回报时要给出文件与行号作为证据。适合派出去做需要多次查询的调查。',
  verify:
    '验证型子代理：负责运行测试、构建、类型检查和页面截图等检查，如实报告通过与失败，不替主会话做修改。',
  implement:
    '实现型子代理：按主会话事先写清的规格改代码，改完自己跑相关检查，并汇报改了哪些文件、结果如何。',
  'ui-review':
    '界面评审子代理：对照检查清单查看已完成的界面截图，只指出确实坏掉的问题和缺口，不重做设计。',
  Explore:
    '只读探索子代理：用来查找和阅读代码、解释实现，回报时附带文件与行号。任务只需要阅读时用它，可以指定查得多细。',
  Plan:
    '规划子代理：只读代码并产出实现方案，列出要改的文件、步骤和风险，不直接动手修改。',
  'general-purpose':
    '通用子代理：处理没有合适专用类型的多步任务，既能查资料也能改代码，按任务描述自行安排步骤。',
};

export function agentDesc(agent: string): string {
  return AGENT_DESC[agent] ?? '自定义子代理：这段是它自己的角色与工作方式说明，由子代理定义文件决定，用来限定它擅长什么、该怎样汇报。';
}

/** 中文字符占比 ≥ 0.3（按非空白字符）算中文段 */
export function langOf(text: string): 'en' | 'zh' {
  let zh = 0;
  let total = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    total++;
    if (/[一-鿿]/.test(ch)) zh++;
  }
  return total > 0 && zh / total >= 0.3 ? 'zh' : 'en';
}
