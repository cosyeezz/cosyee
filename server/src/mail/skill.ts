// 内置邮件阅读技能（cosyee:mail）：在共享插件目录里生成：
//   bin/cosyee-mail         POSIX sh 包装脚本，用当前 Node（Electron 下加 ELECTRON_RUN_AS_NODE=1）执行 cosyee-mail.mjs
//   bin/cosyee-mail.mjs     零依赖 CLI，通过 COSYEE_API_URL + COSYEE_AGENT_TOKEN 访问 /api/mail/agent/*
//   skills/mail/SKILL.md    中文使用指南（只读查信、搜索、阅读、邮箱配置引导）
import fs from 'node:fs';
import path from 'node:path';
import { agentCommand } from '../agentCommand.js';
import { agentApiCliHelperSource, agentApiFileExportLine, defaultAgentApiFile } from '../agentApiCli.js';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';

export const MAIL_SKILL_NAME = 'mail';
export const MAIL_FULL_SKILL = `${PLUGIN_NAME}:${MAIL_SKILL_NAME}`;

export interface MailPluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** Node / Electron 可执行文件路径，默认 process.execPath */
  nodePath?: string;
  /** 当前是否运行在 Electron 下（需要 ELECTRON_RUN_AS_NODE=1） */
  isElectron?: boolean;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
  /** agent-api.json 绝对路径覆盖（默认取 cosyeeHome()/agent-api.json，传 null 不写入） */
  agentApiFile?: string | null;
}

/** 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** POSIX sh 包装脚本 */
export function mailWrapperScript(opts: {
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

/** 零依赖 CLI（cosyee-mail.mjs） */
export function mailCliSource(agentApiFile?: string | null): string {
  return `#!/usr/bin/env node
// 邮件聚合只读 CLI（自动生成，零依赖）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

${agentApiCliHelperSource(agentApiFile)}

const MAX_BODY_CHARS = 20000;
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
    '用法: cosyee-mail <命令> [参数] [--json]',
    '  accounts                                          列出已配置的邮箱账号',
    '  list [--account <id>] [--q <关键词>] [--limit n] [--refresh]  查看或搜索收件箱',
    '  read <id>                                         读取单封邮件正文（默认纯文本，超 20000 字截断）',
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

function fmtTime(ts) {
  if (!ts || !Number.isFinite(ts)) return '-';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return \`\${d.getFullYear()}-\${pad(d.getMonth() + 1)}-\${pad(d.getDate())} \${pad(d.getHours())}:\${pad(d.getMinutes())}\`;
}

function fmtAddr(a) {
  if (!a) return '(未知)';
  if (a.name && a.address) return \`\${a.name} <\${a.address}>\`;
  return a.address || a.name || '(未知)';
}

function htmlToText(html) {
  if (!html) return '';
  return html
    .replace(/<style[\\s\\S]*?<\\/style>/gi, '')
    .replace(/<script[\\s\\S]*?<\\/script>/gi, '')
    .replace(/<br\\s*\\/?>/gi, '\\n')
    .replace(/<\\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \\t]+\\n/g, '\\n')
    .replace(/\\n{3,}/g, '\\n\\n')
    .trim();
}

async function main() {
  if (cmd === 'accounts') {
    const accounts = await callApi('GET', '/api/mail/agent/accounts');
    if (jsonOut) {
      console.log(JSON.stringify(accounts, null, 2));
      return;
    }
    if (!Array.isArray(accounts) || accounts.length === 0) {
      console.log('尚未配置任何邮箱账号。请在工具箱的「邮件」面板中添加。');
      return;
    }
    for (const a of accounts) {
      const label = a.label && a.label !== a.email ? \`\${a.label} (\${a.email})\` : a.email;
      console.log(\`- \${label}  [\${a.host}:\${a.port}]  id: \${a.id}\`);
    }
    return;
  }

  if (cmd === 'list') {
    let account = '';
    let q = '';
    let limit = '';
    let refresh = false;
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--account' && rest[i + 1]) account = rest[++i];
      else if (arg.startsWith('--account=')) account = arg.slice(10);
      else if (arg === '--q' && rest[i + 1]) q = rest[++i];
      else if (arg.startsWith('--q=')) q = arg.slice(4);
      else if (arg === '--limit' && rest[i + 1]) limit = rest[++i];
      else if (arg.startsWith('--limit=')) limit = arg.slice(8);
      else if (arg === '--refresh') refresh = true;
    }
    const params = new URLSearchParams();
    if (account) params.set('account', account);
    if (q) params.set('q', q);
    if (limit) params.set('limit', limit);
    if (refresh) params.set('refresh', '1');
    const qs = params.toString();
    const data = await callApi('GET', \`/api/mail/agent/list\${qs ? '?' + qs : ''}\`);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const items = Array.isArray(data.items) ? data.items : [];
    const errors = Array.isArray(data.errors) ? data.errors : [];
    if (items.length === 0 && errors.length === 0) {
      console.log(q ? '没有匹配的邮件。' : '收件箱为空（或尚未配置邮箱账号）。');
      return;
    }
    for (const m of items) {
      const tag = m.seen ? '[已读]' : '[未读]';
      const att = m.hasAttachments ? ' [附件]' : '';
      const subj = m.subject || '(无主题)';
      console.log(\`\${tag} \${fmtTime(m.date)} | \${fmtAddr(m.from)} | \${subj}\${att}\`);
      console.log(\`  id: \${m.id}\`);
    }
    if (data.hasMore) {
      console.log(\`（共 \${data.total} 封已拉取，还有更多邮件）\`);
    }
    if (errors.length > 0) {
      console.log('部分账号拉取失败：');
      for (const e of errors) {
        console.log(\`- 账号 \${e.accountId}: \${e.message}\`);
      }
    }
    return;
  }

  if (cmd === 'read') {
    const id = rest[1] || '';
    if (!id) {
      process.stderr.write('请提供邮件 id，例如：cosyee-mail read <id>\\n');
      process.exit(2);
    }
    const data = await callApi('GET', \`/api/mail/agent/read?id=\${encodeURIComponent(id)}\`);
    if (jsonOut) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(\`主题：\${data.subject || '(无主题)'}\`);
    console.log(\`发件人：\${fmtAddr(data.from)}\`);
    if (Array.isArray(data.to) && data.to.length > 0) {
      console.log(\`收件人：\${data.to.map(fmtAddr).join(', ')}\`);
    }
    if (Array.isArray(data.cc) && data.cc.length > 0) {
      console.log(\`抄送：\${data.cc.map(fmtAddr).join(', ')}\`);
    }
    console.log(\`时间：\${fmtTime(data.date)}\`);
    if (Array.isArray(data.attachments) && data.attachments.length > 0) {
      const list = data.attachments.map((a) => \`\${a.filename} (\${a.size} B)\`).join(', ');
      console.log(\`附件：\${list}\`);
    }
    console.log('---');
    const rawBody = (data.text && data.text.trim()) ? data.text.trim() : htmlToText(data.html || '');
    if (!rawBody) {
      console.log('(正文为空)');
    } else if (rawBody.length > MAX_BODY_CHARS) {
      console.log(rawBody.slice(0, MAX_BODY_CHARS));
      console.log(\`\\n……（正文已截断，共 \${rawBody.length} 字）\`);
    } else {
      console.log(rawBody);
    }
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

function mailSkillVars(wrapper: string): Record<string, string> {
  return {
    SKILL_NAME: MAIL_SKILL_NAME,
    W: agentCommand({ mjs: wrapper + '.mjs', fallback: shq(wrapper) }),
  };
}

/** 渲染 SKILL.md 文本 */
export function mailSkillMarkdown(wrapper: string): string {
  return fillTemplate(readSkillAsset('mail'), mailSkillVars(wrapper));
}

/** 生成（或刷新）邮件技能插件文件到共享插件目录 */
export function ensureMailPlugin(o: MailPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);

  const cliScript = path.join(o.pluginDir, 'bin', 'cosyee-mail.mjs');
  const wrapper = path.join(o.pluginDir, 'bin', 'cosyee-mail');
  const rawApiFile = o.agentApiFile !== undefined ? o.agentApiFile : defaultAgentApiFile();
  const agentApiFile = rawApiFile ? posixPath(rawApiFile, platform) : null;

  writeIfChanged(cliScript, mailCliSource(agentApiFile), 0o644);
  writeIfChanged(
    wrapper,
    mailWrapperScript({ nodeBin, cliScript: posixPath(cliScript, platform), isElectron, agentApiFile }),
    0o755,
  );

  const manifestPath = path.join(o.pluginDir, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    writeIfChanged(
      manifestPath,
      JSON.stringify({ name: PLUGIN_NAME, description: '内置工具', version: '1.0.0' }, null, 2) + '\n',
      0o644,
    );
  }

  renderSkillDir({
    dir: 'mail',
    target: path.join(o.pluginDir, 'skills', MAIL_SKILL_NAME),
    vars: mailSkillVars(posixPath(wrapper, platform)),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
