// 工具包管理包定义（cosyee:toolkit）：find-docs 子 skill、rtk / context7 工具与依赖。
import { shq } from '../browser/skill.js';
import { nodeDep } from '../pack/deps/runtime.js';
import { rtkDep } from '../pack/deps/tools.js';
import type { PackDef } from '../pack/manager.js';

const LOGIN_HINT = '需要登录时请用户在本机组件面板里登录';

/** 改写 find-docs 上游文档：统一改用托管 CLI、去掉全局安装说明、禁止模型自行执行登录 */
export function transformFindDocs(_relPath: string, text: string, ctx: { cli: string }): string {
  let out = text.replace(/\r\n/g, '\n');

  // 1. 删掉讲全局安装 ctx7 的段落（含紧跟的代码块）
  out = out.replace(
    /\n*Optionally install globally[^\n]*\n+```[^\n]*\n[^\n]*npm\s+install\s+-g\s+ctx7[^\n]*\n```\n*/gi,
    '\n\n',
  );
  out = out.replace(/\n*```[^\n]*\n[^\n]*npm\s+install\s+-g\s+ctx7[^\n]*\n```\n*/gi, '\n\n');

  // 2. 改写教模型执行 ctx7 login / 打开浏览器登录的段落与句子
  out = out.replace(
    /\n*#\s*Option\s*B:[^\n]*login[^\n]*\n(?:npx\s+)?ctx7(?:@latest)?\s+login[^\n]*\n```/gi,
    `\n\`\`\`\n\n${LOGIN_HINT}。`,
  );
  out = out.replace(
    /^([ \t]*(?:\d+\.\s+|[-*]\s+)?)[^\n]*\b(?:npx\s+)?ctx7(?:@latest)?\s+login\b[^\n]*$/gim,
    `$1${LOGIN_HINT}`,
  );

  // 3. 把 npx ctx7@latest / npx ctx7 改写成托管 CLI 调用
  const runCmd = `${shq(ctx.cli)} run -- ctx7`;
  out = out.replace(/\bnpx\s+ctx7(?:@latest)?\b/g, () => runCmd);

  return out;
}

export const toolkitPack: PackDef = {
  id: 'toolkit',
  name: '工具包',
  skills: [
    {
      id: 'find-docs',
      name: '文档检索',
      repo: 'upstash/context7',
      ref: 'master',
      dir: 'skills/find-docs',
      npm: ['ctx7'],
      rev: 1,
      transform: transformFindDocs,
    },
  ],
  deps: [nodeDep, rtkDep],
  baseDeps: ['rtk'],
  // rtk 的 hook 由会话经 SDK 注册，不提示去装全局 hook
  env: () => ({ RTK_SUPPRESS_HOOK_WARNING: '1' }),
  commands: {
    ctx7: { npm: ['ctx7'] },
  },
  tools: [
    {
      id: 'rtk',
      name: '命令输出压缩',
      deps: ['rtk'],
      defaultEnabled: true,
      commands: ['rtk'],
    },
    {
      id: 'context7',
      name: '文档检索',
      npm: ['ctx7'],
      defaultEnabled: true,
      commands: ['ctx7'],
    },
    {
      id: 'caveman',
      name: '回复精简',
      defaultEnabled: false,
      levels: {
        options: [
          { id: 'lite', name: '精简' },
          { id: 'full', name: '极简' },
        ],
        default: 'lite',
      },
    },
  ],
};
