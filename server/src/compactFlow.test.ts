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
const scenario = process.env.FAKE_SCENARIO;
let afterBlock;
function block(next) {
  afterBlock = next;
  if (scenario === 'status-first') out({ type: 'system', subtype: 'status', status: 'compacting' });
  out({ type: 'control_request', request_id: 'pre', request: { subtype: 'hook_callback', callback_id: 'pre-compact' } });
}
function success() { out({ type: 'result', subtype: 'success', is_error: false }); }
function boundary() {
  out({ type: 'system', subtype: 'status', status: 'compacting' });
  out({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
  out({ type: 'system', subtype: 'init' });
  out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', post_tokens: 15000 } });
}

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
      if (sub === 'rewind_conversation') {
        out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { rewound: true } } });
        success();
        continue;
      }
      let body = {};
      if (sub === 'get_context_usage') body = { categories: [], totalTokens: 1000, maxTokens: 200000, percentage: 1 };
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: body } });
      continue;
    }

    if (m.type === 'control_response') {
      if (m.response.request_id === 'pre') {
        if (m.response.response.decision !== 'block') throw Error('expected block');
        if (scenario !== 'status-first') {
          out({ type: 'system', subtype: 'status', status: 'compacting', compact_output_chars: 0 });
          if (scenario !== 'missing-null') out({ type: 'system', subtype: 'status', status: null });
        }
        afterBlock();
        continue;
      }
      if (m.response.request_id === 'note') {
        const note = m.response.response.hookSpecificOutput.additionalContext;
        if (!note.includes('finished during compaction: task_id test1, status completed, output /tmp/test1.out')) throw Error('missing task');
        out({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
        out({ type: 'system', subtype: 'init' });
        out({ type: 'system', subtype: 'compact_boundary' });
        success();
        // CLI 自动开轮，宿主的续接消息并入该轮。
        out({ type: 'system', subtype: 'init' });
        out({ type: 'assistant', message: { content: [{ type: 'text', text: 'notification read' }] } });
        continue;
      }
      // MCP request_compaction 返回后结束本轮
      if (compactReqId && m.response && m.response.request_id === compactReqId) {
        compactReqId = null;
        if (scenario === 'repeat' || scenario === 'status-first') { block(success); continue; }
        if (scenario === 'pending') { holdCompact = true; continue; }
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

    if (scenario === 'scripted') continue;
    if (text.startsWith('/compact')) {
      if (scenario === 'notify') {
        out({ type: 'system', subtype: 'status', status: 'compacting' });
        out({ type: 'system', subtype: 'task_updated', task_id: 'test1', patch: { status: 'completed' } });
        out({ type: 'system', subtype: 'task_notification', task_id: 'test1', status: 'completed', output_file: '/tmp/test1.out' });
        out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
        out({ type: 'control_request', request_id: 'note', request: { subtype: 'hook_callback', callback_id: 'delegate-compact' } });
        continue;
      }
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
      if (scenario === 'before') boundary();
      if (scenario === 'awaited' || scenario === 'notify') {
        out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'test', name: 'Bash', input: { command: 'pnpm test', description: 'run tests' } }] } });
        out({ type: 'system', subtype: 'task_started', task_id: 'test1', tool_use_id: 'test', task_type: 'local_bash' });
      }
      const request = () => {
        const tuId = 'tu_rc_' + (++mcpSeq);
        const focus = 'keep plan\nnext: step B';
        out({
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', id: tuId, name: 'mcp__cosyee__request_compaction', input: { focus } }],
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
              params: { name: 'request_compaction', arguments: { focus }, _meta: { toolUseId: tuId } },
            },
          },
        });
      };
      if (['once', 'repeat', 'missing-null', 'status-first'].includes(scenario)) block(request);
      else request();
      continue;
    }
    if (scenario === 'no-request') { block(success); continue; }
    if (scenario === 'native') boundary();
    if (scenario === 'native-failure') {
      out({ type: 'system', subtype: 'status', status: 'compacting' });
      out({ type: 'system', subtype: 'status', status: null, compact_result: 'failure' });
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
    expect(path.dirname(active.tmp)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(active.tmp)).toMatch(/^cosyee-cflow-/);
    fs.rmSync(active.tmp, { recursive: true, force: true });
    active = null;
  }
});

describe('压缩请求顺序回归', () => {
  function start(scenario: string, text = 'TRIGGER_REQUEST_COMPACT') {
    const env = (active = setup({ FAKE_SCENARIO: scenario }));
    const sid = randomUUID();
    const mgr = env.manager as unknown as {
      contextCache: Map<string, ContextUsage>;
      runners: Map<string, Runner>;
      advisors: Map<string, { requested: boolean; cancelRequest(): void }>;
      notifyTurnEnd(): void;
      compression: import('./claude/compressionHost.js').CompressionHost;
      queueStore: import('./claude/queueStore.js').QueueStore;
      startCompactCheck(id: string, cwd: string, config: SessionConfig, opts: { origin: 'presend'; held: [] }): void;
      isDraining(): boolean;
      isHolding(): boolean;
      isQuotaCompactActive(): boolean;
      shuttingDown: boolean;
      activeHandoffs: Map<string, { heldIds: Set<string>; wake(): void; deferred: boolean }>;
    };
    mgr.contextCache.set(sid, makeContextUsage());
    const end = vi.spyOn(mgr, 'notifyTurnEnd');
    env.manager.handle(env.client, { t: 'send', sessionId: sid, cwd: env.cwd, isNew: true, text, config: CFG, id: randomUUID() });
    return { env, sid, mgr, end, runner: () => mgr.runners.get(sid)!, texts: () => env.userLogs().map(u => u.text) };
  }
  const expected = ['TRIGGER_REQUEST_COMPACT', '/compact keep plan next: step B', AUTO_CONTINUE_TEXT];

  async function scripted(text = 'hello') {
    const s = start('scripted', text);
    const { env, mgr, runner, sid } = s;
    await vi.waitFor(() => expect(runner()?.status).toBe('running'), { timeout: 4000 });
    const send = (text: string, id = randomUUID()) => {
      env.manager.handle(env.client, { t: 'send', sessionId: sid, cwd: env.cwd, isNew: false, text, config: CFG, id });
      return id;
    };
    return { ...s, send, phase: () => mgr.compression.snapshot(sid)?.phase,
      boundary: () => runner().handleMessage({ type: 'system', subtype: 'compact_boundary' }),
      result: () => runner().handleMessage({ type: 'result', subtype: 'success', is_error: false }),
      request: () => (runner() as unknown as { handleRequestCompaction(a: object, m: object): void }).handleRequestCompaction({ focus: 'goal' }, {}),
      tool: (name: string) => runner().handleMessage({ type: 'assistant', message: { content: [{ type: 'tool_use', name, id: 'work', input: { command: 'pnpm test' } }] } }),
    };
  }

  describe('边界收尾', () => {
    it.each(['manual', 'presend'])('%s 清单轮立即按序放行，后续消息不再暂存', async origin => {
      const s = await scripted(origin === 'manual' ? '/compact' : 'hello');
      if (origin === 'presend') {
        s.result();
        s.mgr.startCompactCheck(s.sid, s.env.cwd, CFG, { origin: 'presend', held: [] });
      }
      s.send('first'); s.send('second');
      s.request(); s.boundary();
      expect(s.phase()).toBe('done');
      expect(s.mgr.compression.flows.has(s.sid)).toBe(false);
      expect(s.runner().status).toBe('running');
      s.send('third');
      await vi.waitFor(() => expect(s.texts().filter(t => ['first', 'second', 'third'].includes(t))).toEqual(['first', 'second', 'third']));
    });

    it.each([false, true])('整理后重新请求=%s，轮末只处理新请求', async again => {
      const s = await scripted('/compact');
      s.request(); s.boundary();
      expect(s.phase()).toBe('done');
      if (again) s.request();
      s.result();
      expect(s.phase()).toBe(again ? 'compact' : 'done');
      if (again) await vi.waitFor(() => expect(s.texts().slice(1)).toEqual(['/compact goal']));
      else expect(s.runner().status).toBe('idle');
    });

    it.each(['Read', 'record_decision', 'mcp__cosyee__record_decision', 'text'])('请求后自动压缩：%s 决定是否续接', async name => {
      const s = await scripted();
      s.request(); s.boundary();
      if (name === 'text') s.runner().handleMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
      else s.tool(name);
      s.result();
      if (name === 'Read') expect(s.runner().status).toBe('idle');
      else await vi.waitFor(() => expect(s.texts()).toEqual(['hello', AUTO_CONTINUE_TEXT]));
    });

    it.each(['awaited', 'delegates'] as const)('文字停轮：%s 仍在跑时立即续接并保留跟踪', async kind => {
      const s = await scripted();
      const r = s.runner();
      if (kind === 'awaited') {
        s.tool('Bash');
        r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'bg', tool_use_id: 'work', task_type: 'local_bash' });
      }
      s.request();
      const jobs = r['delegateJobs']!;
      const abort = vi.spyOn(jobs, 'abortAll');
      const background = vi.spyOn(jobs, 'hasBackground').mockReturnValue(kind === 'delegates');
      const list = vi.spyOn(jobs, 'list');
      if (kind === 'delegates') list.mockReturnValue([{ state: 'running', background: true }] as ReturnType<typeof jobs.list>);
      try {
        expect(r.waitingDetail(true)?.[kind]).toBe(1);
        s.boundary();
        r.handleMessage({ type: 'assistant', message: { content: [{ type: 'text', text: '已安排压缩' }] } });
        s.result();
        await vi.waitFor(() => expect(s.texts()).toEqual(['hello', AUTO_CONTINUE_TEXT]));
        expect(s.runner()).toBe(r);
        expect(r.alive).toBe(true);
        expect(r.waitingDetail(true)?.[kind]).toBe(1);
        s.result();
        expect(r.waitingDetail()?.[kind]).toBe(1);
        expect(abort).not.toHaveBeenCalled();
      } finally { abort.mockRestore(); background.mockRestore(); list.mockRestore(); }
    });

    it.each(['check', 'compact'])('文字停轮：%s 提前收尾后 CLI 续轮的新请求独立续接', async stage => {
      const s = await scripted('/compact');
      if (stage === 'compact') {
        s.result();
        await vi.waitFor(() => expect(s.texts().at(-1)).toBe('/compact'));
        s.runner().inject('queued', CFG);
      } else {
        s.send('queued');
      }
      s.boundary();
      s.result();
      expect(s.phase()).toBe('done');
      expect(s.runner().waitingDetail()?.queued).toBe(1);
      await vi.waitFor(() => expect(s.texts().at(-1)).toBe('queued'));
      s.runner().handleMessage({ type: 'system', subtype: 'init' });
      s.runner().handleMessage({ type: 'user', isReplay: true, uuid: s.env.userLogs().at(-1)!.uuid });
      expect(s.end).not.toHaveBeenCalled();
      s.request(); s.boundary();
      s.runner().handleMessage({ type: 'assistant', message: { content: [{ type: 'text', text: '已安排压缩' }] } });
      s.result();
      await vi.waitFor(() => expect(s.texts().filter(t => t === AUTO_CONTINUE_TEXT)).toHaveLength(1));
    });

    it.each([false, true])('手动排队有要点=%s，仅保留有要点的请求', async focus => {
      const s = await scripted();
      const id = s.send(focus ? '/compact goal' : '/compact');
      s.boundary();
      expect(s.phase()).toBe(focus ? 'waiting' : 'done');
      expect(s.mgr.queueStore.read(s.sid).some(m => m.id === id)).toBe(focus);
      s.result();
      if (focus) {
        expect(s.phase()).toBe('check');
        s.result();
        await vi.waitFor(() => expect(s.texts().at(-1)).toBe('/compact goal'));
      } else expect(s.runner().status).toBe('idle');
    });

    it('请求压缩 result 优先投递暂存消息，不再补继续', async () => {
      const s = await scripted();
      s.request(); s.result();
      s.runner().inject('notification', CFG);
      s.send('held');
      s.boundary();
      expect(s.phase()).toBe('restore');
      s.result();
      expect(s.phase()).toBe('done');
      await vi.waitFor(() => expect(s.texts()).toEqual(['hello', '/compact goal', 'notification', 'held']));
    });

    it('请求压缩 result 放行，CLI 自开续轮与继续并存只发一次', async () => {
      const s = await scripted();
      s.request(); s.result();
      s.runner().inject('notification', CFG);
      s.boundary();
      expect(s.phase()).toBe('restore');
      s.result();
      expect(s.phase()).toBe('done');
      s.runner().handleMessage({ type: 'system', subtype: 'init' });
      await vi.waitFor(() => expect(s.texts()).toEqual(['hello', '/compact goal', 'notification', AUTO_CONTINUE_TEXT]));
      for (const u of s.env.userLogs().slice(2)) s.runner().handleMessage({ type: 'user', isReplay: true, uuid: u.uuid });
      s.result();
      expect(s.runner().status).toBe('idle');
      expect(s.end).toHaveBeenCalledOnce();
    });

    it.each([false, true])('压缩后 awaited 仍等待，手动排队=%s 时立即清单且保留任务', async manual => {
      const s = await scripted();
      if (!manual) { s.request(); s.boundary(); }
      s.tool('Bash');
      s.runner().handleMessage({ type: 'system', subtype: 'task_started', task_id: 'bg', tool_use_id: 'work', task_type: 'local_bash' });
      s.result();
      expect(s.runner().waitingDetail()?.awaited).toBe(1);
      if (manual) {
        const id = s.send('/compact');
        expect(s.phase()).toBe('check');
        expect(s.mgr.queueStore.read(s.sid).some(m => m.id === id)).toBe(false);
        expect(s.runner().waitingDetail(true)?.awaited).toBe(1);
      }
    });

    it('普通轮明确失败后超过五分钟也不中断', async () => {
      const s = await scripted();
      const interrupt = vi.spyOn(s.runner(), 'interrupt').mockImplementation(() => {});
      vi.useFakeTimers();
      try {
        s.runner().handleMessage({ type: 'system', subtype: 'status', status: 'compacting' });
        s.runner().handleMessage({ type: 'system', subtype: 'status', status: null, compact_result: 'failure' });
        vi.advanceTimersByTime(300001);
        expect(interrupt).not.toHaveBeenCalled();
        s.result();
        expect(s.mgr.compression.snapshot(s.sid)?.error).toBe('原生压缩未完成');
      } finally { vi.useRealTimers(); interrupt.mockRestore(); }
    });

    it.each(['blocked', 'failure', 'timeout'])('清单自动压缩计时 %s', async mode => {
      const s = await scripted('/compact');
      const interrupt = vi.spyOn(s.runner(), 'interrupt').mockImplementation(() => {});
      vi.useFakeTimers();
      try {
        s.runner().handleMessage({ type: 'system', subtype: 'status', status: 'compacting' });
        expect(s.phase()).toBe('compact');
        if (mode !== 'timeout') s.runner().handleMessage({ type: 'system', subtype: 'status', status: null, compact_result: mode === 'failure' ? 'failure' : undefined });
        expect(s.phase()).toBe(mode === 'blocked' ? 'check' : 'compact');
        vi.advanceTimersByTime(300001);
        expect(interrupt).toHaveBeenCalledTimes(mode === 'timeout' ? 1 : 0);
        if (mode === 'timeout') {
          s.runner().handleMessage({ type: 'result', subtype: 'error_during_execution', is_error: true });
          expect(s.mgr.compression.snapshot(s.sid)).toMatchObject({ phase: 'failed', error: '压缩超时' });
        }
      } finally { vi.useRealTimers(); interrupt.mockRestore(); }
    });

    it.each(['isDraining', 'isHolding', 'handoff', 'shutdown', 'isQuotaCompactActive'] as const)('%s 保留暂存消息', async mode => {
      const s = await scripted('/compact');
      const id = s.send('held');
      const handoff = { heldIds: new Set<string>(), wake: vi.fn(), deferred: false };
      if (mode === 'handoff') s.mgr.activeHandoffs.set(s.sid, handoff);
      else if (mode === 'shutdown') s.mgr.shuttingDown = true;
      else vi.spyOn(s.mgr, mode).mockReturnValue(true);
      try {
        s.boundary();
        expect(s.phase()).toBe(mode === 'isQuotaCompactActive' ? 'restore' : 'done');
        const messages = s.mgr.queueStore.read(s.sid).filter(m => m.id === id);
        expect(messages).toHaveLength(1);
        expect(messages[0]?.heldReason).toBe(['shutdown', 'isQuotaCompactActive'].includes(mode) ? 'compact' : 'restart');
        if (mode === 'handoff') {
          expect(handoff.heldIds.has(id)).toBe(true);
          expect(handoff.wake).toHaveBeenCalled();
        }
        expect(s.texts()).not.toContain('held');
      } finally {
        s.mgr.shuttingDown = false;
        s.mgr.activeHandoffs.delete(s.sid);
        vi.restoreAllMocks();
      }
    });
  });

  it.each(['before', 'once', 'repeat', 'missing-null', 'status-first'])('%s：轮末立即带重点发 /compact', async scenario => {
    const { texts } = start(scenario);
    await vi.waitFor(() => expect(texts()).toEqual(expected), { timeout: 4000 });
  }, 12000);

  it('awaited 命令跨压缩轮保留，续接轮才等待，结束后允许重建', async () => {
    const { env, sid, runner, texts } = start('awaited', 'hello');
    await vi.waitFor(() => expect(runner()?.status).toBe('idle'), { timeout: 4000 });
    const original = runner();
    await env.manager.applyToolProfile({ tools: { NotebookEdit: false } }, 'live', sid, env.cwd);
    expect(original.resetPending).toBe(true);
    env.now += 1000;
    env.manager.handle(env.client, { t: 'send', sessionId: sid, cwd: env.cwd, isNew: false, text: expected[0]!, config: CFG, id: randomUUID() });
    await vi.waitFor(() => expect(texts()).toEqual(['hello', ...expected]), { timeout: 4000 });
    await vi.waitFor(() => expect(runner()?.waitingDetail()?.awaited).toBe(1));
    expect(runner()).toBe(original);
    expect(original.alive).toBe(true);
    expect(env.spawnLogs()).toHaveLength(1);
    original.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'test1', status: 'completed' });
    // 有订阅者时刷新上下文会立即以 --resume 拉起新进程。
    await vi.waitFor(() => expect(env.spawnLogs()).toHaveLength(2), { timeout: 4000 });
    expect(env.spawnLogs()[1]!.argv).toContain('--resume');
    expect(runner()).not.toBe(original);
    await vi.waitFor(() => expect(original.alive).toBe(false));
  }, 16000);

  it('压缩期间完成，CLI 自动续轮和宿主续接只收尾一次', async () => {
    const { texts, end, runner, env } = start('notify');
    await vi.waitFor(() => expect(texts()).toEqual(expected), { timeout: 4000 });
    await vi.waitFor(() => expect(runner()?.status).toBe('idle'));
    expect(JSON.stringify(env.msgs)).toContain('notification read');
    expect(end).toHaveBeenCalledTimes(1);
  }, 12000);

  it('原生压缩明确失败且没有请求，仍报原生压缩未完成', async () => {
    const { env, runner, texts } = start('native-failure', 'hello');
    await vi.waitFor(() => expect(runner()?.status).toBe('idle'), { timeout: 4000 });
    const states = env.msgs.flatMap(m => m.t === 'queue' && m.compression ? [m.compression] : []);
    expect(states.at(-1)).toMatchObject({ phase: 'failed', error: '原生压缩未完成' });
    expect(texts()).toEqual(['hello']);
  });

  it.each(['no-request', 'native'])('%s：无请求不发命令，成功信号早于边界也不回 check', async scenario => {
    const { env, runner, texts } = start(scenario, 'hello');
    await vi.waitFor(() => expect(runner()?.status).toBe('idle'), { timeout: 4000 });
    const states = env.msgs.flatMap(m => m.t === 'queue' ? [m.compression] : []);
    const phases = states.map(state => state?.phase);
    if (scenario === 'native') {
      expect(phases.at(-1)).toBe('done');
      expect(phases).not.toContain('check');
    } else {
      expect(phases.lastIndexOf('check')).toBeGreaterThan(phases.indexOf('compact'));
      expect(phases).not.toContain('done');
      expect(states.at(-1)).toBeUndefined();
    }
    expect(texts()).toEqual(['hello']);
  });

  it.each(['check', 'native/compact'])('换号排空保留 %s 请求，解除后下一轮末发送原重点', phase => {
    const env = (active = setup());
    const sid = randomUUID();
    const manager = env.manager as any;
    const runner = { alive: true, resetPending: false };
    const send = vi.spyOn(manager, 'sendToRunner').mockImplementation(() => {});
    manager.compression.connect(sid, () => 'native').request('private-focus');
    if (phase === 'native/compact') manager.compression.show(sid, 'native', 'compact');
    manager.drainingSessions.set(sid, 'account');
    manager.onRunnerTurnEnd(sid, runner, env.cwd, { ok: true, compactRequestedInTurn: true });
    expect(send).not.toHaveBeenCalled();
    expect(manager.advisors.get(sid)?.requested).toBe(true);
    expect(manager.compression.snapshot(sid)?.phase).toBe('check');
    expect(manager.compression.compactTimers.has(sid)).toBe(false);
    manager.drainingSessions.delete(sid);
    manager.onRunnerTurnEnd(sid, runner, env.cwd, { ok: true, compactRequestedInTurn: false });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toBe('/compact private-focus');
  });

  it.each(['中断', '本轮出错', '正在交接', '正在关闭', '排空', '暂存', '进程已退出', '请求后已自动压缩'])('日志区分跳过原因：%s', reason => {
    const env = (active = setup());
    const sid = randomUUID();
    const manager = env.manager as any;
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const port = manager.compression.connect(sid, () => 'native');
      port.request('private-focus');
      if (reason === '正在交接') manager.activeHandoffs.set(sid, {});
      if (reason === '正在关闭') manager.shuttingDown = true;
      if (reason === '排空') manager.drainingSessions.set(sid, 'account');
      if (reason === '暂存') manager.holdingSessions.add(sid);
      if (reason === '请求后已自动压缩') port.boundary();
      const send = vi.spyOn(manager, 'sendToRunner').mockImplementation(() => {});
      manager.onRunnerTurnEnd(sid, { alive: reason !== '进程已退出', resetPending: false }, env.cwd, {
        interrupted: reason === '中断', ok: reason !== '本轮出错', compactRequestedInTurn: true,
        compactedInTurn: reason === '请求后已自动压缩',
      });
      if (reason === '正在交接' || reason === '暂存') expect(manager.advisors.get(sid)?.requested).toBe(true);
      if (reason === '请求后已自动压缩') expect(log).toHaveBeenCalledWith(expect.stringContaining('结束：成功'));
      expect(log).toHaveBeenCalledWith(`[compact ${sid.slice(0, 8)}] 跳过：${reason}`);
      expect(JSON.stringify(log.mock.calls)).not.toContain('private-focus');
      expect(send.mock.calls.some(call => String(call[2]).startsWith('/compact'))).toBe(false);
    } finally {
      manager.activeHandoffs.delete(sid);
      manager.shuttingDown = false;
      log.mockRestore();
    }
  });

  it.each(['interrupt', 'rewind', 'lost'])('%s：主动取消不发命令，仅重点丢失仍压缩', async action => {
    const { env, mgr, runner, sid, texts } = start('pending');
    await vi.waitFor(() => expect(mgr.advisors.get(sid)?.requested).toBe(true), { timeout: 4000 });
    if (action === 'interrupt') env.manager.handle(env.client, { t: 'interrupt', sessionId: sid });
    else if (action === 'rewind') await runner().rewind(env.userLogs()[0]!.uuid);
    else {
      mgr.advisors.get(sid)!.cancelRequest();
      runner().handleMessage({ type: 'result', subtype: 'success' });
      await vi.waitFor(() => expect(texts()).toEqual([expected[0], '/compact', AUTO_CONTINUE_TEXT]));
    }
    await vi.waitFor(() => expect(runner()?.status).toBe('idle'));
    expect(mgr.advisors.get(sid)?.requested).toBe(false);
    if (action !== 'lost') expect(texts()).toEqual([expected[0]]);
  }, 12000);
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
