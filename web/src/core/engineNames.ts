import type { MainEngineId } from '@cosyee/shared';

/** 主代理类型的完整名称 */
export const ENGINE_NAME: Record<MainEngineId, string> = {
  claude: 'Claude', agy: 'Agy', codex: 'Codex', pi: 'Pi',
  codebuddy: 'CodeBuddy', dsh: 'DeepSeek Harness', kirocli: 'Kiro CLI',
};
