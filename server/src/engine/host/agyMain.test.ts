import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import type { CompressionProgress } from '@cosyee/shared';
import type { RunnerInit, TurnEndInfo } from '../../claude/runnerTypes.js';
import type { DriverContext } from '../contract.js';
import { claudeLaunch } from '../adapters/claude/cli.js';
import { RuntimeGate } from '../runtime/index.js';
import { DualApplication, type ApplicationContext } from './application.js';
import { registerTestMailbox } from '../testing/mainMailbox.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import { isolatedAccountsRoot } from '../../accounts/isolated.js';
import { localSpawn } from './localProcess.js';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const config = { model: 'gemini-4-hydrogen', effort: 'low' } as const;
const fakeSource = fileURLToPath(new URL('../adapters/agy/fake.mjs', import.meta.url));

function tempRoot(name: string) {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-probe-agy-'));
  cleanups.push(() => {
    if (!root.startsWith(tmpdir() + path.sep) || !path.basename(root).startsWith('cosyee-')) {
      throw new Error('unexpected temp path: ' + root);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

/** 假 CLI 以 node 运行：把 COSYEE_AGY 指向 node，并在工作目录放一个无扩展名的 acp 入口。 */
function fakeWork(root: string, hold = false) {
  const workDir = path.join(root, 'work space');
  const accountDir = path.join(workDir, 'a');
  const database = path.join(root, 'dual.sqlite');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(accountDir, { recursive: true });
  let fake = readFileSync(fakeSource, 'utf8');
  if (hold) {
    const needle = "      if (text.includes('compact-fail-error')) {";
    if (!fake.includes(needle)) throw new Error('fake CLI layout changed');
    fake = fake.replace(needle, [
      "      if (text.includes('compact-hold')) {",
      "        if (!existsSync('hold-once-done')) { writeFileSync('hold-once-done', '1'); waiting = id; }",
      "        else { chunk('压缩摘要内容'); end(id); }",
      '      } else if (text.includes(\'compact-fail-error\')) {',
    ].join('\n'));
  }
  const fakePath = path.join(root, 'fake-agy.mjs');
  writeFileSync(fakePath, fake);
  writeFileSync(path.join(workDir, 'acp'),
    `import(${JSON.stringify(pathToFileURL(fakePath).href)}).catch(e => { console.error(e); process.exit(1); });\n`);
  return { root, workDir, accountDir, database, fakePath };
}

function readWire(workDir: string) {
  const file = path.join(workDir, 'wire');
  if (!existsSync(file)) return [] as Record<string, unknown>[];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function openHarness(env: ReturnType<typeof fakeWork>, sessionId = 's1') {
  const accounts = { list: () => ({ list: [{ id: 'worker', label: 'local', loggedIn: true }] }),
    accountFor: (id: string) => id === 'worker' ? { dir: env.accountDir } : undefined };
  const gate = new RuntimeGate();
  const dual = new DualApplication(() => ({
    accounts: {} as never,
    codexAccounts: {} as never,
    gate,
    database: env.database,
    agy: { accounts, watch: () => () => {}, env: { ...process.env, COSYEE_AGY: process.execPath } },
  } as never));
  const ends: TurnEndInfo[] = [];
  const shown: string[] = [];
  const progress: CompressionProgress[] = [];
  const contexts: unknown[] = [];
  const nativeReported: string[] = [];
  const failed: { id: string; error: unknown }[] = [];
  const existing = !!dual.local.store.get(sessionId);
  const init = {
    sessionId, cwd: env.workDir, isNew: !existing,
    account: { id: 'worker', dir: env.accountDir },
    config: { ...config },
    decisions: {
      compactContext: ({ phase }: { phase: string }) => phase === 'before' ? '整理提示' : '【纪要】选甲',
      resetCycle() {},
      takeReminders: () => [],
    },
    hooks: {
      onStatus() {}, onExit() {}, onSettings() {},
      onTurnEnd: (info: TurnEndInfo) => ends.push(info),
      onEvent: (e: { type?: string; text?: string }) => {
        if (e?.type === 'cosyee_user') shown.push(e.text ?? '');
      },
    },
  } as unknown as RunnerInit;
  const context = {
    engine: 'agy', accountId: 'worker', init,
    onNativeId: (id: string) => nativeReported.push(id),
    deny: () => [],
    onDelivery() {},
    onSendFailed: (id: string, error: unknown) => failed.push({ id, error }),
    onContext: (ctx: unknown) => contexts.push(ctx),
    onCompression: (p: CompressionProgress) => progress.push(p),
  } satisfies ApplicationContext;
  const mailbox = registerTestMailbox(dual, path.dirname(env.database), context, true);
  await mailbox.start();
  const runner = dual.create(context);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    runner.shutdown();
    await Promise.race([runner.whenClosed().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5000))]);
    await dual.dispose().catch(() => {});
  };
  cleanups.push(stop);
  return { dual, runner, ends, shown, progress, contexts, nativeReported, failed, gate,
    store: dual.local.store,
    record: () => dual.local.store.get(sessionId),
    compaction: () => dual.local.store.readCompaction(sessionId) as { stage?: string; attempt?: number } | undefined,
    send: (text: string, id?: string, mode?: 'next' | 'later') => runner.send(text, { ...config }, id, mode),
    stop };
}

const phase = (h: Awaited<ReturnType<typeof openHarness>>, expected: string, timeout = 15000) =>
  expect.poll(() => h.progress.at(-1)?.phase, { timeout }).toBe(expected);
const promptTexts = (wire: Record<string, unknown>[]) => wire.filter(l => l.method === 'session/prompt')
  .map(l => ((l.params as { prompt?: { text?: string }[] })?.prompt ?? []).map(b => b.text ?? '').join(''));
const promptSessionIds = (wire: Record<string, unknown>[]) => wire.filter(l => l.method === 'session/prompt')
  .map(l => (l.params as { sessionId?: string })?.sessionId);

it('Agy 主会话手动压缩轮换原生编号、重启后摘要只注入一次且不串会话', async () => {
  const env = fakeWork(tempRoot('main'));
  const first = await openHarness(env);
  first.send('你好');
  await expect.poll(() => first.ends.length, { timeout: 15000 }).toBe(1);
  const id1 = first.dual.local.nativeId('s1');
  expect(id1).toBeTruthy();
  expect(first.record()?.native).toMatchObject({ kind: 'session', id: id1 });
  first.send('/compact 保留结论');
  await phase(first, 'done');
  const id2 = first.dual.local.nativeId('s1');
  expect(id2).toBeTruthy();
  expect(id2).not.toBe(id1);
  expect(first.record()?.native).toMatchObject({ kind: 'session', id: id2,
    extra: { pendingSummary: '压缩摘要内容' } });
  expect(first.nativeReported).toContain(id2);
  expect(first.nativeReported.at(-1)).toBe(id2);
  const wireBefore = readWire(env.workDir);
  // 旧进程收到摘要轮后关闭旧编号；新进程建立了新会话，尚未发新消息。
  expect(wireBefore.some(l => l.method === 'session/close'
    && (l.params as { sessionId?: string })?.sessionId === id1)).toBe(true);
  const promptsBefore = promptTexts(wireBefore);
  expect(promptsBefore.filter(t => t.includes('[COSYEE_COMPACT]'))).toHaveLength(1);
  expect(promptsBefore.some(t => t.includes('【纪要】选甲'))).toBe(false);
  // 保留待用摘要跨重启。
  const pidsBeforeStop = readWire(env.workDir).filter(l => typeof l.pid === 'number').map(l => l.pid as number);
  expect(pidsBeforeStop.length).toBeGreaterThan(0);
  await first.stop();
  expect(readWire(env.workDir).length).toBeGreaterThan(0);
  await expect.poll(() => pidsBeforeStop.every(pid => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  }), { timeout: 5000 }).toBe(true);
  expect(first.gate.holders({ machine: 'local', type: 'agy', accountId: 'worker' })).toEqual([]);
  const wireLengthBeforeRestart = readWire(env.workDir).length;

  const second = await openHarness(env);
  expect(second.record()?.native).toMatchObject({ id: id2, extra: { pendingSummary: '压缩摘要内容' } });
  second.send('重启后一');
  await expect.poll(() => second.ends.length, { timeout: 15000 }).toBe(1);
  const row = second.record()!;
  expect(row.native).toMatchObject({ kind: 'session', id: id2 });
  expect((row.native?.extra as { pendingSummary?: string } | undefined)?.pendingSummary).toBeUndefined();
  let wire = readWire(env.workDir);
  // 重启后用新的原生编号续接，不再用旧编号。
  expect(wire.some(l => l.method === 'session/load'
    && (l.params as { sessionId?: string })?.sessionId === id2)).toBe(true);
  expect(wire.some(l => l.method === 'session/load'
    && (l.params as { sessionId?: string })?.sessionId === id1)).toBe(false);
  const prompts = promptTexts(wire);
  const injected = prompts.filter(t => t.includes('<conversation_summary>'));
  expect(injected).toHaveLength(1);
  expect(injected[0]).toContain('压缩摘要内容');
  expect(injected[0]).toContain('重启后一');
  expect(promptSessionIds(wire).at(-1)).toBe(id2);
  // 重启后的所有提示都用新编号，旧编号不再出现。
  expect(promptSessionIds(wire.slice(wireLengthBeforeRestart))).not.toContain(id1);
  // 第二次发送不再重复注入摘要，仍走新编号。
  second.send('重启后二');
  await expect.poll(() => second.ends.length, { timeout: 15000 }).toBe(2);
  wire = readWire(env.workDir);
  expect(promptTexts(wire).filter(t => t.includes('<conversation_summary>'))).toHaveLength(1);
  expect(promptTexts(wire).at(-1)).toBe('重启后二');
  expect(promptSessionIds(wire).at(-1)).toBe(id2);
  // 同一数据库另一会话不带摘要。
  const other = await openHarness(env, 's2');
  other.send('另一会话');
  await expect.poll(() => other.ends.length, { timeout: 15000 }).toBe(1);
  const wire2 = readWire(env.workDir);
  expect(promptTexts(wire2).filter(t => t.includes('<conversation_summary>'))).toHaveLength(1);
  expect(other.record()?.native?.extra).not.toMatchObject({ pendingSummary: expect.anything() });
  await second.stop();
  await other.stop();
});

it('Agy 压缩中重启且尚未轮换：重启后重试压缩，轮换后摘要仍只注入一次', async () => {
  const env = fakeWork(tempRoot('restart'), true);
  const first = await openHarness(env);
  first.send('先聊一句');
  await expect.poll(() => first.ends.length, { timeout: 15000 }).toBe(1);
  const id1 = first.dual.local.nativeId('s1')!;
  expect(id1).toBeTruthy();
  first.send('/compact compact-hold');
  await expect.poll(() => first.compaction()?.stage, { timeout: 15000 }).toBe('compact');
  await expect.poll(() => readWire(env.workDir).some(l =>
    promptTexts([l])[0]?.includes('compact-hold') && promptTexts([l])[0]?.includes('[COSYEE_COMPACT]')), { timeout: 15000 })
    .toBe(true);
  await expect.poll(() => existsSync(path.join(env.workDir, 'hold-once-done')), { timeout: 5000 }).toBe(true);
  expect(first.dual.local.nativeId('s1')).toBe(id1);
  expect(first.record()?.native?.extra).not.toMatchObject({ pendingSummary: expect.anything() });
  const recordBeforeStop = first.compaction();
  const nativeBeforeStop = first.record()?.native?.id;
  await first.stop();
  expect(recordBeforeStop).toMatchObject({ stage: 'compact', attempt: 1 });
  expect(nativeBeforeStop).toBe(id1);

  const second = await openHarness(env);
  // 重启未轮换：先恢复，loadSession 触发重试。
  await second.runner.loadSession?.();
  await phase(second, 'done');
  const id2 = second.dual.local.nativeId('s1')!;
  expect(id2).toBeTruthy();
  expect(id2).not.toBe(id1);
  expect(second.record()?.native).toMatchObject({ id: id2, extra: { pendingSummary: '压缩摘要内容' } });
  const compactPrompts = promptTexts(readWire(env.workDir)).filter(t => t.includes('[COSYEE_COMPACT]'));
  expect(compactPrompts).toHaveLength(2); // 首次挂起 + 重启重试一次
  second.send('重试后');
  await expect.poll(() => second.shown, { timeout: 15000 }).toEqual(['重试后']);
  await expect.poll(() => second.compaction(), { timeout: 15000 }).toBeUndefined();
  const wire = readWire(env.workDir);
  expect(promptTexts(wire).filter(t => t.includes('<conversation_summary>'))).toHaveLength(1);
  expect(second.record()?.native?.extra).not.toMatchObject({ pendingSummary: expect.anything() });
  await second.stop();
});

it('Agy 压缩失败后保留原会话与历史，可继续发送且三次失败后停止重试', async () => {
  const env = fakeWork(tempRoot('fail'));
  const h = await openHarness(env);
  h.send('第一句');
  await expect.poll(() => h.ends.length, { timeout: 15000 }).toBe(1);
  const id1 = h.dual.local.nativeId('s1')!;
  h.send('/compact compact-fail-error');
  await phase(h, 'failed');
  expect(h.compaction()).toBeUndefined();
  expect(h.dual.local.nativeId('s1')).toBe(id1);
  expect(h.record()?.native?.id).toBe(id1);
  expect(h.record()?.native?.extra).not.toMatchObject({ pendingSummary: expect.anything() });
  const compactPrompts = promptTexts(readWire(env.workDir)).filter(t => t.includes('[COSYEE_COMPACT]'));
  expect(compactPrompts).toHaveLength(3);
  // 失败后原会话仍可发送，不换会话、不注入摘要。
  const endsBefore = h.ends.length;
  h.send('失败后继续');
  await expect.poll(() => h.shown, { timeout: 15000 }).toEqual(['第一句', '失败后继续']);
  await expect.poll(() => h.ends.length, { timeout: 15000 }).toBeGreaterThan(endsBefore);
  expect(h.ends.at(-1)).toMatchObject({ ok: true });
  expect(h.dual.local.nativeId('s1')).toBe(id1);
  const wire = readWire(env.workDir);
  expect(promptTexts(wire).at(-1)).toBe('失败后继续');
  expect(promptTexts(wire).filter(t => t.includes('<conversation_summary>'))).toHaveLength(0);
  expect(promptSessionIds(wire).at(-1)).toBe(id1);
  await h.stop();
});

it('Agy 压缩取消后保留原会话，可继续发送且不写入待用摘要', async () => {
  const env = fakeWork(tempRoot('cancel'), true);
  const h = await openHarness(env);
  h.send('第一句');
  await expect.poll(() => h.ends.length, { timeout: 15000 }).toBe(1);
  const id1 = h.dual.local.nativeId('s1')!;
  h.send('/compact compact-hold');
  await expect.poll(() => h.compaction()?.stage, { timeout: 15000 }).toBe('compact');
  await expect.poll(() => readWire(env.workDir).some(l =>
    promptTexts([l])[0]?.includes('compact-hold') && promptTexts([l])[0]?.includes('[COSYEE_COMPACT]')), { timeout: 15000 })
    .toBe(true);
  await expect.poll(() => existsSync(path.join(env.workDir, 'hold-once-done')), { timeout: 5000 }).toBe(true);
  h.runner.interrupt();
  await phase(h, 'failed');
  expect(h.compaction()).toBeUndefined();
  expect(h.dual.local.nativeId('s1')).toBe(id1);
  expect(h.record()?.native?.extra).not.toMatchObject({ pendingSummary: expect.anything() });
  await expect.poll(() => h.runner.status, { timeout: 5000 }).toBe('idle');
  const endsBefore = h.ends.length;
  h.send('取消后继续');
  await expect.poll(() => h.shown, { timeout: 15000 }).toEqual(['第一句', '取消后继续']);
  await expect.poll(() => h.ends.length, { timeout: 15000 }).toBeGreaterThan(endsBefore);
  expect(h.ends.at(-1)).toMatchObject({ ok: true });
  expect(h.dual.local.nativeId('s1')).toBe(id1);
  const wire = readWire(env.workDir);
  expect(promptTexts(wire).at(-1)).toBe('取消后继续');
  expect(promptTexts(wire).filter(t => t.includes('<conversation_summary>'))).toHaveLength(0);
  await h.stop();
});

it('Agy 用量、上下文与 mainUsage 读数在压缩前后可用', async () => {
  const env = fakeWork(tempRoot('usage'));
  const h = await openHarness(env);
  h.send('第一句');
  await expect.poll(() => h.ends.length, { timeout: 15000 }).toBe(1);
  const usage = h.dual.mainUsage('s1');
  expect(usage).toBeTruthy();
  const points = [...usage!.points];
  expect(points.length).toBeGreaterThan(0);
  expect(h.contexts.length).toBeGreaterThan(0);
  expect(h.contexts.at(-1)).toMatchObject({ usedTokens: 20, windowTokens: 1000 });
  h.send('/compact');
  await phase(h, 'done');
  // 压缩完成后仍按 Agy 返回用量账本与上下文读数。
  const after = h.dual.mainUsage('s1');
  expect(after).toBeTruthy();
  const afterPoints = [...after!.points];
  expect(afterPoints.length).toBeGreaterThanOrEqual(points.length);
  expect(afterPoints.some(p => points.some(old => old.id === p.id))).toBe(true);
  expect(h.contexts.at(-1)).toMatchObject({ usedTokens: null, windowTokens: null });
  await h.stop();
});

it('localSpawn 的 acp 分支清除继承身份、叠加 overlay，并解析带空格的 Agy 垫片', async () => {
  if (process.platform !== 'win32') return;
  const root = tempRoot('spawn');
  const dir = path.join(root, 'dir with space');
  mkdirSync(dir, { recursive: true });
  const native = path.join(dir, 'agy.exe');
  copyFileSync(process.execPath, native);
  const shim = path.join(dir, 'agy.cmd');
  writeFileSync(shim, '@echo off\r\n"%~dp0agy.exe" %*\r\n');
  const childEnv = {
    AGY_KEEP: 'overlay-value',
    KEEP_ME: 'kept',
  };
  const saved = {
    COSYEE_AGENT_TOKEN: process.env.COSYEE_AGENT_TOKEN,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    CLAUDE_CODE_X: process.env.CLAUDE_CODE_X,
    AGY_KEEP: process.env.AGY_KEEP,
  };
  process.env.COSYEE_AGENT_TOKEN = 'token-should-strip';
  process.env.ANTHROPIC_API_KEY = 'key-should-strip';
  process.env.CLAUDE_CODE_X = 'claude-should-strip';
  process.env.AGY_KEEP = 'base-value';
  cleanups.push(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const spawn = localSpawn({} as never, () => undefined, undefined, 'agy');
  const proc = spawn(shim, ['-e', 'console.log(JSON.stringify(process.env))'], {
    cwd: root, env: childEnv,
  } as never) as ReturnType<DriverContext['spawn']> & { child: { stdout: NodeJS.ReadableStream } };
  let out = '';
  proc.child.stdout.setEncoding('utf8');
  proc.child.stdout.on('data', (chunk: string) => { out += chunk; });
  const exited = await proc.exited;
  expect(exited.code).toBe(0);
  const seen = JSON.parse(out.trim().split('\n').at(-1)!);
  expect(seen).toMatchObject({ KEEP_ME: 'kept', AGY_KEEP: 'overlay-value' });
  expect(seen.COSYEE_AGENT_TOKEN).toBeUndefined();
  expect(seen.ANTHROPIC_API_KEY).toBeUndefined();
  expect(seen.CLAUDE_CODE_X).toBeUndefined();
  expect(() => spawn(process.execPath, [], { env: { COSYEE_PI_PIPE: '1' } } as never))
    .toThrowError(expect.objectContaining({ code: 'ACCOUNT_UNAVAILABLE' }));
  expect(() => spawn(process.execPath, [], { [claudeLaunch]: {} } as never))
    .toThrowError(expect.objectContaining({ code: 'ACCOUNT_UNAVAILABLE' }));
});

it('Agy 压缩取消还没收尾就发消息：留到下一轮送达，后续消息照常，不留未确认投递', async () => {
  const env = fakeWork(tempRoot('cancel-race'), true);
  const h = await openHarness(env);
  h.send('第一句');
  await expect.poll(() => h.ends.length, { timeout: 15000 }).toBe(1);
  const id1 = h.dual.local.nativeId('s1')!;
  h.send('/compact compact-hold');
  await expect.poll(() => h.compaction()?.stage, { timeout: 15000 }).toBe('compact');
  await expect.poll(() => existsSync(path.join(env.workDir, 'hold-once-done')), { timeout: 5000 }).toBe(true);
  h.runner.interrupt();
  await phase(h, 'failed');
  h.send('太早');
  h.send('取消后继续');
  await expect.poll(() => h.shown, { timeout: 15000 }).toEqual(['第一句', '太早', '取消后继续']);
  await expect.poll(() => h.runner.status, { timeout: 5000 }).toBe('idle');
  h.send('空闲后再发');
  await expect.poll(() => h.shown, { timeout: 15000 }).toEqual(['第一句', '太早', '取消后继续', '空闲后再发']);
  expect(h.failed).toEqual([]);
  expect(h.store.receipts.blocked('s1')).toEqual([]);
  expect(h.dual.local.nativeId('s1')).toBe(id1);
  const sent = promptTexts(readWire(env.workDir)).join('\n');
  for (const text of ['太早', '取消后继续', '空闲后再发']) expect(sent.split(text)).toHaveLength(2);
  await h.stop();
});

it('assemble directory 按账号位置解析站点：虚拟机/未选网 Agy、混跑本机与虚拟机 Agy、Pi 及 KiroCLI 均不误报只能在虚拟机里使用', async () => {
  const root = tempRoot('vm-directory');
  const savedHome = process.env.COSYEE_HOME;
  process.env.COSYEE_HOME = path.join(root, 'cosyee-home');
  cleanups.push(() => {
    if (savedHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = savedHome;
  });

  const workDir = path.join(root, 'work');
  const agyHostDir = path.join(root, 'agy-host-acc');
  const agyVmDir = path.join(isolatedAccountsRoot('agy'), 'agy-vm-1');
  const agyNoNetDir = path.join(isolatedAccountsRoot('agy'), 'agy-nonet-1');
  const piVmDir = path.join(root, 'pi-vm-1');
  const kiroVmDir = path.join(isolatedAccountsRoot('kirocli'), 'kiro-vm-1');
  const kiroHostDir = path.join(root, 'kiro-host-1');
  for (const d of [workDir, agyHostDir, agyVmDir, agyNoNetDir, piVmDir, kiroVmDir, kiroHostDir]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(path.join(kiroVmDir, 'cosyee-api.json'), JSON.stringify({
    apiKey: 'fixture', authType: 'apiKey', kiro: { method: 'builderId', cli: true },
  }));

  const agyMap = new Map<string, string>([
    ['agy-host-1', agyHostDir],
    ['agy-vm-1', agyVmDir],
    ['agy-nonet-1', agyNoNetDir],
  ]);
  const agyAccounts = {
    list: () => ({ list: [...agyMap.keys()].map(id => ({ id, label: id, loggedIn: true, active: false })) }),
    accountFor: (id: string) => agyMap.has(id) ? { dir: agyMap.get(id)! } : null,
  };
  const piAdapter = createPiAdapter({
    machine: 'local',
    accounts: async () => [{ id: 'pi-vm-1', label: 'Pi VM', home: piVmDir, state: 'ready' }],
    install: async () => ({ kind: 'npm', package: 'pi', bin: 'pi', version: '1.0.0' }),
    quota: async () => null,
  });
  const kiroList = [
    { id: 'kiro-vm-1', dir: kiroVmDir, label: 'Kiro VM' },
    { id: 'kiro-host-1', dir: kiroHostDir, label: 'Kiro Host' },
  ];
  // 模拟每账号各自决定本机还是虚拟机（不传 routing.sandbox，也不依赖全局位置）：
  // agy-vm-1 绑了命名空间 ns-1；agy-nonet-1 没选网络（返回 '' -> mode:'vm'）；agy-host-1 在本机（返回 null -> mode:'host'）。
  const nsMap: Record<string, string | null> = {
    'agy:agy-host-1': null,
    'agy:agy-vm-1': 'ns-1',
    'agy:agy-nonet-1': '',
    'pi:pi-vm-1': 'ns-1',
    'kirocli:kiro-vm-1': 'ns-1',
    'kirocli:kiro-host-1': null,
  };
  const gate = new RuntimeGate();
  const dual = new DualApplication(() => ({
    accounts: {} as never,
    codexAccounts: {} as never,
    gate,
    database: path.join(root, 'dual.sqlite'),
    agy: { accounts: agyAccounts, watch: () => () => {} },
    piAdapter,
    kirocli: {
      listKiroAccounts: () => kiroList,
      accountSource: {
        check: () => ({ usable: true, reason: null }),
        accountFor: (id: string) => kiroList.find(a => a.id === id) ?? null,
        activeAccount: () => kiroList[0]!,
      },
      pool: { resolve: async () => ({ namespaceId: null, baseUrl: 'http://127.0.0.1:1', group: 'g', credentialId: 1 }) },
      tokens: { apiKey: () => null, accessToken: async () => ({ accessToken: 't', expiresAt: '', authMethod: 'social', provider: 'Google' }) },
      service: { balance: async () => ({ subscription: 'Pro', used: 0, limit: 100 }), cachedBalance: () => null },
      credentialIdOf: () => 1,
    },
    routing: {
      machine: 'local',
      gate,
      sandbox: {
        open: async () => { throw new Error('unused in directory test'); },
      },
      bindings: {
        namespaceOf: (ref: { type: string; accountId: string }) => nsMap[`${ref.type}:${ref.accountId}`] ?? null,
        info: (ref: { type: string; accountId: string }) => ref.accountId === 'agy-nonet-1'
          ? { mode: 'proxy', placement: 'vm', state: 'blocked', reason: '请先为账号选择网络' }
          : nsMap[`${ref.type}:${ref.accountId}`] === null
            ? { mode: 'direct', placement: 'host', state: 'ok' }
            : { mode: 'proxy', placement: 'vm', state: 'ok' },
        onChange: () => () => {},
      },
      route: {
        routeOf: (ref: { type: string; accountId: string }) => {
          const ns = nsMap[`${ref.type}:${ref.accountId}`];
          if (ns == null) return { place: 'host' };
          return ns ? { place: 'vm', via: 'node', nodeId: ns } : { place: 'vm', via: 'unset' };
        },
        onChange: () => () => {},
      },
    },
  } as never));
  const local = dual.local;
  cleanups.push(() => dual.dispose());

  const makeCtx = (engine: 'agy' | 'pi' | 'kirocli', accountId: string, dir: string, sessionId: string) => ({
    engine,
    accountId,
    init: {
      sessionId,
      cwd: workDir,
      isNew: true,
      account: { id: accountId, dir },
      config: {},
      decisions: { compactContext: () => '', resetCycle() {}, takeReminders: () => [] },
      hooks: { onStatus() {}, onExit() {}, onSettings() {}, onTurnEnd() {}, onEvent() {} },
    },
    onNativeId() {},
    deny: () => [],
    onDelivery() {},
    onSendFailed() {},
    onContext() {},
    onCompression() {},
  });

  // 1. 虚拟机 Agy 账号不应报「这个账号只能在虚拟机里使用」
  const sVm = await local.open(makeCtx('agy', 'agy-vm-1', agyVmDir, 's-agy-vm') as never);
  expect((await sVm.info()).account.accountId).toBe('agy-vm-1');
  // 2. 没选网络的虚拟机 Agy 账号不应报「这个账号只能在虚拟机里使用」，应进入网络检查并报「请先为账号选择网络」
  await expect(local.open(makeCtx('agy', 'agy-nonet-1', agyNoNetDir, 's-agy-nonet') as never))
    .rejects.toMatchObject({ message: '请先为账号选择网络' });
  // 3. 同一实例里本机 Agy 账号照常可用
  const sHost = await local.open(makeCtx('agy', 'agy-host-1', agyHostDir, 's-agy-host') as never);
  expect((await sHost.info()).account.accountId).toBe('agy-host-1');
  // 4. 虚拟机 Pi 账号按 sandbox 挂载还原宿主目录
  const sPi = await local.open(makeCtx('pi', 'pi-vm-1', piVmDir, 's-pi-vm') as never);
  expect((await sPi.info()).account.accountId).toBe('pi-vm-1');
  // 5. KiroCLI 按每账号位置解析，即使 routing.sandbox 存在，虚拟机与本机账号也能同时共存
  const sKiroVm = await local.open(makeCtx('kirocli', 'kiro-vm-1', kiroVmDir, 's-kiro-vm') as never);
  expect((await sKiroVm.info()).account.accountId).toBe('kiro-vm-1');
  const sKiroHost = await local.open(makeCtx('kirocli', 'kiro-host-1', kiroHostDir, 's-kiro-host') as never);
  expect((await sKiroHost.info()).account.accountId).toBe('kiro-host-1');
});
