// 动态压缩流水线（Step 6）单测：
// 覆盖 request flow、presend flow + 宿主暂存队列与撤回、同轮自动压缩消化请求、压缩失败/中断仍投递暂存消息、压缩后重建进程、以及清理逻辑。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_CONTINUE_TEXT, type ContextUsage, type CosyeeUserEvent, type QueueItem, type ServerMsg, type SessionConfig } from '@cosyee/shared';
import { type Client, Manager } from './claude/manager.js';
import type { Runner } from './claude/runner.js';
import { encodeCwd } from './paths.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { ToolProfiles } from './toolProfiles.js';
import { setUserAssetsRoot } from './evolve/userAssets.js';
import type { CavemanLevel } from './toolkit/caveman.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

const CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };

/**
 * 可控假 CLI：通过环境变量 FAKE_MODE 或消息内容驱动不同场景。
 * 收到 control_request 一律回 success；收到 user 消息时记录到 FAKE_LOG，并按约定回放事件。
 */
const FAKE_CLI = String.raw`
const fs = require('fs');
const argv = process.argv.slice(2);
const pid = process.pid;
fs.appendFileSync(process.env.FAKE_LOG, 'SPAWN ' + pid + ' ' + JSON.stringify(argv) + '\n');

let buf = '';
let mcpSeq = 0;
let holdCompact = false;
let compactReqId = null;

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }

    if (m.type === 'control_request') {
      const sub = m.request.subtype;
      if (sub === 'interrupt') {
        out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
        if (holdCompact) {
          holdCompact = false;
          out({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' });
        }
        continue;
      }
      let body = {};
      if (sub === 'get_context_usage') body = { categories: [], totalTokens: 1000, maxTokens: 200000, percentage: 1 };
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: body } });
      continue;
    }

    if (m.type === 'control_response') {
      // MCP request_compaction 返回后结束本轮
      if (compactReqId && m.response && m.response.request_id === compactReqId) {
        compactReqId = null;
        if (process.env.FAKE_AUTO_COMPACT === '1') {
          out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 90000, post_tokens: 15000 } });
        }
        out({ type: 'result', subtype: 'success', is_error: false });
      }
      continue;
    }

    if (m.type !== 'user') continue;
    const rawContent = m.message && m.message.content;
    const text = typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
        : '';
    const uuid = m.uuid || '';
    fs.appendFileSync(process.env.FAKE_LOG, 'USER ' + pid + ' ' + JSON.stringify({ uuid, text }) + '\n');
    const sdir = process.env.FAKE_SESSION_DIR;
    const sid = process.env.COSYEE_SESSION_ID;
    if (sdir && sid) {
      fs.mkdirSync(sdir, { recursive: true });
      fs.appendFileSync(require('path').join(sdir, sid + '.jsonl'), JSON.stringify({ type: 'user', uuid }) + '\n');
    }

    out({ type: 'system', subtype: 'init', tools: ['Bash', 'Read', 'NotebookEdit', 'mcp__cosyee__request_compaction'] });

    if (text.startsWith('/compact')) {
      const mode = process.env.FAKE_COMPACT_MODE || 'ok';
      if (mode === 'hold') {
        holdCompact = true;
        out({ type: 'system', subtype: 'status', status: 'compacting' });
        continue;
      }
      if (mode === 'fail') {
        out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'compact failed' });
        continue;
      }
      out({ type: 'system', subtype: 'status', status: 'compacting' });
      out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 80000, post_tokens: 12000 } });
      out({ type: 'result', subtype: 'success', is_error: false });
      continue;
    }

    if (text === 'TRIGGER_REQUEST_COMPACT' || text === 'TRIGGER_AUTO_COMPACT' || text.startsWith('【缓存即将过期】')) {
      if (text === 'TRIGGER_AUTO_COMPACT') process.env.FAKE_AUTO_COMPACT = '1';
      else process.env.FAKE_AUTO_COMPACT = '0';
      const tuId = 'tu_rc_' + (++mcpSeq);
      out({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: tuId, name: 'mcp__cosyee__request_compaction', input: { focus: 'keep plan\nnext: step B' } }],
          usage: { input_tokens: 70000, output_tokens: 500 },
        },
      });
      compactReqId = 'mcp_' + mcpSeq;
      out({
        type: 'control_request',
        request_id: compactReqId,
        request: {
          subtype: 'mcp_message',
          server_name: 'cosyee',
          message: {
            jsonrpc: '2.0',
            id: mcpSeq,
            method: 'tools/call',
            params: { name: 'request_compaction', arguments: { focus: 'keep plan\nnext: step B' }, _meta: { toolUseId: tuId } },
          },
        },
      });
      continue;
    }

    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 100 } } });
    out({ type: 'result', subtype: 'success', is_error: false });
  }
});
`;

interface TestEnv {
  tmp: string;
  cwd: string;
  logFile: string;
  claudePath: string;
  now: number;
  manager: Manager;
  msgs: ServerMsg[];
  client: Client;
  logLines: () => string[];
  userLogs: () => Array<{ pid: number; uuid: string; text: string }>;
  spawnLogs: () => Array<{ pid: number; argv: string[] }>;
}

function makeContextUsage(autoCompactThreshold: number | undefined = 100_000, totalTokens = 200_000): ContextUsage {
  return {
    usedTokens: 70_000,
    totalTokens,
    percent: 35,
    untilAutocompact: autoCompactThreshold !== undefined ? Math.max(0, autoCompactThreshold - 70_000) : null,
    ...(autoCompactThreshold !== undefined ? { autoCompactThreshold } : {}),
    categories: [],
    deferred: [],
    mcpTools: [],
    skills: [],
    agents: [],
    mcpServers: [],
    at: 1,
  };
}

function setup(extraEnv: Record<string, string> = {}, extraOpts: { cavemanLevel?: () => CavemanLevel | null } = {}): TestEnv {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cflow-'));
  const claudeDir = path.join(tmp, 'claude');
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
  const cwd = path.join(tmp, 'ws');
  fs.mkdirSync(cwd, { recursive: true });
  const fakeSessionDir = path.join(claudeDir, 'projects', encodeCwd(cwd));
  const logFile = path.join(tmp, 'log.txt');
  const js = path.join(tmp, 'fake.cjs');
  fs.writeFileSync(js, FAKE_CLI);
  let claudePath: string;
  if (process.platform === 'win32') {
    claudePath = path.join(tmp, 'fake.cmd');
    fs.writeFileSync(claudePath, `@"${process.execPath}" "${js}" %*\r\n`);
  } else {
    claudePath = path.join(tmp, 'fake.sh');
    fs.writeFileSync(claudePath, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  }

  const env: TestEnv = {
    tmp,
    cwd,
    logFile,
    claudePath,
    now: 10_000,
    manager: null as unknown as Manager,
    msgs: [],
    client: { send(m) { env.msgs.push(m); } },
    logLines: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []),
    userLogs: () =>
      env
        .logLines()
        .filter((l) => l.startsWith('USER '))
        .map((l) => {
          const rest = l.slice(5);
          const sp = rest.indexOf(' ');
          const pid = Number(rest.slice(0, sp));
          const payload = JSON.parse(rest.slice(sp + 1)) as { uuid: string; text: string };
          return { pid, ...payload };
        }),
    spawnLogs: () =>
      env
        .logLines()
        .filter((l) => l.startsWith('SPAWN '))
        .map((l) => {
          const rest = l.slice(6);
          const sp = rest.indexOf(' ');
          return { pid: Number(rest.slice(0, sp)), argv: JSON.parse(rest.slice(sp + 1)) as string[] };
        }),
  };

  const store = stores.track(new StateStore(path.join(tmp, 'state.json')));
  const dots = new DotState(store);
  const profiles = new ToolProfiles(store.state, () => store.save());
  env.manager = new Manager({
    dots,
    sessions: new Sessions(dots),
    toolProfiles: profiles,
    claudePath,
    now: () => env.now,
    extraEnv: () => ({ FAKE_LOG: logFile, FAKE_SESSION_DIR: fakeSessionDir, ...extraEnv }),
    ...(extraOpts.cavemanLevel ? { cavemanLevel: extraOpts.cavemanLevel } : {}),
    timings: { idleMs: 60_000, probeIdleMs: 60_000, interruptKillMs: 2000 },
  });
  env.manager.addClient(env.client);
  return env;
}

function userEvents(msgs: ServerMsg[], sid: string): CosyeeUserEvent[] {
  return msgs
    .filter((m): m is Extract<ServerMsg, { t: 'event' }> => m.t === 'event' && m.sessionId === sid)
    .map((m) => m.e as CosyeeUserEvent)
    .filter((e) => e?.type === 'cosyee_user');
}

function queueSnapshots(msgs: ServerMsg[], sid: string): QueueItem[][] {
  return msgs
    .filter((m): m is Extract<ServerMsg, { t: 'queue' }> => m.t === 'queue' && m.sessionId === sid)
    .map((m) => m.items);
}

async function replyCompactCard(env: TestEnv, sid: string, choice: 'check' | 'direct' | 'handoff'): Promise<void> {
  let promptId = '';
  await vi.waitFor(() => {
    const p = [...env.msgs]
      .reverse()
      .find((m): m is Extract<ServerMsg, { t: 'prompts' }> => m.t === 'prompts' && m.sessionId === sid);
    const card = p?.items.find((it) => it.kind === 'compact');
    expect(card).toBeTruthy();
    promptId = card!.id;
  }, { timeout: 10_000 });
  env.manager.handle(env.client, {
    t: 'prompt.reply',
    sessionId: sid,
    id: promptId,
    reply: { kind: 'compactChoice', choice },
  });
}

const stores = new TestStores();
let active: TestEnv | null = null;

beforeEach(() => {
  active = null;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    if (active) await active.manager.shutdown(2000);
  } finally {
    await stores.close();
  }
  if (active) {
    fs.rmSync(active.tmp, { recursive: true, force: true });
    active = null;
  }
});

describe('动态压缩流水线（Step 6）', () => {
  it('request flow：模型调用 request_compaction 后自动发 /compact <focus>（空白折成单空格）并在压缩完成后发续接消息', async () => {
    const env = (active = setup());
    const sid = randomUUID();

    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: true,
      text: 'TRIGGER_REQUEST_COMPACT',
      config: CFG,
      id: randomUUID(),
    });

    await vi.waitFor(() => {
      expect(env.userLogs().map((u) => u.text)).toEqual([
        'TRIGGER_REQUEST_COMPACT',
        '/compact keep plan next: step B',
        AUTO_CONTINUE_TEXT,
      ]);
    }, { timeout: 10_000 });

    const phases = env.msgs.flatMap(m => m.t === 'queue' && m.sessionId === sid && m.compression ? [m.compression.phase] : []);
    expect([...new Set(phases)]).toEqual(['check', 'compact', 'restore', 'done']);
    const evs = userEvents(env.msgs, sid);
    expect(evs.map((e) => ({ text: e.text, origin: e.origin }))).toEqual([
      { text: 'TRIGGER_REQUEST_COMPACT', origin: undefined },
      { text: '/compact keep plan next: step B', origin: 'compact-request' },
      { text: AUTO_CONTINUE_TEXT, origin: 'continue' },
    ]);
  }, 15_000);

  it('idle flow：看门狗消息让模型请求压缩后发 /compact <focus>，压缩完成后不发续接消息', async () => {
    const env = (active = setup());
    const sid = randomUUID();

    env.manager.handle(env.client, { t: 'send', sessionId: sid, cwd: env.cwd, isNew: true, text: 'hello', config: CFG, id: randomUUID() });
    await vi.waitFor(() => expect(env.userLogs().map((u) => u.text)).toEqual(['hello']), { timeout: 10_000 });
    await vi.waitFor(() => expect((env.manager as unknown as { runners: Map<string, Runner> }).runners.get(sid)?.status).toBe('idle'), { timeout: 10_000 });

    (env.manager as unknown as { fireIdleCheck(id: string): void }).fireIdleCheck(sid);

    await vi.waitFor(() => {
      const texts = env.userLogs().map((u) => u.text);
      expect(texts.length).toBe(3);
      expect(texts[0]).toBe('hello');
      expect(texts[1]).toContain('【缓存即将过期】');
      expect(texts[2]).toBe('/compact keep plan next: step B');
    }, { timeout: 10_000 });
    // 留出时间确认没有续接消息
    await new Promise((r) => setTimeout(r, 800));
    expect(env.userLogs().map((u) => u.text)).not.toContain(AUTO_CONTINUE_TEXT);
    expect(env.userLogs().length).toBe(3);

    const evs = userEvents(env.msgs, sid);
    expect(evs.map((e) => e.origin)).toEqual([undefined, 'idle-check', 'compact-request']);
    expect(evs[1]!.source).toBe('system');
    expect((env.manager as unknown as { compactFlows: Map<string, unknown> }).compactFlows.size).toBe(0);
  }, 20_000);

  it('auto-compact satisfied：同轮内 CLI 自动压缩后不再发第二次 /compact，直接发续接消息', async () => {
    const env = (active = setup());
    const sid = randomUUID();

    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: true,
      text: 'TRIGGER_AUTO_COMPACT',
      config: CFG,
      id: randomUUID(),
    });

    await vi.waitFor(() => {
      expect(env.userLogs().map((u) => u.text)).toEqual(['TRIGGER_AUTO_COMPACT', AUTO_CONTINUE_TEXT]);
    }, { timeout: 10_000 });

    const evs = userEvents(env.msgs, sid);
    expect(evs.map((e) => ({ text: e.text, origin: e.origin }))).toEqual([
      { text: 'TRIGGER_AUTO_COMPACT', origin: undefined },
      { text: AUTO_CONTINUE_TEXT, origin: 'continue' },
    ]);
  }, 15_000);

  it('presend flow：缓存过期且达阈值时先发 /compact，暂存用户消息（含压缩期间追加的消息）并支持撤回与订阅恢复', async () => {
    const env = (active = setup({ FAKE_COMPACT_MODE: 'hold' }));
    const sid = randomUUID();

    // 预置上下文限额与已达首档的用量，并让时间超过 5 分钟 TTL
    const mgr = env.manager as unknown as {
      contextCache: Map<string, ContextUsage>;
      advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void };
      runners: Map<string, Runner>;
    };
    mgr.contextCache.set(sid, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(sid).observeAssistant({ input_tokens: 70_000 });
    env.now += 6 * 60 * 1000;

    // '/' 开头的消息不触发发送前压缩
    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: true,
      text: '/help',
      config: CFG,
      id: randomUUID(),
    });
    await vi.waitFor(() => {
      expect(env.userLogs().map((u) => u.text)).toEqual(['/help']);
    }, { timeout: 10_000 });
    await vi.waitFor(() => {
      expect(mgr.runners.get(sid)?.status).toBe('idle');
    }, { timeout: 5_000 });

    // 再次准备高用量 + 过期 TTL（/help 结束后 fetchContext 会用假 CLI 返回的 200k 窗口覆盖 contextCache）
    mgr.contextCache.set(sid, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(sid).observeAssistant({ input_tokens: 140_000 });
    env.now += 6 * 60 * 1000;

    const msg1Id = randomUUID();
    const msg2Id = randomUUID();

    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: false,
      text: '第一条真正要发的消息',
      config: CFG,
      id: msg1Id,
    });

    // 缓存过期弹出发送前压缩卡，选「直接压缩」
    await replyCompactCard(env, sid, 'direct');

    // CLI 收到 /compact，同时前端队列收到 held: 'compact'
    await vi.waitFor(() => {
      expect(env.userLogs().map((u) => u.text)).toEqual(['/help', '/compact']);
    }, { timeout: 10_000 });
    expect(queueSnapshots(env.msgs, sid).at(-1)).toEqual([
      expect.objectContaining({ id: msg1Id, text: '第一条真正要发的消息', held: 'compact' }),
    ]);

    // 压缩进行中再发第二条：同样被宿主暂存，不写给 CLI
    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: false,
      text: '第二条追加消息',
      config: CFG,
      id: msg2Id,
    });
    expect(queueSnapshots(env.msgs, sid).at(-1)).toHaveLength(2);
    expect(queueSnapshots(env.msgs, sid).at(-1)![1]).toMatchObject({ id: msg2Id, text: '第二条追加消息', held: 'compact' });

    // 新连接订阅时也能拿到暂存队列快照
    const lateMsgs: ServerMsg[] = [];
    const lateClient: Client = { send: (m) => lateMsgs.push(m) };
    env.manager.addClient(lateClient);
    env.manager.handle(lateClient, { t: 'subscribe', sessionId: sid });
    await vi.waitFor(() => {
      expect(queueSnapshots(lateMsgs, sid).length).toBeGreaterThan(0);
    });
    expect(queueSnapshots(lateMsgs, sid)[0]!.map((q) => q.id)).toEqual([msg1Id, msg2Id]);

    // 撤回第二条暂存消息：立刻返回原文并从队列移除
    env.manager.handle(env.client, { t: 'queue.cancel', sessionId: sid, id: msg2Id });
    await vi.waitFor(() => {
      expect(env.msgs.some((m) => m.t === 'queue.cancelled' && m.id === msg2Id)).toBe(true);
    });
    const cancelled = env.msgs.find((m) => m.t === 'queue.cancelled' && m.id === msg2Id) as Extract<ServerMsg, { t: 'queue.cancelled' }>;
    expect(cancelled).toEqual({ t: 'queue.cancelled', sessionId: sid, id: msg2Id, ok: true, text: '第二条追加消息' });
    expect(queueSnapshots(env.msgs, sid).at(-1)!.map((q) => q.id)).toEqual([msg1Id]);

    // 让 hold 中的压缩轮正常结束（直接向 runner 喂 compact_boundary + result）
    const r = mgr.runners.get(sid)!;
    r.handleMessage({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
    r.handleMessage({ type: 'result', subtype: 'success', is_error: false });

    // 第一条暂存消息被投递（保留原 uuid），第二条已被撤回不再投递
    await vi.waitFor(() => {
      expect(env.userLogs().map((u) => u.text)).toEqual(['/help', '/compact', '第一条真正要发的消息']);
    }, { timeout: 10_000 });
    expect(env.userLogs()[2]!.uuid).toBe(msg1Id);
    expect(queueSnapshots(env.msgs, sid).at(-1)).toEqual([]);

    const evs = userEvents(env.msgs, sid);
    expect(evs.map((e) => ({ text: e.text, origin: e.origin }))).toEqual([
      { text: '/help', origin: undefined },
      { text: '/compact', origin: 'compact-presend' },
      { text: '第一条真正要发的消息', origin: undefined },
    ]);
  }, 15_000);

  it('presend flow：全部暂存消息都被撤回后，压缩完成直接回到空闲且不再投递任何用户消息', async () => {
    const env = (active = setup({ FAKE_COMPACT_MODE: 'hold' }));
    const sid = randomUUID();
    const mgr = env.manager as unknown as {
      contextCache: Map<string, ContextUsage>;
      advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void };
      runners: Map<string, Runner>;
    };
    mgr.contextCache.set(sid, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(sid).observeAssistant({ input_tokens: 70_000 });
    env.now += 6 * 60 * 1000;

    const msgId = randomUUID();
    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: true,
      text: '将被撤回的消息',
      config: CFG,
      id: msgId,
    });
    await replyCompactCard(env, sid, 'direct');
    await vi.waitFor(() => {
      expect(env.userLogs().map((u) => u.text)).toEqual(['/compact']);
    }, { timeout: 10_000 });

    env.manager.handle(env.client, { t: 'queue.cancel', sessionId: sid, id: msgId });
    await vi.waitFor(() => {
      expect(env.msgs.some((m) => m.t === 'queue.cancelled' && m.id === msgId && m.ok)).toBe(true);
    });

    const r = mgr.runners.get(sid)!;
    r.handleMessage({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
    r.handleMessage({ type: 'result', subtype: 'success', is_error: false });

    await vi.waitFor(() => {
      expect(r.status).toBe('idle');
    }, { timeout: 5_000 });
    expect(env.userLogs().map((u) => u.text)).toEqual(['/compact']);
  }, 15_000);

  it('压缩失败或被中断时：presend 暂存的用户消息仍必须投递；request 压缩被中断时不发续接消息', async () => {
    // 1. presend 压缩失败 → 仍投递暂存消息
    const envFail = (active = setup({ FAKE_COMPACT_MODE: 'fail' }));
    const sid1 = randomUUID();
    const mgr1 = envFail.manager as unknown as {
      contextCache: Map<string, ContextUsage>;
      advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void };
    };
    mgr1.contextCache.set(sid1, makeContextUsage(100_000, 200_000));
    mgr1.advisorFor(sid1).observeAssistant({ input_tokens: 75_000 });
    envFail.now += 6 * 60 * 1000;

    const heldId = randomUUID();
    envFail.manager.handle(envFail.client, {
      t: 'send',
      sessionId: sid1,
      cwd: envFail.cwd,
      isNew: true,
      text: '压缩失败也不能丢',
      config: CFG,
      id: heldId,
    });
    await replyCompactCard(envFail, sid1, 'direct');

    await vi.waitFor(() => {
      expect(envFail.userLogs().map((u) => u.text)).toEqual(['/compact', '压缩失败也不能丢']);
    }, { timeout: 10_000 });
    expect(envFail.userLogs()[1]!.uuid).toBe(heldId);

    await envFail.manager.shutdown(2000);
    await stores.close();
    fs.rmSync(envFail.tmp, { recursive: true, force: true });

    // 2. presend 压缩被中断 → 仍投递暂存消息；request 压缩被中断 → 不发续接
    const envInt = (active = setup({ FAKE_COMPACT_MODE: 'hold' }));
    const sid2 = randomUUID();
    const mgr2 = envInt.manager as unknown as {
      contextCache: Map<string, ContextUsage>;
      advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void; request(f: string): void; requested: boolean };
    };
    mgr2.contextCache.set(sid2, makeContextUsage(100_000, 200_000));
    mgr2.advisorFor(sid2).observeAssistant({ input_tokens: 75_000 });
    envInt.now += 6 * 60 * 1000;

    envInt.manager.handle(envInt.client, {
      t: 'send',
      sessionId: sid2,
      cwd: envInt.cwd,
      isNew: true,
      text: '中断压缩后继续发我',
      config: CFG,
      id: randomUUID(),
    });
    await replyCompactCard(envInt, sid2, 'direct');
    await vi.waitFor(() => {
      expect(envInt.userLogs().map((u) => u.text)).toEqual(['/compact']);
    }, { timeout: 10_000 });

    envInt.manager.handle(envInt.client, { t: 'interrupt', sessionId: sid2 });
    await vi.waitFor(() => {
      expect(envInt.userLogs().map((u) => u.text)).toEqual(['/compact', '中断压缩后继续发我']);
    }, { timeout: 10_000 });

    // request flow 压缩被中断 → 不发 AUTO_CONTINUE_TEXT
    const sid3 = randomUUID();
    envInt.manager.handle(envInt.client, {
      t: 'send',
      sessionId: sid3,
      cwd: envInt.cwd,
      isNew: true,
      text: 'TRIGGER_REQUEST_COMPACT',
      config: CFG,
      id: randomUUID(),
    });
    await vi.waitFor(() => {
      expect(envInt.userLogs().filter((u) => u.text.startsWith('/compact')).length).toBe(2);
    }, { timeout: 10_000 });

    envInt.manager.handle(envInt.client, { t: 'interrupt', sessionId: sid3 });
    await vi.waitFor(() => {
      const r = (envInt.manager as unknown as { runners: Map<string, Runner> }).runners.get(sid3);
      expect(r?.status).toBe('idle');
    }, { timeout: 10_000 });
    expect(envInt.userLogs().some((u) => u.text === AUTO_CONTINUE_TEXT)).toBe(false);

    // interrupt 也会取消尚未触发的 advisor 请求
    mgr2.advisorFor(sid3).request('pending focus');
    expect(mgr2.advisorFor(sid3).requested).toBe(true);
    envInt.manager.handle(envInt.client, { t: 'interrupt', sessionId: sid3 });
    expect(mgr2.advisorFor(sid3).requested).toBe(false);
  }, 20_000);

  it('rebuild-after-compact：实时停用工具后压缩完成，先用 --resume 重建进程再投递暂存消息（新进程启动参数含最新 deny）', async () => {
    const env = (active = setup());
    const sid = randomUUID();
    const mgr = env.manager as unknown as {
      contextCache: Map<string, ContextUsage>;
      advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void };
      runners: Map<string, Runner>;
    };

    // 先跑一轮让进程启动并拿到 init.tools（含 NotebookEdit）
    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: true,
      text: 'hello',
      config: CFG,
      id: randomUUID(),
    });
    await vi.waitFor(() => {
      expect(mgr.runners.get(sid)?.status).toBe('idle');
    }, { timeout: 10_000 });
    expect(env.spawnLogs()).toHaveLength(1);
    const firstPid = env.spawnLogs()[0]!.pid;

    // 实时停用 NotebookEdit → runner.resetPending = true，liveChangedAt = env.now
    env.now += 1000;
    await env.manager.applyToolProfile({ tools: { NotebookEdit: false } }, 'live', sid, env.cwd);
    expect(mgr.runners.get(sid)?.resetPending).toBe(true);

    // 喂入高用量（即使 TTL 未过期，resetPending=true 也会触发发送前压缩）
    mgr.contextCache.set(sid, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(sid).observeAssistant({ input_tokens: 70_000 });
    env.now += 1000; // 让 compact_boundary 的 compactedAt > liveChangedAt

    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: false,
      text: '压缩并重建后执行',
      config: CFG,
      id: randomUUID(),
    });

    // 预期：老进程先跑压缩前清单，再跑 /compact → 重建出第二个进程（--resume + deny 含 NotebookEdit）→ 新进程跑「压缩并重建后执行」
    await vi.waitFor(() => {
      expect(env.userLogs().map((u) => u.text)).toEqual([
        'hello',
        expect.stringMatching(/^【压缩前清单】/),
        '/compact',
        '压缩并重建后执行',
      ]);
    }, { timeout: 10_000 });

    expect(env.spawnLogs()).toHaveLength(2);
    const second = env.spawnLogs()[1]!;
    expect(second.pid).not.toBe(firstPid);
    expect(second.argv).toContain('--resume');
    const settingsIdx = second.argv.indexOf('--settings');
    expect(settingsIdx).toBeGreaterThan(-1);
    const settings = JSON.parse(second.argv[settingsIdx + 1]!) as { permissions?: { deny?: string[] } };
    expect(settings.permissions?.deny).toContain('NotebookEdit');

    // 清单与 /compact 在第一个进程执行，暂存消息在重建后的第二个进程执行
    expect(env.userLogs()[2]!.pid).toBe(firstPid);
    expect(env.userLogs()[3]!.pid).toBe(second.pid);
  }, 15_000);

  it('全局注入 global.md 改动 → onGlobalInjectionChanged 标记 resetPending → 压缩后以 --resume 重建且 --append-system-prompt 含新文本', async () => {
    const assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-global-'));
    try {
      setUserAssetsRoot(assetsDir);
      const env = (active = setup({}));
      const sid = randomUUID();
      const mgr = env.manager as unknown as {
        contextCache: Map<string, ContextUsage>;
        advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void };
        runners: Map<string, Runner>;
      };

      // 先跑一轮启动第一个进程（此时尚无 global.md）
      env.manager.handle(env.client, {
        t: 'send',
        sessionId: sid,
        cwd: env.cwd,
        isNew: true,
        text: 'hello',
        config: CFG,
        id: randomUUID(),
      });
      await vi.waitFor(() => {
        expect(mgr.runners.get(sid)?.status).toBe('idle');
      }, { timeout: 10_000 });
      expect(env.spawnLogs()).toHaveLength(1);
      const first = env.spawnLogs()[0]!;
      const firstAppendIdx = first.argv.indexOf('--append-system-prompt');
      expect(firstAppendIdx).toBeGreaterThan(-1);
      expect(first.argv[firstAppendIdx + 1]).not.toContain('全局偏好新规则');

      // 写入 global.md 并通知 manager → runner.resetPending = true，liveChangedAt = env.now
      env.now += 1000;
      fs.mkdirSync(path.join(assetsDir, 'hello'), { recursive: true });
      fs.writeFileSync(
        path.join(assetsDir, 'hello', 'global.md'),
        '## 偏好\n- [主子] 全局偏好新规则\n- [子] 仅子代理可见\n',
        'utf8',
      );
      env.manager.onGlobalInjectionChanged();
      expect(mgr.runners.get(sid)?.resetPending).toBe(true);
      expect(mgr.runners.get(sid)?.liveChangedAt).toBe(env.now);

      // 喂入高用量（即使 TTL 未过期，resetPending=true 也会触发发送前压缩）
      mgr.contextCache.set(sid, makeContextUsage(100_000, 200_000));
      mgr.advisorFor(sid).observeAssistant({ input_tokens: 70_000 });
      env.now += 1000;

      env.manager.handle(env.client, {
        t: 'send',
        sessionId: sid,
        cwd: env.cwd,
        isNew: false,
        text: '全局注入生效后执行',
        config: CFG,
        id: randomUUID(),
      });

      await vi.waitFor(() => {
        expect(env.userLogs().map((u) => u.text)).toEqual([
          'hello',
          expect.stringMatching(/^【压缩前清单】/),
          '/compact',
          '全局注入生效后执行',
        ]);
      }, { timeout: 10_000 });

      expect(env.spawnLogs()).toHaveLength(2);
      const second = env.spawnLogs()[1]!;
      expect(second.pid).not.toBe(first.pid);
      expect(second.argv).toContain('--resume');
      const secondAppendIdx = second.argv.indexOf('--append-system-prompt');
      expect(secondAppendIdx).toBeGreaterThan(-1);
      const secondAppend = second.argv[secondAppendIdx + 1]!;
      expect(secondAppend).toContain('【用户偏好】');
      expect(secondAppend).toContain('- 全局偏好新规则');
      expect(secondAppend).not.toContain('仅子代理可见');
    } finally {
      setUserAssetsRoot(null);
      fs.rmSync(assetsDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('回复精简（caveman）切换 → onGlobalInjectionChanged 标记 resetPending → 压缩后重建带上新档位规则', async () => {
    let enabled = false;
    let level: 'lite' | 'full' = 'lite';
    const env = (active = setup({}, { cavemanLevel: () => (enabled ? level : null) }));
    const sid = randomUUID();
    const mgr = env.manager as unknown as {
      contextCache: Map<string, ContextUsage>;
      advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void };
      runners: Map<string, Runner>;
    };

    // 默认关闭：首次启动不追加回复精简规则
    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: true,
      text: 'hello',
      config: CFG,
      id: randomUUID(),
    });
    await vi.waitFor(() => {
      expect(mgr.runners.get(sid)?.status).toBe('idle');
    }, { timeout: 10_000 });
    expect(env.spawnLogs()).toHaveLength(1);
    const first = env.spawnLogs()[0]!;
    const firstAppend = first.argv[first.argv.indexOf('--append-system-prompt') + 1]!;
    expect(firstAppend).not.toContain('- 精简：');
    expect(firstAppend).not.toContain('- 极简：');

    // 开启 caveman（full 档）并通知 manager → resetPending = true，不立即重启
    env.now += 1000;
    enabled = true;
    level = 'full';
    env.manager.onGlobalInjectionChanged();
    expect(mgr.runners.get(sid)?.resetPending).toBe(true);
    expect(env.spawnLogs()).toHaveLength(1);

    // 高用量触发压缩并重建进程，新进程携带 full 档规则
    mgr.contextCache.set(sid, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(sid).observeAssistant({ input_tokens: 70_000 });
    env.now += 1000;

    env.manager.handle(env.client, {
      t: 'send',
      sessionId: sid,
      cwd: env.cwd,
      isNew: false,
      text: '切换后执行',
      config: CFG,
      id: randomUUID(),
    });

    await vi.waitFor(() => {
      expect(env.userLogs().map((u) => u.text)).toEqual([
        'hello',
        expect.stringMatching(/^【压缩前清单】/),
        '/compact',
        '切换后执行',
      ]);
    }, { timeout: 10_000 });

    expect(env.spawnLogs()).toHaveLength(2);
    const second = env.spawnLogs()[1]!;
    expect(second.pid).not.toBe(first.pid);
    expect(second.argv).toContain('--resume');
    const secondAppend = second.argv[second.argv.indexOf('--append-system-prompt') + 1]!;
    expect(secondAppend).toContain('- 极简：');
    expect(secondAppend).toContain('用短句，上下文清楚时可省略主语、可用碎句');
  }, 15_000);

  it('resetAll / stopAccounts / forgetSession 清理 advisors、announced 与 compactFlows', async () => {
    const env = (active = setup({ FAKE_COMPACT_MODE: 'hold' }));
    const sid1 = randomUUID();
    const sid2 = randomUUID();
    const mgr = env.manager as unknown as {
      contextCache: Map<string, ContextUsage>;
      advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void };
      advisors: Map<string, unknown>;
      announced: Map<string, unknown>;
      compactFlows: Map<string, unknown>;
    };

    for (const sid of [sid1, sid2]) {
      mgr.contextCache.set(sid, makeContextUsage(100_000, 200_000));
      mgr.advisorFor(sid).observeAssistant({ input_tokens: 70_000 });
    }
    env.now += 6 * 60 * 1000;

    for (const sid of [sid1, sid2]) {
      env.manager.handle(env.client, {
        t: 'send',
        sessionId: sid,
        cwd: env.cwd,
        isNew: true,
        text: 'hold me',
        config: CFG,
        id: randomUUID(),
      });
      await replyCompactCard(env, sid, 'direct');
    }
    await vi.waitFor(() => {
      expect(mgr.compactFlows.size).toBe(2);
    }, { timeout: 10_000 });

    // forgetSession 只清 sid1
    env.manager.forgetSession(sid1);
    expect(mgr.advisors.has(sid1)).toBe(false);
    expect(mgr.announced.has(sid1)).toBe(false);
    expect(mgr.compactFlows.has(sid1)).toBe(false);
    expect(mgr.compactFlows.has(sid2)).toBe(true);

    // stopAccounts 清理匹配的 sid2
    await env.manager.stopAccounts(() => true, 2000);
    expect(mgr.advisors.has(sid2)).toBe(false);
    expect(mgr.announced.has(sid2)).toBe(false);
    expect(mgr.compactFlows.has(sid2)).toBe(false);

    // resetAll 清空全部
    mgr.advisorFor(sid1);
    mgr.announced.set(sid1, { deny: [], disabledAgents: [] });
    await env.manager.resetAll(2000);
    expect(mgr.advisors.size).toBe(0);
    expect(mgr.announced.size).toBe(0);
    expect(mgr.compactFlows.size).toBe(0);
  }, 15_000);

  describe('有运行中后台委派时的 /compact 收尾', () => {
    it('request flow：有后台委派时，/compact 轮不进 limbo，收尾并自动发出续接消息', async () => {
      const env = (active = setup());
      const sid = randomUUID();
      const mgr = env.manager as unknown as {
        jobsFor(id: string): { hasBackground(): boolean };
        runners: Map<string, Runner>;
      };
      vi.spyOn(mgr.jobsFor(sid), 'hasBackground').mockReturnValue(true);

      env.manager.handle(env.client, {
        t: 'send',
        sessionId: sid,
        cwd: env.cwd,
        isNew: true,
        text: 'TRIGGER_REQUEST_COMPACT',
        config: CFG,
        id: randomUUID(),
      });

      await vi.waitFor(() => {
        expect(env.userLogs().map((u) => u.text)).toEqual([
          'TRIGGER_REQUEST_COMPACT',
          '/compact keep plan next: step B',
          AUTO_CONTINUE_TEXT,
        ]);
      }, { timeout: 4_000 });

      const evs = userEvents(env.msgs, sid);
      expect(evs.map((e) => ({ text: e.text, origin: e.origin }))).toEqual([
        { text: 'TRIGGER_REQUEST_COMPACT', origin: undefined },
        { text: '/compact keep plan next: step B', origin: 'compact-request' },
        { text: AUTO_CONTINUE_TEXT, origin: 'continue' },
      ]);
      // 续接轮接棒等待后台委派
      await vi.waitFor(() => {
        expect((mgr.runners.get(sid) as unknown as { limbo: boolean })?.limbo).toBe(true);
      }, { timeout: 4_000 });
      expect(mgr.runners.get(sid)?.status).toBe('running');
    }, 15_000);

    it('presend flow：有后台委派时，/compact 轮收尾后立即投递暂存的用户消息', async () => {
      const env = (active = setup());
      const sid = randomUUID();
      const mgr = env.manager as unknown as {
        contextCache: Map<string, ContextUsage>;
        advisorFor(id: string): { observeAssistant(u: Record<string, unknown>): void };
        jobsFor(id: string): { hasBackground(): boolean };
      };
      vi.spyOn(mgr.jobsFor(sid), 'hasBackground').mockReturnValue(true);
      mgr.contextCache.set(sid, makeContextUsage(100_000, 200_000));
      mgr.advisorFor(sid).observeAssistant({ input_tokens: 75_000 });
      env.now += 6 * 60 * 1000;

      const heldId = randomUUID();
      env.manager.handle(env.client, {
        t: 'send',
        sessionId: sid,
        cwd: env.cwd,
        isNew: true,
        text: '后台委派运行中也要投递',
        config: CFG,
        id: heldId,
      });
      await replyCompactCard(env, sid, 'direct');

      await vi.waitFor(() => {
        expect(env.userLogs().map((u) => u.text)).toEqual(['/compact', '后台委派运行中也要投递']);
      }, { timeout: 4_000 });
      expect(env.userLogs()[1]!.uuid).toBe(heldId);
      expect(queueSnapshots(env.msgs, sid).at(-1)).toEqual([]);
    }, 15_000);

    it('手动 /compact（无 origin）在有后台委派时也能正常收尾回 idle', async () => {
      const env = (active = setup());
      const sid = randomUUID();
      const mgr = env.manager as unknown as {
        jobsFor(id: string): { hasBackground(): boolean };
        runners: Map<string, Runner>;
      };
      vi.spyOn(mgr.jobsFor(sid), 'hasBackground').mockReturnValue(true);

      // fresh 分支手动 /compact
      env.manager.handle(env.client, {
        t: 'send',
        sessionId: sid,
        cwd: env.cwd,
        isNew: true,
        text: '/compact focus manually',
        config: CFG,
        id: randomUUID(),
      });

      await vi.waitFor(() => {
        expect(env.userLogs().map((u) => u.text)).toEqual([
          expect.stringMatching(/^【压缩前清单】/),
          '/compact focus manually',
        ]);
        expect(mgr.runners.get(sid)?.status).toBe('idle');
      }, { timeout: 4_000 });

      // idle 分支再次手动 /compact
      env.manager.handle(env.client, {
        t: 'send',
        sessionId: sid,
        cwd: env.cwd,
        isNew: false,
        text: '  /compact',
        config: CFG,
        id: randomUUID(),
      });

      await vi.waitFor(() => {
        expect(env.userLogs().map((u) => u.text)).toEqual([
          expect.stringMatching(/^【压缩前清单】/),
          '/compact focus manually',
          expect.stringMatching(/^【压缩前清单】/),
          '/compact',
        ]);
        expect(mgr.runners.get(sid)?.status).toBe('idle');
      }, { timeout: 4_000 });
    }, 15_000);

    it('对照：普通轮有后台委派时仍进入 limbo 不回 idle', async () => {
      const env = (active = setup());
      const sid = randomUUID();
      const mgr = env.manager as unknown as {
        jobsFor(id: string): { hasBackground(): boolean };
        runners: Map<string, Runner>;
      };
      vi.spyOn(mgr.jobsFor(sid), 'hasBackground').mockReturnValue(true);

      env.manager.handle(env.client, {
        t: 'send',
        sessionId: sid,
        cwd: env.cwd,
        isNew: true,
        text: 'normal turn with delegate',
        config: CFG,
        id: randomUUID(),
      });

      await vi.waitFor(() => {
        expect(env.userLogs().map((u) => u.text)).toEqual(['normal turn with delegate']);
        expect((mgr.runners.get(sid) as unknown as { limbo: boolean })?.limbo).toBe(true);
      }, { timeout: 4_000 });
      expect(mgr.runners.get(sid)?.status).toBe('running');
    }, 15_000);
  });
});
