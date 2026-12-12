// 给 Claude 的内置 2FA skill：在 Cosyee 的同一个本地插件目录（claude --plugin-dir）里生成：
//   bin/cosyee-2fa         POSIX sh 包装脚本，用当前 Node（Electron 下加 ELECTRON_RUN_AS_NODE=1）执行 cosyee-2fa.mjs
//   bin/cosyee-2fa.mjs     零依赖 CLI，通过 COSYEE_API_URL + COSYEE_AGENT_TOKEN 访问 /api/2fa/agent/*
//   skills/2fa/SKILL.md    中文使用指南（首次配置、取码、配合内置浏览器自动填码、同步/恢复、安全规则）
import fs from 'node:fs';
import path from 'node:path';
import { agentCommand } from '../agentCommand.js';
import { agentApiCliHelperSource, agentApiFileExportLine, defaultAgentApiFile } from '../agentApiCli.js';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { ghLoginHint, usableGhPath } from '../gh/hints.js';
import type { ResolveGhOptions } from '../gh/locate.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';

export const TWOFA_SKILL_NAME = '2fa';
export const TWOFA_FULL_SKILL = `${PLUGIN_NAME}:${TWOFA_SKILL_NAME}`;

export interface TwoFaPluginOptions {
  /** 插件目录，与内置浏览器共用（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** Node / Electron 可执行文件路径，默认 process.execPath */
  nodePath?: string;
  /** 当前是否运行在 Electron 下（需要 ELECTRON_RUN_AS_NODE=1） */
  isElectron?: boolean;
  /** 查找 gh 的参数（测试可替换） */
  gh?: ResolveGhOptions;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
  /** agent-api.json 绝对路径覆盖（默认取 cosyeeHome()/agent-api.json，传 null 不写入） */
  agentApiFile?: string | null;
}

/** 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** POSIX sh 包装脚本：Windows 上 Claude 的 Bash 工具是 Git Bash */
export function twoFaWrapperScript(opts: {
  nodeBin: string;
  cliScript: string;
  isElectron: boolean;
  agentApiFile?: string | null;
}): string {
  const electronLine = opts.isElectron ? 'export ELECTRON_RUN_AS_NODE=1\n' : '';
  const apiFileLine = agentApiFileExportLine(opts.agentApiFile);
  return `#!/bin/sh
# 自动生成，每次启动会话时刷新，不要手改。
${electronLine}${apiFileLine}exec ${shq(opts.nodeBin)} ${shq(opts.cliScript)} "$@"
`;
}

/** 零依赖 CLI（cosyee-2fa.mjs）：优先读 COSYEE_API_URL / COSYEE_AGENT_TOKEN，缺失或 401/403 时回退读 agent-api.json */
export function twoFaCliSource(agentApiFile?: string | null): string {
  return `#!/usr/bin/env node
// 2FA CLI（自动生成，零依赖）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

${agentApiCliHelperSource(agentApiFile)}

const api = loadAgentApi();

const args = process.argv.slice(2);
let jsonOut = false;
const rest = [];
for (const a of args) {
  if (a === '--json') jsonOut = true;
  else rest.push(a);
}

function usage(exitCode = 0) {
  const msg = [
    '用法: cosyee-2fa <命令> [参数] [--json]',
    '  code <关键词>       按网站名/账号/标签/分组路径模糊查询并获取当前验证码',
    '  code --id <id>      按条目 id 获取当前验证码',
    '  list                列出所有 2FA 条目（名称、路径、标签；不含密钥）',
    '  status              查看 GitHub 同步配置与状态',
    '  sync                立即与 GitHub 同步',
    '  setup               首次配置或换机恢复 GitHub 私有仓库同步',
  ].join('\\n');
  process.stderr.write(msg + '\\n');
  process.exit(exitCode);
}

const cmd = rest[0];
if (!cmd || cmd === '-h' || cmd === '--help') usage(cmd ? 0 : 2);

if (!api.apiUrl || !api.token) {
  process.stderr.write('未找到本机服务（agent-api.json），也未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN。\\n');
  process.exit(2);
}

async function callApi(method, pathname) {
  let res;
  try {
    res = await fetchAgentApi(api, pathname, (tok) => ({
      method,
      headers: {
        'x-cosyee-agent-token': tok,
        'accept': 'application/json',
      },
    }));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(\`无法连接本地服务（\${api.apiUrl}）：\${msg}\\n\`);
    process.exit(1);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text || \`HTTP \${res.status}\` };
  }
  if (!res.ok) {
    const err = data && typeof data.error === 'string' ? data.error : \`请求失败（HTTP \${res.status}）\`;
    if (jsonOut) console.log(JSON.stringify({ ok: false, status: res.status, error: err }, null, 2));
    else process.stderr.write(\`错误：\${err}\\n\`);
    process.exit(1);
  }
  return data;
}

async function main() {
  if (cmd === 'code') {
    let id = '';
    const qParts = [];
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === '--id' && rest[i + 1]) {
        id = rest[++i];
      } else if (rest[i].startsWith('--id=')) {
        id = rest[i].slice(5);
      } else {
        qParts.push(rest[i]);
      }
    }
    const q = qParts.join(' ').trim();
    if (!id && !q) {
      process.stderr.write('请提供查询关键词或 --id <id>\\n');
      process.exit(2);
    }
    const qs = id ? \`id=\${encodeURIComponent(id)}\` : \`q=\${encodeURIComponent(q)}\`;
    const data = await callApi('GET', \`/api/2fa/agent/code?\${qs}\`);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (Array.isArray(data.matches)) {
      console.log(\`找到 \${data.matches.length} 条匹配记录，请用更精确的关键词或 --id 指定：\`);
      for (const m of data.matches) {
        const label = [m.issuer, m.account].filter(Boolean).join(' / ');
        const loc = m.path ? \` [\${m.path}]\` : '';
        console.log(\`- \${label}\${loc}  (id: \${m.id})\`);
      }
      return;
    }
    const title = [data.issuer, data.account].filter(Boolean).join(' / ');
    const loc = data.path ? \` [\${data.path}]\` : '';
    console.log(\`\${title}\${loc}\`);
    console.log(\`验证码：\${data.code}（剩余 \${data.remaining} 秒 / 周期 \${data.period} 秒）\`);
    return;
  }

  if (cmd === 'list') {
    const data = await callApi('GET', '/api/2fa/agent/list');
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const entries = Array.isArray(data.entries) ? data.entries : [];
    if (entries.length === 0) {
      console.log('暂无 2FA 记录。');
      return;
    }
    for (const e of entries) {
      const label = [e.issuer, e.account].filter(Boolean).join(' / ');
      const loc = e.path ? \` [\${e.path}]\` : '';
      const tags = Array.isArray(e.tags) && e.tags.length ? \` #\${e.tags.join(' #')}\` : '';
      console.log(\`- \${label}\${loc}\${tags}  (id: \${e.id})\`);
    }
    return;
  }

  if (cmd === 'status') {
    const data = await callApi('GET', '/api/2fa/agent/status');
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const s = data.sync || {};
    if (!s.configured) {
      console.log('状态：尚未配置 GitHub 同步（可运行 cosyee-2fa setup 进行配置）。');
      if (s.lastError) console.log(\`最近错误：\${s.lastError}\`);
      return;
    }
    console.log(\`状态：\${s.syncing ? '正在同步' : '已配置'}\`);
    if (s.ghLogin) console.log(\`GitHub 账号：\${s.ghLogin}\`);
    if (s.repo) console.log(\`保管库仓库：\${s.repo}\`);
    if (s.keyRepo) console.log(\`密钥仓库：\${s.keyRepo}\`);
    if (s.lastSyncAt) console.log(\`上次同步：\${s.lastSyncAt}\`);
    if (s.lastError) console.log(\`最近错误：\${s.lastError}\`);
    return;
  }

  if (cmd === 'sync') {
    const data = await callApi('POST', '/api/2fa/agent/sync');
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const s = data.sync || {};
    console.log(\`同步完成（\${s.lastSyncAt || '刚刚'}）。\`);
    return;
  }

  if (cmd === 'setup') {
    const data = await callApi('POST', '/api/2fa/agent/setup');
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    for (const step of data.steps || []) console.log(\`- \${step}\`);
    const s = data.sync || {};
    console.log(\`配置完成：\${s.repo || ''}（密钥库：\${s.keyRepo || ''}）\`);
    return;
  }

  process.stderr.write(\`未知命令：\${cmd}\\n\`);
  usage(2);
}

main().catch((e) => {
  process.stderr.write(\`错误：\${e instanceof Error ? e.message : String(e)}\\n\`);
  process.exit(1);
});
`;
}

/** 首次配置里关于 gh 的两步：装了就用实际路径（它不一定在 PATH 上），没装就引导到客户端组件里安装 */
function ghSetupSteps(gh: string | null, platform: NodeJS.Platform): string {
  if (!gh) {
    return `1. **GitHub CLI（\`gh\`）还没安装**：提示用户「在客户端的组件面板里安装 GitHub CLI」。不要自己用包管理器或其它方式安装。装好后重新读取本技能，这里会换成 \`gh\` 的实际路径。
2. **登录**：安装完成后，请用户在客户端组件面板里的 GitHub CLI 点「登录 GitHub」（不要替用户跑交互式登录）。`;
  }
  const G = shq(posixPath(gh, platform));
  return `1. **确认 GitHub CLI（\`gh\`）可用**：运行下面的命令。这是本应用使用的 \`gh\`（绝对路径，原样使用；它不一定在 PATH 上）。
   \`\`\`bash
   ${G} --version
   \`\`\`
   - 如果运行失败，提示用户「在客户端的组件面板里安装 GitHub CLI」，不要自己用包管理器或其它方式安装。
2. **检查登录状态**：运行下面的命令。
   \`\`\`bash
   ${G} auth status
   \`\`\`
   - 如果未登录，把这句话转告用户：${ghLoginHint(gh, { platform })}。让用户自己完成，不要替用户跑交互式登录。`;
}

function twoFaSkillVars(
  wrapper: string,
  gh: string | null,
  platform: NodeJS.Platform,
): Record<string, string> {
  return {
    SKILL_NAME: TWOFA_SKILL_NAME,
    W: agentCommand({ mjs: wrapper + '.mjs', fallback: shq(wrapper) }),
    GH_SETUP_STEPS: ghSetupSteps(gh, platform),
  };
}

/** SKILL.md：内置 2FA 技能说明（中文）。gh 是解析出的 gh 程序路径，没装时传 null */
export function twoFaSkillMarkdown(
  wrapper: string,
  gh: string | null,
  platform: NodeJS.Platform = process.platform,
): string {
  return fillTemplate(readSkillAsset('twofa'), twoFaSkillVars(wrapper, gh, platform));
}

/** 生成（或刷新）2FA 插件文件到共享插件目录 */
export function ensureTwoFaPlugin(o: TwoFaPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);

  const cliScript = path.join(o.pluginDir, 'bin', 'cosyee-2fa.mjs');
  const wrapper = path.join(o.pluginDir, 'bin', 'cosyee-2fa');
  const rawApiFile = o.agentApiFile !== undefined ? o.agentApiFile : defaultAgentApiFile();
  const agentApiFile = rawApiFile ? posixPath(rawApiFile, platform) : null;

  writeIfChanged(cliScript, twoFaCliSource(agentApiFile), 0o644);
  writeIfChanged(
    wrapper,
    twoFaWrapperScript({ nodeBin, cliScript: posixPath(cliScript, platform), isElectron, agentApiFile }),
    0o755,
  );

  // 如果 plugin.json 还没由浏览器插件写入（如独立调用），补写一份
  const manifestPath = path.join(o.pluginDir, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    writeIfChanged(
      manifestPath,
      JSON.stringify({ name: PLUGIN_NAME, description: '内置工具', version: '1.0.0' }, null, 2) + '\n',
      0o644,
    );
  }

  renderSkillDir({
    dir: 'twofa',
    target: path.join(o.pluginDir, 'skills', TWOFA_SKILL_NAME),
    vars: twoFaSkillVars(posixPath(wrapper, platform), usableGhPath(o.gh), platform),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
