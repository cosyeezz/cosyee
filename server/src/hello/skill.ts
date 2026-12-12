// 给 Claude 的内置 hello（项目知识库）skill：在共享本地插件目录（claude --plugin-dir）里生成：
//   bin/cosyee-hello         POSIX sh 包装脚本，用当前 Node（Electron 下加 ELECTRON_RUN_AS_NODE=1）执行 cosyee-hello.mjs
//   bin/cosyee-hello.mjs     零依赖 CLI，提供 root / open / read / miss / section / check 子命令
//   skills/hello/SKILL.md    中文读写 SOP，正文通过 !`{{W}} root` 嵌入当前项目第一层索引
import fs from 'node:fs';
import path from 'node:path';
import { agentCommand } from '../agentCommand.js';
import { agentApiCliHelperSource, agentApiFileExportLine, defaultAgentApiFile } from '../agentApiCli.js';
import { PLUGIN_NAME, shq } from '../browser/skill.js';
import { HELLO_INDEX_LIMIT } from '../evolve/roots.js';
import { SKILL_DIR_BY_NAME } from '../evolve/targets.js';
import { userAssetsRoot } from '../evolve/userAssets.js';
import { renderSkillDir, writeIfChanged } from '../skillAssets.js';

export const HELLO_SKILL_NAME = 'hello';
export const HELLO_FULL_SKILL = `${PLUGIN_NAME}:${HELLO_SKILL_NAME}`;

export interface HelloPluginOptions {
  /** 共享插件目录（<数据目录>/claude-plugin） */
  pluginDir: string;
  platform?: NodeJS.Platform;
  /** Node / Electron 可执行文件路径，默认 process.execPath */
  nodePath?: string;
  /** 当前是否运行在 Electron 下（需要 ELECTRON_RUN_AS_NODE=1） */
  isElectron?: boolean;
  /** 用户资源根目录覆盖（默认取 userAssetsRoot()，测试可传入） */
  assetsRoot?: string | null;
  /** agent-api.json 绝对路径覆盖（默认取 cosyeeHome()/agent-api.json，传 null 不写入） */
  agentApiFile?: string | null;
  /** 追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
}

/** 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string =>
  platform === 'win32' ? p.replace(/\\/g, '/') : p;

/** hello CLI 包装脚本绝对路径 */
export function helloWrapperPath(pluginDir: string): string {
  return path.join(pluginDir, 'bin', 'cosyee-hello');
}

/** POSIX sh 包装脚本：Windows 上 Claude 的 Bash 工具是 Git Bash */
export function helloWrapperScript(opts: {
  nodeBin: string;
  cliScript: string;
  isElectron: boolean;
  assetsRoot?: string | null;
  agentApiFile?: string | null;
}): string {
  const electronLine = opts.isElectron ? 'export ELECTRON_RUN_AS_NODE=1\n' : '';
  const assetsLine = opts.assetsRoot ? `export COSYEE_USER_ASSETS_ROOT=${shq(opts.assetsRoot)}\n` : '';
  const apiFileLine = agentApiFileExportLine(opts.agentApiFile);
  return `#!/bin/sh
# 自动生成，每次启动会话时刷新，不要手改。
${electronLine}${assetsLine}${apiFileLine}exec ${shq(opts.nodeBin)} ${shq(opts.cliScript)} "$@"
`;
}

/** 零依赖 CLI（cosyee-hello.mjs）：提供 root / open / read / miss / section / check */
export function helloCliSource(agentApiFile?: string | null, assetsRoot?: string | null): string {
  const indexLimit = JSON.stringify(HELLO_INDEX_LIMIT);
  const skillDirMap = JSON.stringify(SKILL_DIR_BY_NAME);

  return `#!/usr/bin/env node
// 项目知识库 CLI（自动生成，零依赖）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HELLO_INDEX_LIMIT = ${indexLimit};
const SKILL_DIR_BY_NAME = ${skillDirMap};
const MAX_BATCH = 3;

function encodeCwd(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

function normalizeDir(p) {
  let r = path.resolve(p);
  const root = path.parse(r).root;
  if (r.length > root.length) r = r.replace(/[\\\\/]+$/, '');
  if (process.platform === 'win32' && /^[a-z]:/.test(r)) r = r[0].toUpperCase() + r.slice(1);
  return r;
}

function countChars(text) {
  return [...text.replace(/\\r\\n/g, '\\n')].length;
}

function gitOut(args, cwd) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return null;
  const out = (r.stdout || '').trim();
  return out || null;
}

function resolveWorkspace() {
  const baseDir = process.cwd();
  const topLevel = gitOut(['rev-parse', '--show-toplevel'], baseDir);
  const isGit = Boolean(topLevel);
  const repoRoot = normalizeDir(topLevel || baseDir);
  const docsRoot = path.join(repoRoot, 'docs', 'hello');

  let mainRoot = repoRoot;
  if (isGit) {
    const commonRaw =
      gitOut(['rev-parse', '--path-format=absolute', '--git-common-dir'], baseDir) ||
      gitOut(['rev-parse', '--git-common-dir'], baseDir);
    if (commonRaw) {
      mainRoot = normalizeDir(path.dirname(path.resolve(baseDir, commonRaw)));
    }
  }
  const wsKey = encodeCwd(mainRoot);
  return { baseDir, repoRoot, mainRoot, docsRoot, wsKey, isGit };
}

${agentApiCliHelperSource(agentApiFile)}
const BAKED_ASSETS_ROOT = ${JSON.stringify(assetsRoot ?? '')};
if (!process.env.COSYEE_USER_ASSETS_ROOT?.trim() && BAKED_ASSETS_ROOT) {
  process.env.COSYEE_USER_ASSETS_ROOT = BAKED_ASSETS_ROOT;
}

async function postReport(payload, { silent = false } = {}) {
  const api = loadAgentApi();
  if (!api.apiUrl || !api.token) {
    if (silent) return false;
    throw new Error('未找到本机服务（agent-api.json），也未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN。');
  }
  const bodyText = JSON.stringify(payload);
  let res;
  try {
    res = await fetchAgentApi(api, '/api/evolve/report', (tok) => ({
      method: 'POST',
      headers: {
        'x-cosyee-agent-token': tok,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: bodyText,
    }));
  } catch (e) {
    if (silent) return false;
    throw new Error(\`无法连接本地服务（\${api.apiUrl}）：\${e instanceof Error ? e.message : String(e)}\`);
  }
  if (!res.ok) {
    if (silent) return false;
    const text = await res.text().catch(() => '');
    let msg = \`HTTP \${res.status}\`;
    try {
      const data = text ? JSON.parse(text) : null;
      if (data && typeof data.error === 'string') msg = data.error;
    } catch {
      if (text) msg = text;
    }
    throw new Error(\`上报失败：\${msg}\`);
  }
  return true;
}

// 查询事件（面板指标用）：最多等 1 秒，任何失败都吞掉，不影响命令输出
async function postEvent(ws, cmd, { args = '', leaves = [], paths = [], hit = true, over } = {}) {
  try {
    const api = loadAgentApi();
    if (!api.apiUrl || !api.token) return;
    const sessionId = (process.env.COSYEE_SESSION_ID || '').trim();
    const bodyText = JSON.stringify({
      wsKey: ws.wsKey,
      cmd,
      ...(sessionId ? { sessionId } : {}),
      ...(args ? { args } : {}),
      leaves,
      paths,
      hit,
      ...(over ? { over } : {}),
    });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1000);
    try {
      await fetchAgentApi(api, '/api/evolve/hello-event', (tok) => ({
        method: 'POST',
        headers: { 'x-cosyee-agent-token': tok, 'content-type': 'application/json' },
        body: bodyText,
        signal: ctl.signal,
      }));
    } finally {
      clearTimeout(timer);
    }
  } catch {
    /* 忽略 */
  }
}

function leafPathsOf(list) {
  const out = [];
  for (const item of list) for (const p of parseFrontmatterPaths(item.content)) if (!out.includes(p)) out.push(p);
  return out;
}

function isSafeSegment(seg) {
  return Boolean(seg) && !seg.startsWith('.') && !/[\\\\/:]/.test(seg);
}

function isSafeRelPath(rel) {
  if (!rel || /[\\\\:]/.test(rel) || rel.startsWith('/')) return false;
  const parts = rel.split('/');
  return parts.length >= 1 && parts.every((p) => p.length > 0 && !p.startsWith('.'));
}

function isWithinDir(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function stripQuotes(s) {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function parseFrontmatterPaths(text) {
  const norm = text.replace(/\\r\\n/g, '\\n');
  if (!norm.startsWith('---\\n')) return [];
  const endIdx = norm.indexOf('\\n---', 4);
  if (endIdx < 0) return [];
  const fm = norm.slice(4, endIdx).split('\\n');
  const paths = [];
  for (let i = 0; i < fm.length; i++) {
    const line = fm[i];
    const m = /^paths\\s*:(.*)$/.exec(line);
    if (!m) continue;
    const rest = m[1].trim();
    if (rest.startsWith('[') && rest.endsWith(']')) {
      const inner = rest.slice(1, -1);
      for (const part of inner.split(',')) {
        const val = stripQuotes(part);
        if (val) paths.push(val);
      }
      break;
    }
    if (rest && !rest.startsWith('#')) {
      const val = stripQuotes(rest.replace(/\\s+#.*$/, ''));
      if (val) paths.push(val);
      break;
    }
    for (let j = i + 1; j < fm.length; j++) {
      const itemLine = fm[j];
      if (!itemLine.trim() || itemLine.trim().startsWith('#')) continue;
      const itemMatch = /^\\s*-\\s+(.+)$/.exec(itemLine);
      if (!itemMatch) break;
      const val = stripQuotes(itemMatch[1].replace(/\\s+#.*$/, ''));
      if (val) paths.push(val);
    }
    break;
  }
  return paths;
}

function normalizePattern(p) {
  let s = p.replace(/\\\\/g, '/').trim();
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/^\\/+/, '').replace(/\\/\\*\\*$/, '').replace(/\\/\\*$/, '').replace(/\\/+$/, '');
  return s;
}

function normalizeQueryPath(file, ws) {
  let s = file.trim();
  if (path.isAbsolute(s) || /^[A-Za-z]:[\\\\/]/.test(s)) {
    s = path.relative(ws.repoRoot, path.resolve(s));
  }
  s = s.replace(/\\\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/^\\/+/, '').replace(/\\/+$/, '');
  return s;
}

function listLeafFiles(docsRoot) {
  if (!fs.existsSync(docsRoot)) return [];
  const out = [];
  const walk = (cur, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.name || e.name.startsWith('.')) continue;
      const rel = prefix ? \`\${prefix}/\${e.name}\` : e.name;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        walk(full, rel);
      } else if (e.isFile() && e.name.endsWith('.md') && e.name !== 'index.md') {
        out.push({ rel, abs: full });
      }
    }
  };
  walk(docsRoot, '');
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function collectIndexFiles(docsRoot) {
  if (!fs.existsSync(docsRoot)) return [];
  const files = [];
  const rootIdx = path.join(docsRoot, 'index.md');
  if (fs.existsSync(rootIdx)) {
    try {
      if (fs.statSync(rootIdx).isFile()) files.push({ rel: 'index.md', abs: rootIdx });
    } catch {
      // ignore
    }
  }
  let entries = [];
  try {
    entries = fs.readdirSync(docsRoot, { withFileTypes: true });
  } catch {
    return files;
  }
  const domains = entries
    .filter((e) => e.isDirectory() && e.name && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
  for (const d of domains) {
    const idx = path.join(docsRoot, d, 'index.md');
    if (fs.existsSync(idx)) {
      try {
        if (fs.statSync(idx).isFile()) files.push({ rel: \`\${d}/index.md\`, abs: idx });
      } catch {
        // ignore
      }
    }
  }
  return files;
}

async function runCheck(ws, { silent = false } = {}) {
  const indexFiles = collectIndexFiles(ws.docsRoot);
  if (indexFiles.length === 0) {
    if (!silent) console.log('未找到 docs/hello 索引文件。');
    return;
  }
  const overItems = [];
  for (const f of indexFiles) {
    let text;
    try {
      text = fs.readFileSync(f.abs, 'utf8');
    } catch {
      continue;
    }
    const chars = countChars(text);
    const over = chars > HELLO_INDEX_LIMIT;
    if (!silent) {
      console.log(\`- \${f.rel}：\${chars} / \${HELLO_INDEX_LIMIT} 字（\${over ? '超限' : '正常'}）\`);
    }
    if (over) overItems.push({ rel: f.rel, chars });
  }
  // 索引超字数是程序判定的系统信号：不能走 report（sys.* 拒绝外部上报），由服务端收到 check 事件后内部记 sys.index_overflow
  if (overItems.length) await postEvent(ws, 'check', { over: overItems, hit: false });
}

function formatLeafOutput(ws, rel, content) {
  const parts = [\`=== \${rel} ===\`, content.replace(/\\r\\n/g, '\\n').trimEnd()];
  const paths = parseFrontmatterPaths(content);
  if (ws.isGit && paths.length > 0) {
    const log = gitOut(['log', '-n', '5', '--oneline', '--', ...paths], ws.repoRoot);
    if (log) {
      parts.push('--- 最近提交（git log -n 5）---', log);
    }
  }
  return parts.join('\\n');
}

function usage(exitCode = 0) {
  const msg = [
    '用法: cosyee-hello <命令> [参数]',
    '  root                                              输出当前项目第一层索引（docs/hello/index.md）',
    '  open <domain…>                                    批量输出第二层领域索引（最多 3 个）',
    '  read <domain/leaf…>                               批量输出叶子及关联路径最近 5 条 git 记录（最多 3 个）',
    '  read --path <file>                                按叶子 paths 前缀直达匹配叶子（最长前缀优先）',
    '  miss --query <q> --walked <路径> --found <文件…>   上报知识库未命中',
    '  section <skill>                                   输出指定内置技能的当前项目分节',
    '  check                                             检查第一/二层索引字数并上报超限项',
  ].join('\\n');
  process.stderr.write(msg + '\\n');
  process.exit(exitCode);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === '-h' || cmd === '--help') usage(cmd ? 0 : 2);

  const ws = resolveWorkspace();

  if (cmd === 'root') {
    const rootFile = path.join(ws.docsRoot, 'index.md');
    if (!fs.existsSync(rootFile)) {
      console.log(
        \`当前项目尚未初始化 docs/hello/index.md；可新建该文件，按「- 领域关键词：一句话」格式记录各领域入口（≤\${HELLO_INDEX_LIMIT} 字）。\`,
      );
      return;
    }
    const content = fs.readFileSync(rootFile, 'utf8').replace(/\\r\\n/g, '\\n');
    process.stdout.write(content.endsWith('\\n') ? content : content + '\\n');
    await postEvent(ws, 'root');
    await runCheck(ws, { silent: true });
    return;
  }

  if (cmd === 'open') {
    const domains = args.slice(1).filter(Boolean);
    if (domains.length === 0) {
      process.stderr.write('请提供至少 1 个领域名，例如：cosyee-hello open auth\\n');
      process.exit(2);
    }
    if (domains.length > MAX_BATCH) {
      process.stderr.write(\`每次最多打开 \${MAX_BATCH} 个领域，请缩小范围后重试。\\n\`);
      process.exit(2);
    }
    const blocks = [];
    for (const raw of domains) {
      const domain = raw.replace(/\\\\/g, '/').replace(/^\\/+|\\/+$/g, '');
      if (!isSafeSegment(domain)) {
        blocks.push(\`非法领域名：\${raw}\`);
        continue;
      }
      const idxPath = path.join(ws.docsRoot, domain, 'index.md');
      if (!fs.existsSync(idxPath)) {
        blocks.push(\`未找到领域索引：\${domain}/index.md\`);
        continue;
      }
      const content = fs.readFileSync(idxPath, 'utf8').replace(/\\r\\n/g, '\\n').trimEnd();
      blocks.push(\`=== \${domain}/index.md ===\\n\${content}\`);
    }
    console.log(blocks.join('\\n\\n'));
    await postEvent(ws, 'open', { args: domains.join(' ') });
    await runCheck(ws, { silent: true });
    return;
  }

  if (cmd === 'read') {
    const rest = args.slice(1);
    let targetPath = '';
    const leaves = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--path' && rest[i + 1]) {
        targetPath = rest[++i];
      } else if (a.startsWith('--path=')) {
        targetPath = a.slice('--path='.length);
      } else if (a === '--path') {
        process.stderr.write('请为 --path 提供文件路径。\\n');
        process.exit(2);
      } else {
        leaves.push(a);
      }
    }

    if (targetPath) {
      const normFile = normalizeQueryPath(targetPath, ws);
      if (!normFile) {
        process.stderr.write('请提供有效的文件路径。\\n');
        process.exit(2);
      }
      const allLeaves = listLeafFiles(ws.docsRoot);
      const matches = [];
      for (const leaf of allLeaves) {
        let content;
        try {
          content = fs.readFileSync(leaf.abs, 'utf8');
        } catch {
          continue;
        }
        const patterns = parseFrontmatterPaths(content).map(normalizePattern).filter(Boolean);
        let bestLen = -1;
        for (const pat of patterns) {
          if (normFile === pat || normFile.startsWith(pat + '/')) {
            if (pat.length > bestLen) bestLen = pat.length;
          }
        }
        if (bestLen >= 0) {
          matches.push({ rel: leaf.rel, content, score: bestLen });
        }
      }
      if (matches.length === 0) {
        console.log(\`未找到与路径「\${normFile}」匹配的叶子；可先用 root / open 按领域查找，完成后用 miss 上报。\`);
        await postEvent(ws, 'read', { args: \`--path \${normFile}\`, hit: false });
        return;
      }
      matches.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
      const selected = matches.slice(0, MAX_BATCH);
      console.log(selected.map((m) => formatLeafOutput(ws, m.rel, m.content)).join('\\n\\n'));
      await postEvent(ws, 'read', {
        args: \`--path \${normFile}\`,
        leaves: selected.map((m) => m.rel),
        paths: leafPathsOf(selected),
      });
      return;
    }

    if (leaves.length === 0) {
      process.stderr.write('请提供至少 1 个叶子路径（如 domain/leaf）或使用 --path <文件>。\\n');
      process.exit(2);
    }
    if (leaves.length > MAX_BATCH) {
      process.stderr.write(\`每次最多读取 \${MAX_BATCH} 个叶子，请缩小范围后重试。\\n\`);
      process.exit(2);
    }

    const blocks = [];
    const readOk = [];
    for (const raw of leaves) {
      let rel = raw.replace(/\\\\/g, '/').trim();
      while (rel.startsWith('./')) rel = rel.slice(2);
      if (rel.startsWith('docs/hello/')) rel = rel.slice('docs/hello/'.length);
      if (!rel.endsWith('.md')) rel += '.md';
      if (!isSafeRelPath(rel)) {
        blocks.push(\`非法叶子路径：\${raw}\`);
        continue;
      }
      const abs = path.join(ws.docsRoot, ...rel.split('/'));
      if (!isWithinDir(ws.docsRoot, abs) || !fs.existsSync(abs)) {
        blocks.push(\`未找到叶子：\${rel}\`);
        continue;
      }
      const content = fs.readFileSync(abs, 'utf8');
      readOk.push({ rel, content });
      blocks.push(formatLeafOutput(ws, rel, content));
    }
    console.log(blocks.join('\\n\\n'));
    await postEvent(ws, 'read', {
      args: leaves.join(' '),
      leaves: readOk.map((m) => m.rel),
      paths: leafPathsOf(readOk),
      hit: readOk.length > 0,
    });
    return;
  }

  if (cmd === 'miss') {
    const rest = args.slice(1);
    let query = '';
    const walkedParts = [];
    const foundParts = [];
    let mode = '';
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--query') {
        mode = 'query';
      } else if (a.startsWith('--query=')) {
        query = a.slice('--query='.length);
        mode = '';
      } else if (a === '--walked') {
        mode = 'walked';
      } else if (a.startsWith('--walked=')) {
        walkedParts.push(a.slice('--walked='.length));
        mode = '';
      } else if (a === '--found') {
        mode = 'found';
      } else if (a.startsWith('--found=')) {
        foundParts.push(a.slice('--found='.length));
        mode = '';
      } else if (mode === 'query') {
        query = query ? \`\${query} \${a}\` : a;
      } else if (mode === 'walked') {
        walkedParts.push(a);
      } else if (mode === 'found') {
        foundParts.push(a);
      }
    }
    query = query.trim();
    if (!query) {
      process.stderr.write('请提供 --query <问题描述>。\\n');
      process.exit(2);
    }
    const walked = walkedParts.join(' ').trim();
    // 页脚写的是「逗号分隔」：一个参数里的多个路径按逗号拆开，与空格分隔的多个参数等价
    const found = foundParts.flatMap((p) => p.split(',')).map((p) => p.trim()).filter(Boolean);
    // 转发到统一上报接口 point=hello.miss：字段校验（found 路径须存在）在服务端做
    await postReport({
      point: 'hello.miss',
      fields: { query, ...(walked ? { walked } : {}), ...(found.length ? { found: found.join('\\n') } : {}) },
      ...((process.env.COSYEE_SESSION_ID || '').trim() ? { sessionId: process.env.COSYEE_SESSION_ID.trim() } : {}),
      ...((process.env.COSYEE_TASK_ID || '').trim() ? { taskId: process.env.COSYEE_TASK_ID.trim() } : {}),
      cwd: ws.baseDir,
    });
    await postEvent(ws, 'miss', { args: query, hit: false });
    console.log(\`已上报未命中记录（target: hello:\${ws.wsKey}）。\`);
    return;
  }

  if (cmd === 'section') {
    const rawSkill = (args[1] || '').trim();
    if (!rawSkill) {
      process.stderr.write('请提供技能名，例如：cosyee-hello section browser\\n');
      process.exit(2);
    }
    const shortName = rawSkill.startsWith('cosyee:') ? rawSkill.slice('cosyee:'.length) : rawSkill;
    const skillDir = SKILL_DIR_BY_NAME[shortName];
    const assetsRoot = (process.env.COSYEE_USER_ASSETS_ROOT || '').trim();
    if (!skillDir || !assetsRoot) return;
    const filePath = path.join(assetsRoot, skillDir, 'projects', \`\${ws.wsKey}.md\`);
    const content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').replace(/\\r\\n/g, '\\n').trim() : '';
    await postEvent(ws, 'section', { args: shortName, hit: Boolean(content) });
    if (!content) return;
    const out = /^#{1,6}\\s/.test(content) ? content : \`## 本项目补充\\n\\n\${content}\`;
    process.stdout.write(out + '\\n');
    return;
  }

  if (cmd === 'check') {
    await runCheck(ws, { silent: false });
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

/** 生成（或刷新）hello 插件文件到共享插件目录 */
export function ensureHelloPlugin(o: HelloPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const nodeBin = posixPath(o.nodePath ?? process.execPath, platform);
  const isElectron = o.isElectron ?? Boolean(process.versions.electron);
  const rawAssetsRoot = o.assetsRoot !== undefined ? o.assetsRoot : userAssetsRoot();
  const assetsRoot = rawAssetsRoot ? posixPath(rawAssetsRoot, platform) : null;
  const rawApiFile = o.agentApiFile !== undefined ? o.agentApiFile : defaultAgentApiFile();
  const agentApiFile = rawApiFile ? posixPath(rawApiFile, platform) : null;

  const cliScript = path.join(o.pluginDir, 'bin', 'cosyee-hello.mjs');
  const wrapper = helloWrapperPath(o.pluginDir);

  writeIfChanged(cliScript, helloCliSource(agentApiFile, assetsRoot), 0o644);
  writeIfChanged(
    wrapper,
    helloWrapperScript({ nodeBin, cliScript: posixPath(cliScript, platform), isElectron, assetsRoot, agentApiFile }),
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
    dir: 'hello',
    target: path.join(o.pluginDir, 'skills', HELLO_SKILL_NAME),
    vars: { W: agentCommand({ mjs: cliScript, fallback: shq(posixPath(wrapper, platform)) }) },
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
