#!/usr/bin/env node
// 读写委派后端禁用名单覆盖，以及记录探测版本：get | set <json|@file> | probe <backend>
import fs from 'node:fs';
import { BACKENDS, callAgentApi } from './lib.mjs';

function fail(reason) {
  process.stdout.write(JSON.stringify({ ok: false, reason }) + '\n');
  process.exit(1);
}

const args = process.argv.slice(2);
const cmd = args[0];

if (!cmd || cmd === '-h' || cmd === '--help') {
  process.stderr.write(
    [
      '用法: node tuning.mjs <子命令>',
      '  get                   读取当前覆盖与各后端默认/锁定/生效名单',
      '  set <json|@file>      整体替换 { extraDenied, allowed }',
      '  probe <backend>       记录该后端本次探测时的 CLI 版本',
    ].join('\n') + '\n',
  );
  process.exit(cmd ? 0 : 2);
}

try {
  if (cmd === 'get') {
    const res = await callAgentApi('GET', '/api/delegate/agent/tuning');
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (cmd === 'set') {
    const arg = args[1];
    if (!arg) fail('缺少 JSON 参数（可传 JSON 字符串、@文件路径 或 - 从 stdin 读取）');
    let raw;
    if (arg === '-') raw = fs.readFileSync(0, 'utf8');
    else if (arg.startsWith('@')) raw = fs.readFileSync(arg.slice(1), 'utf8');
    else raw = arg;
    let body;
    try {
      body = JSON.parse(raw);
    } catch (e) {
      fail(`JSON 解析失败：${e instanceof Error ? e.message : String(e)}`);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      fail('body 必须是 JSON 对象，格式为 { extraDenied: {...}, allowed: {...} }');
    }
    const res = await callAgentApi('POST', '/api/delegate/agent/tuning', body);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (cmd === 'probe') {
    const backend = args[1];
    if (!backend || !BACKENDS.includes(backend)) {
      fail(`无效后端 "${backend || ''}"，可选值：${BACKENDS.join(', ')}`);
    }
    const res = await callAgentApi('POST', '/api/delegate/agent/probe', { backend });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    fail(`未知子命令 "${cmd}"，可用：get | set | probe`);
  }
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
