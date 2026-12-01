// 各委派后端（Codex / Pi / DSH / Kiro CLI）共用的子代理提示词。单独成文件，后端之间不用互相 import。
import { roleText } from './texts.js';

// 内置默认原文在 texts.ts；实际下发的内容用 delegateInstructions() / roleText() 读取
export { DELEGATE_ROLE_INSTRUCTIONS } from './texts.js';

export function delegateInstructions(systemPrompt?: string): string {
  const role = roleText();
  return systemPrompt ? `${role}\n\n${systemPrompt}` : role;
}
