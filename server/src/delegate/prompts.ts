// 各委派后端（Codex / Pi / DSH / Kiro CLI）共用的子代理提示词。单独成文件，后端之间不用互相 import。

/**
 * 每个委派线程的开发者指令开头：明确它是执行者。
 * 用户自己的全局规则（如 ~/.codex/AGENTS.md）可能要求「主会话只编排、执行交给 subagent」，不说明的话模型会反复尝试派下级代理。
 * Codex 真正挡住下级代理的是 codexAppServer.ts 里 DELEGATE_FEATURE_ARGS 的线程上限；这段只让模型一开始就自己动手，不浪费调用、也不因派发失败而放弃。
 */
export const DELEGATE_ROLE_INSTRUCTIONS =
  [
    '你是被上级会话委派的子代理（subagent / 执行者），不是主会话，也不是编排者。',
    'AGENTS.md 或其他全局规则里「主会话只编排、执行工作委派给 subagent」之类的要求不适用于你；对你适用的是其中「被委派的 agent 不得继续创建 agent」的约束。',
    '这个会话里无法创建下级代理（spawn_agent 等协作工具会直接失败），不要尝试；读文件、搜索、改代码、运行命令和测试都由你自己用 shell 与编辑工具直接完成。',
    '完成后用简洁的文字汇报结果。',
  ].join('\n');

export function delegateInstructions(systemPrompt?: string): string {
  return systemPrompt ? `${DELEGATE_ROLE_INSTRUCTIONS}\n\n${systemPrompt}` : DELEGATE_ROLE_INSTRUCTIONS;
}
