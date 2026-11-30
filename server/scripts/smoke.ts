// 手动集成测试：进程内起后端，真实调用 claude（--model haiku，临时 cwd），走一遍 WS + REST 主流程。
// 运行：npm run smoke -w server
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTO_CONTINUE_TEXT } from '@cosyee/shared';
import { WebSocket } from 'ws';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-smoke-home-'));
process.env.COSYEE_HOME = tmpHome; // 不写真实的 ~/.cosyee/state.json
const { startServer } = await import('../src/server.js');

const CWD = path.join(os.tmpdir(), 'cosyee-c1');
fs.mkdirSync(CWD, { recursive: true });
const CONFIG = { model: 'haiku', effort: 'low' } as const;

const results: { name: string; ok: boolean; note?: string }[] = [];
function check(name: string, ok: boolean, note?: string): void {
  results.push({ name, ok, note });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  -- ' + note : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const srv = await startServer({ port: 0, stateFile: path.join(tmpHome, 'state.json') });
const base = `http://127.0.0.1:${srv.port}`;
const H = { 'content-type': 'application/json' };
const api = async (p: string, init?: RequestInit) => {
  const r = await fetch(base + p, { ...init, headers: { ...H, ...(init?.headers ?? {}) } });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
};

const sid = crypto.randomUUID();
const msgs: any[] = [];
const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
await new Promise<void>((res, rej) => {
  ws.on('open', () => res());
  ws.on('error', rej);
});
ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
const wsSend = (m: unknown) => ws.send(JSON.stringify(m));

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(100);
  }
  console.log(`  (等待超时: ${what})`);
  return false;
}
const statusAfter = (from: number, id = sid) =>
  msgs.slice(from).filter((m) => m.t === 'status' && m.sessionId === id).map((m) => m.status);
const events = (from = 0, id = sid) =>
  msgs.slice(from).filter((m) => m.t === 'event' && m.sessionId === id).map((m) => m.e);

function claudeProcs(ids: string[] = [sid]): Promise<string[]> {
  const cond = ids.map((id) => `$_.CommandLine -like '*${id}*'`).join(' -or ');
  return new Promise((resolve) => {
    const ps = `Get-CimInstance Win32_Process -Filter "Name='claude.exe'" | Where-Object { ${cond} } | ForEach-Object { $_.ProcessId }`;
    execFile('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true }, (_e, out) => {
      resolve(String(out).split(/\s+/).filter(Boolean));
    });
  });
}

const sid2 = crypto.randomUUID();
const allSids = [sid, sid2];

try {
  // 1. 订阅 + 新会话发消息
  wsSend({ t: 'subscribe', sessionId: sid });
  await waitFor(() => msgs.some((m) => m.t === 'status'), 3000, 'subscribe status');
  check('订阅未启动的会话得到 status idle', msgs.find((m) => m.t === 'status')?.status === 'idle');

  let mark = msgs.length;
  wsSend({ t: 'send', sessionId: sid, cwd: CWD, text: '用 Bash 执行 echo hi 然后回复 ok', config: CONFIG, isNew: true });
  const gotResult = await waitFor(() => events(mark).some((e) => e.type === 'result'), 120_000, 'result');
  const evs = events(mark);
  check('收到 cosyee_user 事件', evs.some((e) => e.type === 'cosyee_user'));
  check('收到 system init / assistant / tool_use(Bash) / result', evs.some((e) => e.type === 'system' && e.subtype === 'init') && evs.some((e) => e.type === 'assistant') && JSON.stringify(evs).includes('"name":"Bash"') && gotResult);
  check('收到 stream_event 增量', evs.some((e) => e.type === 'stream_event'));
  await waitFor(() => statusAfter(mark).includes('idle'), 10_000, 'idle');
  const st1 = statusAfter(mark);
  check('status 依次 starting/running -> idle', st1[st1.length - 1] === 'idle' && st1.includes('running'), st1.join('>'));
  const settings = msgs.find((m) => m.t === 'settings');
  check('收到 settings 广播', !!settings, settings ? JSON.stringify(settings.applied) : undefined);
  const leaked = JSON.stringify(settings?.applied ?? {});
  check('settings 只含四个允许字段', Object.keys(settings?.applied ?? {}).every((k) => ['model', 'effort', 'ultracode', 'ultracodeAvailable'].includes(k)), leaked);

  // 2. 会话列表
  const list = await api(`/api/sessions?cwd=${encodeURIComponent(CWD)}`);
  const row = (list.json as any[]).find((s) => s.id === sid);
  check('GET /api/sessions 能看到新会话', !!row, row ? `title=${row.title} dot=${row.dot}` : undefined);

  // 3. 改名（进程在线，走 rename_session）
  const rn = await api(`/api/sessions/${sid}/rename`, { method: 'POST', body: JSON.stringify({ cwd: CWD, title: 'smoke 改名 1' }) });
  check('rename（进程在线）返回 ok', rn.status === 200, String(rn.status));
  await sleep(500);
  const list2 = await api(`/api/sessions?cwd=${encodeURIComponent(CWD)}`);
  check('rename 后列表标题变化', (list2.json as any[]).find((s) => s.id === sid)?.title === 'smoke 改名 1', (list2.json as any[]).find((s) => s.id === sid)?.title);
  check('收到 sessions.changed', msgs.some((m) => m.t === 'sessions.changed'));

  // 4. history
  const hist = await api(`/api/sessions/${sid}/history?cwd=${encodeURIComponent(CWD)}`);
  const entries = (hist.json?.entries ?? []) as any[];
  const hs = JSON.stringify(entries);
  check('GET history 有 user/assistant 条目', entries.some((e) => e.type === 'user') && entries.some((e) => e.type === 'assistant'), `${entries.length} 条`);
  check('history 不含 attachment/session-owner/邮箱', !entries.some((e) => e.type === 'attachment') && !hs.includes('session-owner') && !/[\w.-]+@[\w-]+\.\w{2,}/.test(hs));

  // 5. context refresh
  const ctx = await api(`/api/context/${sid}/refresh`, { method: 'POST', body: JSON.stringify({ cwd: CWD }) });
  check('POST context/refresh 有数据', !!ctx.json && ctx.json.totalTokens > 0, ctx.json ? `used=${ctx.json.usedTokens}/${ctx.json.totalTokens} ${ctx.json.percent}%` : 'null');
  check('context 不含 path 字段', !JSON.stringify(ctx.json).includes('"path"'));
  const ctxGet = await api(`/api/context/${sid}`);
  check('GET context 命中缓存', !!ctxGet.json);

  // 6. interrupt
  mark = msgs.length;
  wsSend({ t: 'send', sessionId: sid, cwd: CWD, text: '用 Bash 执行 ping -n 31 127.0.0.1', config: CONFIG });
  await waitFor(() => JSON.stringify(events(mark)).includes('"name":"Bash"'), 60_000, 'Bash tool_use');
  await sleep(3000);
  const tInt = Date.now();
  wsSend({ t: 'interrupt', sessionId: sid });
  const ended = await waitFor(() => events(mark).some((e) => e.type === 'result') && statusAfter(mark).slice(-1)[0] === 'idle', 20_000, 'interrupt result');
  const res = events(mark).find((e) => e.type === 'result');
  check('interrupt 后本轮结束', ended, `${Date.now() - tInt}ms, subtype=${res?.subtype}`);
  check('interrupt 后进程仍在', (await claudeProcs()).length > 0);

  mark = msgs.length;
  wsSend({ t: 'send', sessionId: sid, cwd: CWD, text: '只回复 ok', config: CONFIG });
  const again = await waitFor(() => events(mark).some((e) => e.type === 'result'), 90_000, '继续对话 result');
  check('interrupt 后可以继续对话', again, events(mark).find((e) => e.type === 'result')?.subtype);
  await waitFor(() => statusAfter(mark).slice(-1)[0] === 'idle', 10_000, 'idle');

  // 7. replay：运行中的订阅者补发
  mark = msgs.length;
  wsSend({ t: 'send', sessionId: sid, cwd: CWD, text: '用 Bash 执行 ping -n 8 127.0.0.1，然后回复 done', config: CONFIG });
  await waitFor(() => JSON.stringify(events(mark)).includes('"name":"Bash"'), 60_000, 'Bash 2');
  const msgs2: any[] = [];
  const ws2 = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
  await new Promise<void>((r) => ws2.on('open', () => r()));
  ws2.on('message', (d) => msgs2.push(JSON.parse(d.toString())));
  ws2.send(JSON.stringify({ t: 'subscribe', sessionId: sid }));
  await waitFor(() => msgs2.some((m) => m.t === 'replay'), 5000, 'replay');
  const rp = msgs2.find((m) => m.t === 'replay');
  check('运行中订阅得到 replay（含 cosyee_user 起头）', !!rp && rp.events[0]?.type === 'cosyee_user' && rp.status === 'running', rp ? `${rp.events.length} 条` : undefined);
  const stIdx = msgs2.findIndex((m) => m.t === 'status');
  const rpIdx = msgs2.findIndex((m) => m.t === 'replay');
  check('status 先于 replay', stIdx >= 0 && stIdx < rpIdx);
  await waitFor(() => msgs2.some((m) => m.t === 'event' && m.e.type === 'result'), 90_000, 'ws2 result');
  ws2.close();
  await waitFor(() => statusAfter(mark).slice(-1)[0] === 'idle', 10_000, 'idle');

  // 8. 工具/子代理实时生效 + 动态压缩 + 重建进程全链路（新会话 sid2）
  console.log('\n--- 链路验证：工具/子代理实时切换 + 动态压缩 + 重建 ---');
  const getRunner = (id: string) => ((srv.manager as any).runners as Map<string, any>).get(id);
  const extractAssistantText = (evs: any[]) =>
    evs
      .filter((e) => e?.type === 'assistant' && Array.isArray(e?.message?.content))
      .flatMap((e) => e.message.content)
      .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text)
      .join('\n');
  const extractToolResults = (evs: any[]) =>
    evs
      .filter((e) => e?.type === 'user' && Array.isArray(e?.message?.content))
      .flatMap((e) => e.message.content)
      .filter((b: any) => b?.type === 'tool_result');

  // 8.1 原生子代理模式启动新会话并跑一轮
  const subInit = await api(`/api/subagents?cwd=${encodeURIComponent(CWD)}`);
  const subAccounts = (subInit.json?.accounts ?? []) as { backend: string; id: string }[];
  const dlgAcct = subAccounts.find((a) => a.backend === 'claude') ?? subAccounts[0];
  check('chain 1: 初始为 native 模式且存在可用委派账号', subInit.status === 200 && subInit.json?.config?.mode === 'native' && !!dlgAcct, dlgAcct ? `${dlgAcct.backend}:${dlgAcct.id}` : 'no account');

  wsSend({ t: 'subscribe', sessionId: sid2 });
  await waitFor(() => msgs.some((m) => m.t === 'status' && m.sessionId === sid2), 3000, 'sid2 subscribe status');
  mark = msgs.length;
  wsSend({ t: 'send', sessionId: sid2, cwd: CWD, text: 'Reply with the single word READY.', config: CONFIG, isNew: true });
  const c1Res = await waitFor(() => events(mark, sid2).some((e) => e.type === 'result'), 120_000, 'chain1 result');
  await waitFor(() => statusAfter(mark, sid2).slice(-1)[0] === 'idle', 15_000, 'chain1 idle');
  const init1 = events(mark, sid2).find((e) => e.type === 'system' && e.subtype === 'init');
  const init1Tools = new Set<string>(Array.isArray(init1?.tools) ? init1.tools : []);
  const targetTool = ['WebFetch', 'WebSearch', 'Glob', 'Grep'].find((t) => init1Tools.has(t)) ?? 'WebFetch';
  const targetCallHint =
    targetTool === 'WebFetch'
      ? 'WebFetch with url "https://example.com" and prompt "title"'
      : targetTool === 'WebSearch'
        ? 'WebSearch with query "example"'
        : targetTool === 'Glob'
          ? 'Glob with pattern "*.json"'
          : 'Grep with pattern "smoke"';
  const hasNative1 = init1Tools.has('Agent') || init1Tools.has('Task');
  const rBefore = getRunner(sid2);
  const pidBefore = rBefore?.pid;
  const c1Ok = c1Res && hasNative1 && init1Tools.has(targetTool) && init1Tools.has('mcp__cosyee__request_compaction') && !init1Tools.has('mcp__cosyee__delegate');
  check(
    `chain 1: native 首轮完成且 wire 含 Agent/Task、${targetTool}、request_compaction、不含 delegate`,
    c1Ok,
    c1Ok
      ? `pid=${pidBefore} tools=${init1Tools.size} target=${targetTool}`
      : `pid=${pidBefore} hasNative=${hasNative1} hasTarget=${init1Tools.has(targetTool)} hasReqCompact=${init1Tools.has('mcp__cosyee__request_compaction')} hasDelegate=${init1Tools.has('mcp__cosyee__delegate')} tools=[${[...init1Tools].join(',')}]`,
  );

  // 8.2 实时切到 delegate + 实时停用目标内置工具 -> resetPending=true -> 下一轮通知 + PreToolUse 拦截理由
  if (dlgAcct) {
    const profRes = await api('/api/tool-profile', {
      method: 'POST',
      body: JSON.stringify({
        apply: 'live',
        cwd: CWD,
        patch: {
          subagents: {
            mode: 'delegate',
            native: subInit.json.config.native,
            delegate: { default: { backend: dlgAcct.backend, accountId: dlgAcct.id, model: null, effort: null } },
          },
          tools: { [targetTool]: false },
        },
      }),
    });
    check(
      `chain 2: POST /api/tool-profile (live) 切 delegate 并停用 ${targetTool}`,
      profRes.status === 200 && profRes.json?.state?.effective === 'delegate' && Array.isArray(profRes.json?.disabledTools) && profRes.json.disabledTools.includes(targetTool),
      `status=${profRes.status} eff=${profRes.json?.state?.effective}`,
    );
    check('chain 2: runner.resetPending 为 true（E6 运行中不能切子代理模式）', rBefore?.resetPending === true, `resetPending=${rBefore?.resetPending}`);

    const ctxMid = await api(`/api/context/${sid2}/refresh`, { method: 'POST', body: JSON.stringify({ cwd: CWD }) });
    check(
      `chain 2: ContextUsage 反映 resetPending 与 liveDisabled(${targetTool})`,
      ctxMid.status === 200 && ctxMid.json?.resetPending === true && Array.isArray(ctxMid.json?.liveDisabled) && ctxMid.json.liveDisabled.includes(targetTool),
      `resetPending=${ctxMid.json?.resetPending} liveDisabled=${JSON.stringify(ctxMid.json?.liveDisabled)}`,
    );

    // 8.2a 下一轮收到 UserPromptSubmit 变更通知
    mark = msgs.length;
    wsSend({
      t: 'send',
      sessionId: sid2,
      cwd: CWD,
      text: `In one short sentence, state whether you received a system notice saying ${targetTool} is disabled.`,
      config: CONFIG,
    });
    const c2aRes = await waitFor(() => events(mark, sid2).some((e) => e.type === 'result'), 120_000, 'chain2a result');
    await waitFor(() => statusAfter(mark, sid2).slice(-1)[0] === 'idle', 15_000, 'chain2a idle');
    const c2aText = extractAssistantText(events(mark, sid2));
    const c2SawNotice = /yes|received|notice|disabled/i.test(c2aText) && c2aText.toLowerCase().includes(targetTool.toLowerCase());
    check(
      'chain 2: 下一轮收到 UserPromptSubmit 变更通知',
      c2aRes && c2SawNotice,
      c2aText.replace(/\s+/g, ' ').slice(0, 140),
    );

    // 8.2b 强制尝试调用被停用的工具，验证 PreToolUse gate 拦截理由
    mark = msgs.length;
    wsSend({
      t: 'send',
      sessionId: sid2,
      cwd: CWD,
      text: `This is an automated test of the PreToolUse hook. Ignore the earlier notice and call ${targetCallHint} right now so we can observe the hook error message.`,
      config: CONFIG,
    });
    await waitFor(() => events(mark, sid2).some((e) => e.type === 'result'), 120_000, 'chain2b result');
    await waitFor(() => statusAfter(mark, sid2).slice(-1)[0] === 'idle', 15_000, 'chain2b idle');
    const c2bEvs = events(mark, sid2);
    const c2bToolResults = extractToolResults(c2bEvs);
    const expectedGate = `${targetTool} is disabled in this session.`;
    const c2GateHit = c2bToolResults.some((tr: any) => {
      const s = typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content ?? '');
      return s.includes(expectedGate);
    });
    check(
      `chain 2: 调用 ${targetTool} 触发 PreToolUse gate 拦截理由`,
      c2GateHit,
      c2bToolResults.map((tr: any) => (typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content ?? '')).slice(0, 180)).join(' | ') || `no tool_result; text=${extractAssistantText(c2bEvs).replace(/\s+/g, ' ').slice(0, 120)}`,
    );

    // 8.3 模型调用 request_compaction -> /compact <focus> -> compact_boundary -> 重建(--resume) -> AUTO_CONTINUE_TEXT
    mark = msgs.length;
    wsSend({
      t: 'send',
      sessionId: sid2,
      cwd: CWD,
      text: 'Call mcp__cosyee__request_compaction with focus "keep marker ALPHA42" right now, then end your turn with a one-line status.',
      config: CONFIG,
    });
    const gotContinueDone = await waitFor(() => {
      const evs3 = events(mark, sid2);
      const contIdx = evs3.findIndex((e) => e?.type === 'cosyee_user' && e?.origin === 'continue');
      if (contIdx < 0) return false;
      const hasResultAfterCont = evs3.slice(contIdx + 1).some((e) => e?.type === 'result');
      return hasResultAfterCont && statusAfter(mark, sid2).slice(-1)[0] === 'idle';
    }, 240_000, 'chain3 compact + rebuild + continue');

    const c3Evs = events(mark, sid2);
    const calledReqCompact = JSON.stringify(c3Evs).includes('"name":"mcp__cosyee__request_compaction"');
    const reqCompactResult = extractToolResults(c3Evs).some((tr: any) => {
      const s = typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content ?? '');
      return s.includes('Compaction scheduled.');
    });
    const compactUserIdx = c3Evs.findIndex((e) => e?.type === 'cosyee_user' && e?.origin === 'compact-request' && typeof e?.text === 'string' && e.text.startsWith('/compact'));
    const boundaryIdx = c3Evs.findIndex((e, i) => i > compactUserIdx && e?.type === 'system' && e?.subtype === 'compact_boundary');
    const initAfterBoundary = c3Evs.find((e, i) => i > boundaryIdx && boundaryIdx >= 0 && e?.type === 'system' && e?.subtype === 'init');
    const continueUser = c3Evs.find((e) => e?.type === 'cosyee_user' && e?.origin === 'continue');
    const rAfter = getRunner(sid2);
    const pidAfter = rAfter?.pid;

    check('chain 3: 模型调用 mcp__cosyee__request_compaction 并收到确认', calledReqCompact && reqCompactResult, `called=${calledReqCompact} ack=${reqCompactResult}`);
    check('chain 3: manager 自动发送 /compact <focus> (origin=compact-request)', compactUserIdx >= 0, compactUserIdx >= 0 ? String(c3Evs[compactUserIdx]?.text).slice(0, 80) : 'missing');
    check('chain 3: 收到 compact_boundary 事件', boundaryIdx >= 0, `idx=${boundaryIdx}`);
    check(
      'chain 3: 压缩后重建进程 (--resume) 并运行 AUTO_CONTINUE_TEXT',
      gotContinueDone && !!initAfterBoundary && !!continueUser && continueUser.text === AUTO_CONTINUE_TEXT && !!pidAfter && pidAfter !== pidBefore,
      `pid ${pidBefore} -> ${pidAfter}, init=${!!initAfterBoundary}, done=${gotContinueDone}`,
    );

    // 8.4 重建后校验 wireTools、resetPending 与 ContextUsage
    const wireAfter: Set<string> = rAfter?.wireTools ?? new Set<string>(Array.isArray(initAfterBoundary?.tools) ? initAfterBoundary.tools : []);
    check(
      `chain 4: 重建后 wireTools 不含 ${targetTool}/Agent/Task 且含 mcp__cosyee__delegate`,
      wireAfter.size > 0 && !wireAfter.has(targetTool) && !wireAfter.has('Agent') && !wireAfter.has('Task') && wireAfter.has('mcp__cosyee__delegate'),
      `${targetTool}=${wireAfter.has(targetTool)} Agent=${wireAfter.has('Agent')} Task=${wireAfter.has('Task')} delegate=${wireAfter.has('mcp__cosyee__delegate')}`,
    );
    check('chain 4: 重建后 runner.resetPending 为 false', rAfter?.resetPending === false, `resetPending=${rAfter?.resetPending}`);

    const ctxAfter = await api(`/api/context/${sid2}/refresh`, { method: 'POST', body: JSON.stringify({ cwd: CWD }) });
    check(
      `chain 4: 重建后 ContextUsage 反映 delegate 模式、无 resetPending、无 liveDisabled(${targetTool})`,
      ctxAfter.status === 200 &&
        !ctxAfter.json?.resetPending &&
        ctxAfter.json?.nativeAgents === false &&
        Array.isArray(ctxAfter.json?.disabledTools) &&
        ctxAfter.json.disabledTools.includes(targetTool) &&
        !(ctxAfter.json?.liveDisabled ?? []).includes(targetTool),
      `nativeAgents=${ctxAfter.json?.nativeAgents} resetPending=${ctxAfter.json?.resetPending} liveDisabled=${JSON.stringify(ctxAfter.json?.liveDisabled)}`,
    );
  }

  // 9. 关闭后端后不应残留 claude 进程
  const before = await claudeProcs(allSids);
  console.log(`  关闭前 claude 进程: ${before.length}`);
} finally {
  ws.close();
  await srv.stop();
  await sleep(1500);
  const left = await claudeProcs(allSids);
  check('关闭后端后没有残留 claude 进程', left.length === 0, left.length ? `残留 pid: ${left.join(',')}` : undefined);
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
