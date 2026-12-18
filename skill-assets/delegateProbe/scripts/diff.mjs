#!/usr/bin/env node
// 与基线（~/.cosyee/delegate-probe/<backend>.json）对比首请求摘要，支持 --save 更新基线
import fs from 'node:fs';
import path from 'node:path';
import { BACKENDS, baselinePath, diffSummaries } from './lib.mjs';

function fail(reason) {
  process.stdout.write(JSON.stringify({ ok: false, reason }) + '\n');
  process.exit(1);
}

const args = process.argv.slice(2);
let backend = '';
let summaryFile = '';
let save = false;
let baselineDir = null;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--save') {
    save = true;
  } else if (a === '--baseline-dir') {
    baselineDir = args[++i] || '';
  } else if (a === '-h' || a === '--help') {
    process.stderr.write('用法: node diff.mjs <backend> <summary.json|-> [--save] [--baseline-dir <dir>]\n');
    process.exit(0);
  } else if (!backend) {
    backend = a;
  } else if (!summaryFile) {
    summaryFile = a;
  }
}

if (!backend || !BACKENDS.includes(backend)) {
  fail(`无效后端 "${backend}"，可选值：${BACKENDS.join(', ')}`);
}
if (!summaryFile) {
  fail('缺少 summary.json 参数（可用 - 从 stdin 读取）');
}

let rawText;
try {
  rawText = summaryFile === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(summaryFile, 'utf8');
} catch (e) {
  fail(`无法读取摘要文件：${e instanceof Error ? e.message : String(e)}`);
}

let current;
try {
  current = JSON.parse(rawText);
} catch (e) {
  fail(`摘要 JSON 解析失败：${e instanceof Error ? e.message : String(e)}`);
}
if (!current || typeof current !== 'object' || current.ok === false) {
  fail(`摘要内容无效或探测失败：${current?.reason || 'unknown'}`);
}

const bPath = baselineDir ? baselinePath(backend, baselineDir) : baselinePath(backend);
let baseline = null;
try {
  if (fs.existsSync(bPath)) {
    baseline = JSON.parse(fs.readFileSync(bPath, 'utf8'));
  }
} catch {
  baseline = null;
}

const result = diffSummaries(baseline, { ...current, backend });
result.baselinePath = bPath;

if (save) {
  try {
    fs.mkdirSync(path.dirname(bPath), { recursive: true });
    fs.writeFileSync(bPath, JSON.stringify({ ...current, backend, savedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
    result.saved = true;
  } catch (e) {
    fail(`保存基线失败：${e instanceof Error ? e.message : String(e)}`);
  }
} else {
  result.saved = false;
}

process.stdout.write(JSON.stringify(result, null, 2) + '\n');
