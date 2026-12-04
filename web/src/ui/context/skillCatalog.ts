// 已知 skill 的中文用途与推荐状态（按去掉插件前缀后的名字查）。
// 推荐依据：模型自动调用价值 vs 常驻上下文的 token 成本——
//   on  = 日常高频、让模型自己判断何时用；
//   manual = 偶尔用，需要时输入 /名字（不占上下文）；
//   off = 与当前工作流基本无关，连 / 菜单都不留。
import type { SkillMode } from '@cosyee/shared';

export interface SkillInfo {
  /** 一句话用途（中文） */
  purpose: string;
  /** 推荐状态 */
  mode: SkillMode;
  /** 推荐理由（中文） */
  reason: string;
}

const ON: SkillMode = 'on';
const MANUAL: SkillMode = 'user-invocable-only';
const OFF: SkillMode = 'off';

export const SKILL_CATALOG: Record<string, SkillInfo> = {
  // —— 前端 / 开发流程（建议常开）——
  offices: { purpose: '办公文档的读与写：PDF、Word、Excel、PPT 与扫描件 OCR（整合官方与社区文档技能，依赖按需自动安装）。', mode: ON, reason: '内置技能，碰到办公文件时自动使用；子技能不占上下文。' },
  toolkit: { purpose: '开发效率工具集：查库 / 框架最新文档、改完代码编译重启、Tailscale 直连、手机连接与投屏。', mode: ON, reason: '内置技能，问库的用法时自动查最新文档。' },
  video: { purpose: '理解本地视频与主流平台视频链接（抽帧网格图、字幕与语音转写、片段放大）。', mode: ON, reason: '内置技能，发视频文件或视频链接时自动使用。' },
  impeccable: { purpose: '设计、重做、评审、打磨前端界面与设计系统（DESIGN.md）。', mode: OFF, reason: '已由内置 ui-design 整合，内置开着时自动隐藏。' },
  verify: { purpose: '改完代码后实际运行程序，验证改动是否真的生效。', mode: ON, reason: '内置且几乎不占上下文，对质量有帮助。' },
  debug: { purpose: '开启调试日志，排查本次会话中 Claude Code 自身的问题。', mode: ON, reason: '内置且几乎不占上下文，出问题时模型可自行使用。' },

  // —— 协作 / 计划 ——
  'ax-supervise': { purpose: 'Axiom 项目的协调者 / 监工流程：派发执行者、盯进度、交接。', mode: MANUAL, reason: '只在 Axiom 项目里用，描述较长，需要时 /ax-supervise。' },
  schedule: { purpose: '创建、更新、运行定时的云端智能体（cron 例行任务）。', mode: OFF, reason: '依赖的云端定时工具在本应用已停用。' },
  loop: { purpose: '按间隔反复执行某个任务或命令（轮询、定时检查）。', mode: OFF, reason: '依赖的定时工具在本应用已停用。' },
  batch: { purpose: '把大改动拆成多个并行子任务批量完成。', mode: OFF, reason: '与委派重复，也不适合单人本地开发。' },
  run: { purpose: '运行当前项目 / 脚本并查看输出。', mode: MANUAL, reason: '模型本来就会用终端运行，手动调用足够。' },

  // —— 代码质量 ——
  'code-review': { purpose: '审查当前分支或 PR 的改动，找出缺陷。', mode: MANUAL, reason: '要审查时再 /code-review，不必常驻。' },
  simplify: { purpose: '复查刚改的代码，清理重复、提升可读性与效率。', mode: MANUAL, reason: '改完想收尾时手动调用。' },
  'security-review': { purpose: '对当前改动做安全审查。', mode: MANUAL, reason: '偶尔用，手动调用。' },
  init: { purpose: '分析项目并生成 CLAUDE.md 项目说明。', mode: MANUAL, reason: '一个项目通常只用一次。' },

  // —— 配置 / 扩展 ——
  'update-config': { purpose: '修改 Claude Code 的 settings.json（权限、钩子、环境变量等）。', mode: OFF, reason: '直接改 settings.json，会和应用托管的配置冲突。' },
  'fewer-permission-prompts': { purpose: '扫描历史会话，生成权限白名单以减少确认弹窗。', mode: OFF, reason: '和应用自己的授权机制叠加。' },
  'keybindings-help': { purpose: '自定义键盘快捷键（keybindings.json）。', mode: OFF, reason: '只对终端版有效，本应用界面不读 keybindings.json。' },
  'claude-api': { purpose: '用 Claude API / Anthropic SDK 构建、调试、优化应用。', mode: MANUAL, reason: '只在开发 AI 应用时用，描述较长。' },
  'plugin-authoring': { purpose: '编写与调试 Claude Code 插件。', mode: OFF, reason: '写的是终端 / 桌面版界面插件，本应用显示不了。' },
  'workflow-authoring': { purpose: '编写工作流脚本（workflow）。', mode: OFF, reason: '本应用没有 Workflow 工具，编排走委派。' },
  'claude-approvals': { purpose: '配置 Claude Approvals 的审批策略与自定义分类器。', mode: OFF, reason: '需要 GitHub 团队 / 企业版的 Approvals App，本应用已自动关闭。' },
  'artifact-emulator': { purpose: '在 Artifact 查看器里预览并截图检查自己做的 Artifact。', mode: OFF, reason: '只能在 Anthropic 云端运行，本应用已自动关闭。' },
  'send-to-project': { purpose: '把内容发送到另一个项目的会话。', mode: OFF, reason: '依赖的跨项目发送工具在本应用已停用。' },
  'skill-creator': { purpose: '创建、修改、评测并优化 skill（官方维护）。', mode: MANUAL, reason: '描述和正文都很大，需要做 skill 时 /skill-creator。' },
  'run-skill-generator': { purpose: '为项目生成「如何运行 / 构建」类 skill。', mode: OFF, reason: '假设运行在 Linux 容器里，还会往仓库写文件并提交。' },
  doctor: { purpose: '诊断 Claude Code 安装与配置问题。', mode: OFF, reason: '会改由应用托管的 Claude 配置文件。' },
  design: { purpose: '内置的设计辅助（界面方案与评审）。', mode: OFF, reason: '只用于 claude.ai Artifact，本应用没有该界面。' },
  'design-sync': { purpose: '把设计稿与代码同步。', mode: OFF, reason: '依赖的设计同步工具已停用。' },
  dataviz: { purpose: '生成数据可视化图表。', mode: MANUAL, reason: '需要画图时手动调用。' },

  // —— 文档 / 文件格式 ——
  pdf: { purpose: '读取、合并、拆分、填写、创建 PDF，含 OCR。', mode: MANUAL, reason: '碰到 PDF 才用，手动调用。' },
  xlsx: { purpose: '读取、编辑、创建 Excel / CSV 表格。', mode: MANUAL, reason: '偶尔处理表格，手动调用。' },
  docx: { purpose: '读取、编辑、创建 Word 文档。', mode: OFF, reason: '开发场景基本用不到。' },
  pptx: { purpose: '读取、编辑、创建 PowerPoint 演示文稿。', mode: OFF, reason: '开发场景基本用不到。' },
  docs: { purpose: '在 Claude 内创建可分享、可评论的在线文档。', mode: OFF, reason: '本应用用不了，已自动关闭。' },
  'google-workspace': { purpose: '创建或修改 Google 文档 / 表格 / 幻灯片。', mode: OFF, reason: '本应用用不了，已自动关闭。' },

  // —— 浏览器 / 桌面控制 ——
  'built-in-browser': { purpose: '使用 Claude 桌面端内置浏览器窗格的操作说明。', mode: OFF, reason: '本应用用不了，已自动关闭。' },
  'chrome-browser': { purpose: '使用 Claude in Chrome 扩展操作真实 Chrome 的说明。', mode: OFF, reason: '本应用用不了，已自动关闭。' },
  'computer-use': { purpose: '截图并控制本机桌面应用（点击、输入、滚动）。', mode: OFF, reason: '本应用用不了，已自动关闭。' },

  // —— 其他 ——
  'deep-research': { purpose: '多来源深度调研并生成综合报告（需要子智能体）。', mode: MANUAL, reason: '需要时手动调用，调研较耗 token。' },
  morning: { purpose: '生成「晨报」HTML 摘要，或设为每个工作日的定时任务。', mode: OFF, reason: '本应用用不了，已自动关闭。' },
  'import-memory': { purpose: '把其他 AI 助手导出的记忆导入 Claude。', mode: OFF, reason: '本应用用不了，已自动关闭。' },
  'setup-writing-style': { purpose: '从你写过的内容学习文风，生成个人写作风格 skill。', mode: OFF, reason: '本应用用不了，已自动关闭。' },
};

/** 去掉插件前缀：anthropic-skills:pdf -> pdf */
export const skillBaseName = (name: string): string => name.slice(name.lastIndexOf(':') + 1);

export const skillInfo = (name: string): SkillInfo | undefined => SKILL_CATALOG[skillBaseName(name)];
