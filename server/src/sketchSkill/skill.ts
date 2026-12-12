// 内置 sketch skill（cosyee:sketch）：在共享本地插件目录里生成
//   skills/sketch/SKILL.md        用法说明（正文见 ./assets/SKILL.md）
//   bin/cosyee-sketch.mjs         零依赖 CLI：check 走本机服务排版自检，png 取 SVG 后调 cosyee-ui shot 截图
//   bin/cosyee-sketch             POSIX sh 包装
// 排版与渲染引擎在 @cosyee/shared/sketch，网页画布与服务端共用。
import path from 'node:path';
import { agentCommand } from '../agentCommand.js';
import { agentApiCliHelperSource, agentApiFileExportLine, defaultAgentApiFile } from '../agentApiCli.js';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';
import { UI_DESIGN_SKILL_NAME } from '../uiDesign/skill.js';

export const SKETCH_SKILL_NAME = 'sketch';
export const SKETCH_FULL_SKILL = `${PLUGIN_NAME}:${SKETCH_SKILL_NAME}`;
export const SKETCH_CMD = `${PLUGIN_NAME}-sketch`;

export interface SketchPluginOptions {
  /** 插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  nodePath?: string;
  isElectron?: boolean;
  /** agent-api.json 路径；null 表示不导出 */
  agentApiFile?: string | null;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

export function sketchWrapperScript(opts: {
  nodeBin: string;
  cliScript: string;
  isElectron: boolean;
  agentApiFile?: string | null;
}): string {
  const electronLine = opts.isElectron ? 'export ELECTRON_RUN_AS_NODE=1\n' : '';
  return `#!/bin/sh
# 自动生成，每次启动会话时刷新，不要手改。
${electronLine}${agentApiFileExportLine(opts.agentApiFile)}exec ${shq(opts.nodeBin)} ${shq(opts.cliScript)} "$@"
`;
}

/** 零依赖 CLI 源码；uiScript 为 ui-design 的 ui.mjs 路径（png 截图用，用同一个 Node 执行） */
export function sketchCliSource(uiScript: string, agentApiFile?: string | null): string {
  return `#!/usr/bin/env node
// 手绘草图 CLI（自动生成，零依赖）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const UI_SCRIPT = ${JSON.stringify(uiScript)};

${agentApiCliHelperSource(agentApiFile)}

function usage(code = 0) {
  (code === 0 ? process.stdout : process.stderr).write([
    '用法: cosyee-sketch <命令> <文件|->',
    '  check <文件|->                       排版并自检，输出 JSON {size, issues}；issues 为空表示通过',
    '  png <文件|-> --out <文件> [--width N] 渲染成 PNG（默认宽 512）',
  ].join('\\n') + '\\n');
  process.exit(code);
}

const args = process.argv.slice(2);
const cmd = args[0];
if (!cmd || cmd === '-h' || cmd === '--help') usage(cmd ? 0 : 2);
if (cmd !== 'check' && cmd !== 'png') {
  process.stderr.write(\`未知命令：\${cmd}\\n\`);
  usage(2);
}
const input = args[1];
if (!input) usage(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function readInput() {
  return input === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(input, 'utf8');
}

async function post(pathname, body) {
  const api = loadAgentApi();
  if (!api.apiUrl || !api.token) throw new Error('未找到本机服务（agent-api.json），也未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN');
  const res = await fetchAgentApi(api, pathname, (tok) => ({
    method: 'POST',
    headers: { 'x-cosyee-agent-token': tok, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  }));
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text };
  }
  if (!res.ok) throw new Error(data?.error || \`HTTP \${res.status}\`);
  return data;
}

async function main() {
  const src = readInput();
  if (cmd === 'check') {
    const data = await post('/api/sketch/check', { src });
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  const out = flag('--out');
  if (!out) throw new Error('png 需要 --out <文件>');
  const width = Math.max(200, Math.min(2000, Number(flag('--width')) || 512));
  const data = await post('/api/sketch/svg', { src });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sketch-'));
  try {
    const html = path.join(dir, 'sketch.html');
    fs.writeFileSync(html, \`<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#fff}svg{display:block;width:100%;height:auto}</style>\${data.svg}\`);
    const url = 'file:///' + html.replace(/\\\\/g, '/').replace(/^\\/+/, '');
    const prefix = path.join(dir, 'shot');
    const r = spawnSync(process.execPath, [UI_SCRIPT, 'shot', url, prefix, '--widths', String(width), '--sel', 'svg', '--pad', '0', '--sheet=false', '--wait', '300'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(\`截图失败：\${(r.stderr || r.stdout || '').trim() || r.error?.message || r.status}\`);
    const png = \`\${prefix}-\${width}.png\`;
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.copyFileSync(png, out);
    console.log(JSON.stringify({ file: path.resolve(out).replace(/\\\\/g, '/'), size: data.size, issues: data.issues }, null, 2));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  process.stderr.write(\`错误：\${e instanceof Error ? e.message : String(e)}\\n\`);
  process.exit(1);
});
`;
}

function sketchVars(wrapper: string): Record<string, string> {
  return { SKILL_NAME: SKETCH_SKILL_NAME, SK: agentCommand({ mjs: wrapper + '.mjs', fallback: shq(wrapper) }) };
}

/** 渲染 SKILL.md 正文（测试与 token 计数用） */
export function sketchSkillMarkdown(wrapper = '/path/to/bin/cosyee-sketch'): string {
  return fillTemplate(readSkillAsset('sketchSkill'), sketchVars(wrapper));
}

/** 生成（或刷新）sketch skill、CLI 与包装命令 */
export function ensureSketchPlugin(o: SketchPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);
  const cliScript = path.join(o.pluginDir, 'bin', `${SKETCH_CMD}.mjs`);
  const wrapper = path.join(o.pluginDir, 'bin', SKETCH_CMD);
  const uiScript = posixPath(path.join(o.pluginDir, 'skills', UI_DESIGN_SKILL_NAME, 'scripts', 'ui.mjs'), platform);
  const rawApiFile = o.agentApiFile !== undefined ? o.agentApiFile : defaultAgentApiFile();
  const agentApiFile = rawApiFile ? posixPath(rawApiFile, platform) : null;

  writeIfChanged(cliScript, sketchCliSource(uiScript, agentApiFile), 0o644);
  writeIfChanged(
    wrapper,
    sketchWrapperScript({ nodeBin, cliScript: posixPath(cliScript, platform), isElectron, agentApiFile }),
    0o755,
  );
  renderSkillDir({
    dir: 'sketchSkill',
    target: path.join(o.pluginDir, 'skills', SKETCH_SKILL_NAME),
    vars: sketchVars(posixPath(wrapper, platform)),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
