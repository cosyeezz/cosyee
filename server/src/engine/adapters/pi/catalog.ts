import type { StaticToolMeta } from '../declarations.js';

/** pi 1.10.0 静态原生工具目录 */
const PI_NATIVE_META: Record<string, StaticToolMeta> = {
  tool_search: { description: '按需查找并加载工具定义', source: 'native' },
  read: { description: '读取文本或图片文件内容', source: 'native' },
  write: { description: '创建或覆写文件内容', source: 'native' },
  edit: { description: '精确替换文件中的指定文本片段', source: 'native' },
  bash: { description: '在 Bash 终端中执行命令', source: 'native' },
  powershell: { description: '在 PowerShell 终端中执行命令', source: 'native' },
  grep: { description: '按正则表达式检索文件内容', source: 'native' },
  find: { description: '按通配模式查找目录中的文件', source: 'native' },
  ls: { description: '列出指定目录下的文件与子目录', source: 'native' },
};

const PI_STATIC_VISIBLE: readonly string[] = [
  'read',
  'write',
  'edit',
  'bash',
  'powershell',
  'grep',
  'find',
  'ls',
];

export const piCatalog = {
  meta: PI_NATIVE_META,
  visible: () => [...PI_STATIC_VISIBLE],
};
