#!/usr/bin/env node
// 生成内置 skill 骨架（零依赖）：只新建、不覆盖；登记表不自动改，最后打印待办清单。
// 用法: node scaffold.mjs <name> <dir> [--manual] [--scripts] [--cmd <短名>] [--root <仓库根>]
//   <name>    skill 短名（kebab-case），全名为 <插件前缀>:<name>
//   <dir>     server/src 下的目录名（camelCase）
//   --manual  默认仅手动（user-invocable-only）
//   --scripts 带零依赖 Node 脚本：生成 sh 包装 bin/<插件前缀>-<cmd>，SKILL.md 里用 <CMD 大写> 占位符调用
//   --cmd     包装命令短名与入口脚本名（默认同 <name>），入口为 assets/scripts/<cmd>.mjs
import fs from 'node:fs';
import path from 'node:path';

function fail(msg) {
  process.stderr.write(`错误: ${msg}\n`);
  process.exit(1);
}

const args = process.argv.slice(2);
const flags = new Set();
const opts = {};
const pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--manual' || a === '--scripts') flags.add(a.slice(2));
  else if (a === '--cmd' || a === '--root') opts[a.slice(2)] = args[++i];
  else if (a.startsWith('--')) fail(`未知参数 ${a}`);
  else pos.push(a);
}
const [name, dir] = pos;
if (!name || !dir) fail('用法: scaffold.mjs <name> <dir> [--manual] [--scripts] [--cmd <短名>] [--root <仓库根>]');
if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)) fail(`skill 短名须为 kebab-case: ${name}`);
if (!/^[a-z][a-zA-Z0-9]*$/.test(dir)) fail(`目录名须为 camelCase: ${dir}`);
const cmd = opts.cmd ?? name;
if (!/^[a-z][a-z0-9-]*$/.test(cmd)) fail(`命令短名须为小写字母、数字、连字符: ${cmd}`);
const manual = flags.has('manual');
const withScripts = flags.has('scripts');

function findRoot(from) {
  let cur = path.resolve(from);
  for (;;) {
    if (fs.existsSync(path.join(cur, 'server', 'src', 'skillAssets.ts'))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}
const root = opts.root ? path.resolve(opts.root) : findRoot(process.cwd());
if (!root || !fs.existsSync(path.join(root, 'server', 'src', 'skillAssets.ts'))) {
  fail('当前目录不在源码仓库内（找不到 server/src/skillAssets.ts），可用 --root 指定');
}

// 插件前缀从源码读取（PLUGIN_NAME），不写死
const pluginSrc = fs.readFileSync(path.join(root, 'server', 'src', 'browser', 'skill.ts'), 'utf8');
const PREFIX = /PLUGIN_NAME\s*=\s*'([^']+)'/.exec(pluginSrc)?.[1];
if (!PREFIX) fail('读不到 server/src/browser/skill.ts 里的 PLUGIN_NAME');

const pascal = dir[0].toUpperCase() + dir.slice(1);
const camel = dir;
const upper = name.replace(/-/g, '_').toUpperCase();
const cmdVar = cmd.replace(/-/g, '_').toUpperCase();
const cmdName = `${PREFIX}-${cmd}`;
const full = `${PREFIX}:${name}`;

const docSkillTs = `// 内置 ${name} skill（${full}）：在共享本地插件目录里生成
//   skills/${name}/SKILL.md   用法说明（正文见 ./assets/SKILL.md）
// 每次启动会话时调用，内容没变不重写。
import path from 'node:path';
import { PLUGIN_NAME } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir } from '../skillAssets.js';

export const ${upper}_SKILL_NAME = '${name}';
export const ${upper}_FULL_SKILL = \`\${PLUGIN_NAME}:\${${upper}_SKILL_NAME}\`;

export interface ${pascal}PluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

function ${camel}Vars(): Record<string, string> {
  return { SKILL_NAME: ${upper}_SKILL_NAME };
}

/** 渲染 SKILL.md 正文（测试用） */
export function ${camel}SkillMarkdown(): string {
  return fillTemplate(readSkillAsset('${dir}'), ${camel}Vars());
}

/** 生成（或刷新）${name} skill 到共享插件目录 */
export function ensure${pascal}Plugin(o: ${pascal}PluginOptions): string {
  renderSkillDir({
    dir: '${dir}',
    target: path.join(o.pluginDir, 'skills', ${upper}_SKILL_NAME),
    vars: ${camel}Vars(),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
`;

const scriptSkillTs = `// 内置 ${name} skill（${full}）：在共享本地插件目录里生成
//   skills/${name}/SKILL.md            用法说明（正文见 ./assets/SKILL.md）
//   skills/${name}/scripts/*.mjs       零依赖 Node 脚本（入口 ${cmd}.mjs）
//   bin/${cmdName}                POSIX sh 包装，用当前 Node（Electron 下加 ELECTRON_RUN_AS_NODE=1）执行入口
// 每次启动会话时调用，内容没变不重写。
import path from 'node:path';
import { agentCommand } from '../agentCommand.js';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';

export const ${upper}_SKILL_NAME = '${name}';
export const ${upper}_FULL_SKILL = \`\${PLUGIN_NAME}:\${${upper}_SKILL_NAME}\`;
/** 包装命令名（bin/ 下） */
export const ${upper}_CMD = \`\${PLUGIN_NAME}-${cmd}\`;

export interface ${pascal}PluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** Node / Electron 可执行文件路径，默认 process.execPath */
  nodePath?: string;
  /** 当前是否运行在 Electron 下（需要 ELECTRON_RUN_AS_NODE=1） */
  isElectron?: boolean;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

/** 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\\\/g, '/') : p;

/** POSIX sh 包装脚本 */
export function ${camel}WrapperScript(opts: { nodeBin: string; cliScript: string; isElectron: boolean }): string {
  const electronLine = opts.isElectron ? 'export ELECTRON_RUN_AS_NODE=1\\n' : '';
  return \`#!/bin/sh
# 自动生成，每次启动会话时刷新，不要手改。
\${electronLine}exec \${shq(opts.nodeBin)} \${shq(opts.cliScript)} "$@"
\`;
}

function ${camel}Vars(wrapper: string, mjs: string): Record<string, string> {
  return { SKILL_NAME: ${upper}_SKILL_NAME, ${cmdVar}: agentCommand({ mjs, fallback: shq(wrapper) }) };
}

/** 渲染 SKILL.md 正文（测试用） */
export function ${camel}SkillMarkdown(wrapper = '/path/to/bin/${cmdName}'): string {
  return fillTemplate(readSkillAsset('${dir}'), ${camel}Vars(wrapper, path.join(path.dirname(wrapper), '../skills/${name}/scripts/${cmd}.mjs')));
}

/** 生成（或刷新）${name} skill 与包装命令到共享插件目录 */
export function ensure${pascal}Plugin(o: ${pascal}PluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);
  const target = path.join(o.pluginDir, 'skills', ${upper}_SKILL_NAME);
  const entry = path.join(target, 'scripts', '${cmd}.mjs');
  const wrapper = path.join(o.pluginDir, 'bin', ${upper}_CMD);
  renderSkillDir({
    dir: '${dir}',
    target,
    vars: ${camel}Vars(posixPath(wrapper, platform), entry),
    footer: o.evolveFooter,
  });
  writeIfChanged(
    wrapper,
    ${camel}WrapperScript({ nodeBin, cliScript: posixPath(entry, platform), isElectron }),
    0o755,
  );
  return o.pluginDir;
}
`;

const modeCheck = manual
  ? `    // 默认仅手动：在 BUILTIN_MANUAL_SKILLS 里
    expect(BUILTIN_MANUAL_SKILLS).toContain(${upper}_FULL_SKILL);`
  : `    expect(isBuiltinSkill(${upper}_FULL_SKILL)).toBe(true);`;
const modeImport = manual
  ? `import { BUILTIN_MANUAL_SKILLS } from '../capabilities/skillMode.js';\n`
  : `import { isBuiltinSkill } from '@cosyee/shared';\n`;

const testTs = `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
${modeImport}import { assetDir, collectFiles } from '../skillAssets.js';
import {
  ${upper}_FULL_SKILL,
  ensure${pascal}Plugin,
  ${camel}SkillMarkdown,${withScripts ? `\n  ${camel}WrapperScript,` : ''}
} from './skill.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), '${name}-test-'));
  dirs.push(d);
  return d;
}

/** 剥离允许保留的机器标识（skill 全名、命令名、插件目录名）后再查品牌词 */
const stripAllowed = (text: string): string =>
  text
    .replace(/cosyee[:-]/g, '')
    .replace(/claude-plugin/g, '')
    .replace(/\\.(cosyee|claude)\\b/g, '')
    .replace(/server\\/src\\/[\\w/.-]+/g, '');
const FORBIDDEN = /\\b(cosyee|claude|gemini|antigravity|agy)\\b/i;

describe('内置 ${full}', () => {
  it('全名与默认模式', () => {
    expect(${upper}_FULL_SKILL).toBe('${full}');
${modeCheck}
  });

  it('渲染到临时目录：文件齐全、frontmatter 正确、无占位符残留', () => {
    const pluginDir = mkTmp();
    ensure${pascal}Plugin({ pluginDir${withScripts ? ", platform: 'win32', nodePath: 'C:\\\\Program Files\\\\node.exe', isElectron: false" : ''} });
    const target = path.join(pluginDir, 'skills', '${name}');
    for (const rel of collectFiles(assetDir('${dir}')!)) {
      const text = fs.readFileSync(path.join(target, ...rel.split('/')), 'utf8');
      expect(text, rel).not.toMatch(/\\{\\{[A-Z0-9_]+\\}\\}/);
    }
    const md = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\\nname: ${name}\\ndescription: /);
    expect(md).not.toContain('{{');${withScripts ? `
    const wrapper = fs.readFileSync(path.join(pluginDir, 'bin', '${cmdName}'), 'utf8');
    expect(wrapper.startsWith('#!/bin/sh\\n')).toBe(true);
    expect(wrapper).toContain("'C:/Program Files/node.exe'");
    expect(wrapper).toContain('/skills/${name}/scripts/${cmd}.mjs');
    expect(md).toContain('/bin/${cmdName}');` : ''}

    // 内容没变不重写
    const file = path.join(target, 'SKILL.md');
    fs.utimesSync(file, new Date(1000), new Date(1000));
    ensure${pascal}Plugin({ pluginDir${withScripts ? ", platform: 'win32', nodePath: 'C:\\\\Program Files\\\\node.exe', isElectron: false" : ''} });
    expect(fs.statSync(file).mtimeMs).toBe(1000);
  });
${withScripts ? `
  it('Electron 下包装脚本注入 ELECTRON_RUN_AS_NODE=1', () => {
    const w = ${camel}WrapperScript({ nodeBin: 'C:/App/app.exe', cliScript: 'C:/p/${cmd}.mjs', isElectron: true });
    expect(w).toContain('export ELECTRON_RUN_AS_NODE=1');
    expect(w).toContain("exec 'C:/App/app.exe' 'C:/p/${cmd}.mjs' \\"$@\\"");
  });
` : ''}
  it('品牌词：SKILL.md、references 与脚本不出现品牌名（允许机器标识）', () => {
    expect(stripAllowed(${camel}SkillMarkdown())).not.toMatch(FORBIDDEN);
    const root = assetDir('${dir}')!;
    for (const rel of collectFiles(root)) {
      if (rel === 'SKILL.md') continue;
      const text = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
      expect(stripAllowed(text), rel).not.toMatch(FORBIDDEN);
    }
  });
});
`;

// 占位符拆开写：本脚本自身也会经过模板渲染
const O = '{' + '{';
const C = '}' + '}';
const skillMd = `---
name: ${O}SKILL_NAME${C}
description: ${manual ? '仅在用户主动要求时触发。' : ''}TODO 一句话说清做什么；写明何时触发（用户怎么说、什么场景）与何时不触发。
---

# ${name}

TODO 正文只放流程和索引，细节拆到 references/*.md 按需读。
${withScripts ? `
\`\`\`bash
${O}${cmdVar}${C} <子命令> ...
\`\`\`
` : ''}`;

const entryMjs = `#!/usr/bin/env node
// ${name} 入口（零依赖，Node >= 22）
// 用法: ${cmdName} <子命令> ...
const [sub, ...rest] = process.argv.slice(2);

switch (sub) {
  default:
    process.stderr.write('用法: ${cmdName} <子命令> ...\\n');
    process.exit(sub ? 1 : 0);
}
void rest;
`;

const base = path.join(root, 'server', 'src', dir);
const files = [
  ['skill.ts', withScripts ? scriptSkillTs : docSkillTs],
  ['skill.test.ts', testTs],
  ['assets/SKILL.md', skillMd],
];
if (withScripts) files.push([`assets/scripts/${cmd}.mjs`, entryMjs]);

const created = [];
const skipped = [];
for (const [rel, content] of files) {
  const file = path.join(base, ...rel.split('/'));
  if (fs.existsSync(file)) {
    skipped.push(rel);
    continue;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  created.push(rel);
}

const rel = (p) => path.relative(root, p).replace(/\\/g, '/');
const out = [];
out.push(`已在 ${rel(base)}/ 生成：${created.join('、') || '（无）'}`);
if (skipped.length) out.push(`已存在、未覆盖：${skipped.join('、')}`);
out.push('', '待办（按 references/registration.md 逐项登记）：');
out.push(`1. server/src/server.ts：import { ensure${pascal}Plugin } from './${dir}/skill.js'; 在 browserPlugin() 里加`);
out.push(`   renderSafely('${name}', () => ensure${pascal}Plugin({ pluginDir, evolveFooter: evolveFooterFor('${full}') }));`);
out.push(`2. server/src/evolve/userAssets.ts ASSET_DIRS：加 '${dir}'`);
out.push(`3. server/src/evolve/targets.ts SKILL_DIR_BY_NAME：加 '${name}': '${dir}'`);
out.push(`4. server/src/evolve/skill.ts EVOLVE_SKILL_DIRS：加 '${full}': '${dir}'（并同步 evolve/skill.test.ts 的键集合断言）`);
out.push(manual
  ? `5. server/src/capabilities/skillMode.ts BUILTIN_MANUAL_SKILLS：加 '${full}'`
  : `5. shared/src/protocol.ts BUILTIN_SKILLS：加 '${full}'`);
out.push(`6. 整合外部 skill 时：server/src/capabilities/skillMode.ts BUILTIN_OVERLAP_SKILLS 加 '${full}': [...]`);
out.push('7. 填写 assets/SKILL.md 正文与 references/，按 references/writing.md 自查');
out.push(`验证：npm test -w server -- builtinSkills ${dir} evolve && npm run typecheck`);
process.stdout.write(out.join('\n') + '\n');
