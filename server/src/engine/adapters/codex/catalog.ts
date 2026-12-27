import type { StaticToolMeta } from '../declarations.js';

/** codex 0.177.4 静态原生工具目录 */
const CODEX_NATIVE_META: Record<string, StaticToolMeta> = {
  exec_command: { description: '在交互式终端会话中执行命令', source: 'native' },
  write_stdin: { description: '向正在运行的终端会话写入输入或轮询输出', source: 'native' },
  apply_patch: { description: '以补丁格式批量新增、修改或删除文件', source: 'native' },
  web_search: { description: '联网检索实时信息与文档', source: 'native' },
  view_image: { description: '查看并解析本地图片文件', source: 'native' },
};

export const codexCatalog = {
  meta: CODEX_NATIVE_META,
  visible: (model?: string) => typeof model === 'string' && /gpt-5\.5/i.test(model)
    ? ['exec_command', 'write_stdin', 'apply_patch', 'web_search', 'view_image']
    : ['exec_command', 'write_stdin', 'web_search', 'view_image'],
  // 资源清单没有模型，只补候选，实际可见性由 inventory 决定。
  candidates: ['apply_patch'],
  bridgeLoad(name: string, bridge: boolean, state: { codexMcp?: 'resident' | 'deferred' }) {
    return bridge || name.startsWith('mcp__') ? state.codexMcp ?? 'unknown' : 'unknown';
  },
} as const;
