import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuotaMemory } from '../delegate/quota.js';
import { createClaudeRunner } from './claudeRunner.js';
import { createPiRunner } from './piRunner.js';
import { StaleTranslateAccountError, TranslateEngine, type TranslateRunner } from './engine.js';

const spawn = vi.hoisted(() => vi.fn<(bin: string, args: readonly string[]) => Child>());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), spawn,
}));
vi.mock('../childRegistry.js', async original => ({
  ...await original<typeof import('../childRegistry.js')>(), recordChild: vi.fn(),
}));

type Family = 'claude' | 'pi';
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const input = (signal = new AbortController().signal) => ({
  text: 'hi', lang: 'zh' as const, signal, onDelta: vi.fn(), onUsage: vi.fn(),
});

class Child extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly writes: { type: string; id?: string }[] = [];
  readonly closed = vi.fn();
  readonly settings?: string;

  constructor(readonly pid: number, args: readonly string[]) {
    super();
    const i = args.indexOf('--settings');
    if (i !== -1) this.settings = args[i + 1];
    this.once('close', this.closed);
    this.stdin.on('data', line => this.writes.push(JSON.parse(line.toString())));
  }

  send(msg: object) { this.stdout.write(JSON.stringify(msg) + '\n'); }

  ready() {
    this.emit('spawn');
    const state = this.writes.find(w => w.type === 'get_state');
    if (state) this.send({ type: 'response', id: state.id, command: 'get_state', success: true });
  }

  get prompts() { return this.writes.filter(w => w.type === 'user' || w.type === 'prompt'); }

  complete(text: string) {
    const prompt = this.prompts[0]!;
    if (prompt.type === 'user') {
      this.send({ type: 'stream_event', event: { type: 'message_start', message: {
        id: 'msg-1', model: 'test', usage: { input_tokens: 17, output_tokens: 1 },
      } } });
      this.send({ type: 'result', subtype: 'success', result: text });
    } else {
      this.send({ type: 'response', id: prompt.id, command: 'prompt', success: true });
      this.send({ type: 'message_end', message: {
        role: 'assistant', model: 'test', usage: { input: 17, output: 1 }, content: [{ type: 'text', text }],
      } });
      this.send({ type: 'agent_settled' });
    }
  }
}

let dir: string;
const children: Child[] = [];
const runners: TranslateRunner[] = [];
const engines: TranslateEngine[] = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'translate-guard-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
  vi.stubEnv('PI_CODING_AGENT_DIR', path.join(dir, 'pi'));
  spawn.mockReset().mockImplementation((_bin, args) => {
    const child = new Child(9000 + children.length, args);
    children.push(child);
    return child;
  });
});
afterEach(async () => {
  for (const engine of engines.splice(0)) engine.dispose();
  for (const runner of runners.splice(0)) runner.dispose();
  for (const child of children.splice(0)) if (!child.closed.mock.calls.length) child.emit('close', 0);
  await flush();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(family: Family, guarded = true) {
  const route = { backend: family, group: family, model: null, effort: null };
  const generations = new Map([['same', 1], ['next', 3]]);
  const finish = vi.fn();
  const kill = vi.fn();
  const account = vi.fn((id: string) => ({ id, dir: path.join(dir, id), mainDir: path.join(dir, id), provider: 'test' }));
  const executionGeneration = vi.fn((id: string) => generations.get(id));
  const create = () => {
    const deps = {
      candidates: () => ['same', 'next'], cwd: () => dir, kill,
      ...(guarded ? { executionGeneration } : {}),
    };
    const runner = family === 'claude'
      ? createClaudeRunner({ ...deps, claudePath: () => 'fake-claude', prepare: account, apiConfigFor: () => null, finish }, route)
      : createPiRunner({ ...deps, accountFor: account, info: () => ({
          rawPath: 'fake-pi', cliJs: null, pkgRoot: null, installKind: 'custom',
        }) }, route);
    runners.push(runner);
    return runner;
  };
  const warm = () => {
    const engine = new TranslateEngine({ factory: { create }, log: () => {} });
    engines.push(engine);
    engine.applyConfig({ route, warm: true, target: 'zh', alt: 'en' });
    return engine;
  };
  return { create, warm, account, executionGeneration, generations, finish, kill };
}

describe.each(['claude', 'pi'] as const)('%s 译文账号与进程收尾', family => {
  it.each([
    ['同代', '成功'], ['同代', '额度不足'], ['重登', '成功'], ['重登', '额度不足'],
  ])('%s 后原请求%s，只更新原代额度', async (change, outcome) => {
    const f = fixture(family);
    const quota = new QuotaMemory();
    const key = { backend: family, accountId: 'same', model: null };
    const engine = new TranslateEngine({
      factory: { create: (_, opts) => {
        if (opts?.exclude?.includes('same')) throw new Error('没有其他候选');
        return f.create();
      } },
      quota, log: () => {},
    });
    engines.push(engine);
    engine.applyConfig({ route: { backend: family, group: family, model: null, effort: null }, warm: false, target: 'zh', alt: 'en' });
    const req = input();
    const pending = engine.translate(req);
    const child = children[0]!;
    child.ready();
    await flush();
    expect(child.prompts).toHaveLength(1);
    if (change === '重登') f.generations.set('same', 2);
    if (outcome === '成功') {
      quota.record(key);
      expect(quota.check(key)).not.toBeNull();
      child.complete('完成');
      await expect(pending).resolves.toMatchObject({ text: '完成' });
      expect(req.onUsage).toHaveBeenCalledWith(expect.objectContaining({ input: 17 }),
        expect.objectContaining({ backend: family, account: 'same' }));
      expect(quota.check(key) !== null).toBe(change === '重登');
    } else {
      const message = family === 'claude' ? 'Claude AI usage limit reached' : 'Quota exceeded: 429 rate limit exceeded';
      if (family === 'claude') child.send({ type: 'result', is_error: true, result: message });
      else {
        child.send({ type: 'response', id: child.prompts[0]!.id, success: true });
        child.send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: message } });
        child.send({ type: 'agent_settled' });
      }
      await expect(pending).rejects.toThrow(message);
      expect(quota.check(key) !== null).toBe(change === '同代');
    }
    expect(f.kill.mock.calls).toEqual([[child.pid]]);
    expect(spawn).toHaveBeenCalledOnce();
    child.emit('close', 0);
    expect(f.finish).toHaveBeenCalledTimes(family === 'claude' && change === '同代' ? 1 : 0);
  });

  it('选中后到启动前换代，拒绝启动、写回或换号', () => {
    const f = fixture(family);
    f.account.mockImplementationOnce(id => {
      f.generations.set(id, 2);
      return { id, dir, mainDir: dir, provider: 'test' };
    });
    expect(f.create).toThrow(StaleTranslateAccountError);
    expect(f.account.mock.calls).toEqual([['same']]);
    expect(spawn).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
  });

  it.each(['取消', '停用', '重登', '读取异常'])('等待 ready 时%s，迟到就绪不能投递', async action => {
    const f = fixture(family);
    const runner = f.create();
    const child = children[0]!;
    const abort = new AbortController();
    const pending = runner.run(input(abort.signal));
    if (action === '取消') {
      abort.abort();
      await expect(pending).rejects.toThrow('已取消');
      child.ready();
    } else {
      if (action === '停用') f.generations.delete('same');
      if (action === '重登') f.generations.set('same', 2);
      if (action === '读取异常') f.executionGeneration.mockImplementationOnce(() => { throw Error('synthetic'); });
      child.ready();
      await expect(pending).rejects.toThrow(StaleTranslateAccountError);
    }
    runner.dispose();
    await flush();
    expect(child.prompts).toHaveLength(0);
    expect(f.kill.mock.calls).toEqual([[child.pid]]);
    expect(spawn).toHaveBeenCalledOnce();
    expect(f.finish).not.toHaveBeenCalled();
    child.emit('close', 0);
    expect(f.finish).toHaveBeenCalledTimes(family === 'claude' && action === '取消' ? 1 : 0);
  });

  it('就绪后组装正文期间换代，在写入前最后一次复核', async () => {
    const f = fixture(family);
    const runner = f.create();
    const child = children[0]!;
    child.ready();
    await runner.ready;
    const pending = runner.run({
      ...input(),
      get text() {
        f.generations.set('same', 2);
        return 'hi';
      },
    });
    await expect(pending).rejects.toThrow(StaleTranslateAccountError);
    expect(child.prompts).toHaveLength(0);
    expect(f.kill.mock.calls).toEqual([[child.pid]]);
    child.emit('close', 0);
    expect(f.finish).not.toHaveBeenCalled();
  });

  it('未收到变更通知时，就绪回调也会丢弃过期的空闲进程', async () => {
    const f = fixture(family);
    const engine = f.warm();
    f.generations.delete('same');
    children[0]!.ready();
    await flush();
    expect(engine.state().status).toBe('off');
    expect(f.kill.mock.calls).toEqual([[children[0]!.pid]]);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it.each([true, false])('正常完成后等 close 清理，注入代次=%s', async guarded => {
    const f = fixture(family, guarded);
    const runner = f.create();
    const child = children[0]!;
    const exited = vi.fn();
    void runner.exited.then(exited);
    expect(runner.accountGeneration).toBe(guarded ? 1 : undefined);
    child.ready();
    const pending = runner.run(input());
    await flush();
    expect(child.prompts).toHaveLength(1);
    child.complete('完成');
    await expect(pending).resolves.toMatchObject({ text: '完成' });
    runner.dispose();
    child.emit('exit', 0);
    await flush();
    expect(f.kill.mock.calls).toEqual([[child.pid]]);
    expect(child.closed).not.toHaveBeenCalled();
    expect(exited).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
    if (family === 'claude') expect(fs.existsSync(child.settings!)).toBe(true);
    child.emit('close', 0);
    child.emit('close', 0);
    await flush();
    if (family === 'claude') {
      expect(fs.existsSync(child.settings!)).toBe(false);
      expect(f.finish.mock.calls).toEqual([['same']]);
      expect(exited).not.toHaveBeenCalled();
    } else {
      expect(exited).toHaveBeenCalledOnce();
      expect(exited.mock.calls[0]![0]).toContain('（0）');
    }
    if (!guarded) expect(f.executionGeneration).not.toHaveBeenCalled();
  });

  it('意外退出到 close 才通知引擎，重复事件不重复收尾', async () => {
    const f = fixture(family);
    const runner = f.create();
    const child = children[0]!;
    const exited = vi.fn();
    void runner.exited.then(exited);
    child.ready();
    await runner.ready;
    child.emit('exit', 2);
    await flush();
    expect(exited).not.toHaveBeenCalled();
    child.emit('close', 2);
    await expect(runner.exited).resolves.toContain('（2）');
    runner.dispose();
    expect(f.kill).not.toHaveBeenCalled();
    expect(exited).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledTimes(family === 'claude' ? 1 : 0);
  });

  it('带 PID 的进程报错不代表物理关闭，Pi 仍等 close，Claude 只提前报告异常', async () => {
    const f = fixture(family);
    const runner = f.create();
    const child = children[0]!;
    const exited = vi.fn();
    void runner.exited.then(exited);
    child.ready();
    await runner.ready;
    child.emit('error', new Error('synthetic'));
    await flush();
    expect(child.closed).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
    expect(exited).toHaveBeenCalledTimes(family === 'claude' ? 1 : 0);
    if (family === 'claude') expect(fs.existsSync(child.settings!)).toBe(true);
    f.generations.set('same', 2);
    child.emit('close', 1);
    await flush();
    expect(exited).toHaveBeenCalledOnce();
    expect(f.finish).not.toHaveBeenCalled();
    if (family === 'claude') expect(fs.existsSync(child.settings!)).toBe(false);
  });

  it.each(['启动中', '就绪后'])('%s只丢弃同族同 ID 的失效待命对象，下一次请求才选新账号', async phase => {
    const f = fixture(family);
    const engine = f.warm();
    const old = children[0]!;
    if (phase === '就绪后') {
      old.ready();
      await flush();
      expect(engine.state().status).toBe('ready');
    }
    const key = { family, id: 'same' };
    engine.dropIdle(key);
    f.generations.delete('same');
    engine.dropIdle({ family: family === 'pi' ? 'claude' : 'pi', id: 'same' });
    engine.dropIdle({ family, id: 'next' });
    expect(f.kill).not.toHaveBeenCalled();
    engine.dropIdle(key);
    engine.dropIdle(key);
    if (phase === '启动中') old.ready();
    await flush();
    expect(engine.state().status).toBe('off');
    expect(f.kill.mock.calls).toEqual([[old.pid]]);
    expect(spawn).toHaveBeenCalledOnce();
    expect(old.prompts).toHaveLength(0);
    const next = engine.translate(input());
    const fresh = children[1]!;
    expect(runners[1]).toMatchObject({ accountFamily: family, accountId: 'next', accountGeneration: 3 });
    old.emit('close', 0);
    fresh.ready();
    await flush();
    expect(f.finish).not.toHaveBeenCalled();
    expect(fresh.prompts).toHaveLength(1);
    expect(f.kill.mock.calls).toEqual([[old.pid]]);
    fresh.complete('新账号');
    await expect(next).resolves.toMatchObject({ text: '新账号' });
    fresh.emit('close', 0);
    expect(f.finish.mock.calls).toEqual(family === 'claude' ? [['next']] : []);
  });

  it('待命对象已被领取时换代，等待结束后阻止投递，下一次正常重选', async () => {
    const f = fixture(family);
    const engine = f.warm();
    const pending = engine.translate(input());
    f.generations.set('same', 2);
    engine.dropIdle({ family, id: 'same' });
    expect(f.kill).not.toHaveBeenCalled();
    children[0]!.ready();
    await expect(pending).rejects.toThrow(StaleTranslateAccountError);
    expect(children[0]!.prompts).toHaveLength(0);
    expect(engine.state().status).toBe('off');
    expect(spawn).toHaveBeenCalledOnce();
    const next = engine.translate(input());
    expect(runners[1]).toMatchObject({ accountFamily: family, accountId: 'same', accountGeneration: 2 });
    children[1]!.ready();
    await flush();
    children[1]!.complete('新代');
    await expect(next).resolves.toMatchObject({ text: '新代' });
  });

  it('热备和临时进程并发发送后重登，均保留原结果及用量，旧代不写回', async () => {
    const f = fixture(family);
    const engine = f.warm();
    const requests = [input(), input()];
    const pending = requests.map(r => engine.translate(r));
    expect(children).toHaveLength(2);
    for (const child of children) child.ready();
    await flush();
    expect(children.map(c => c.prompts.length)).toEqual([1, 1]);
    f.generations.set('same', 2);
    engine.dropIdle({ family, id: 'same' });
    expect(f.kill).not.toHaveBeenCalled();
    for (const i of [1, 0]) {
      const child = children[i]!;
      child.complete('完成' + i);
      await expect(pending[i]).resolves.toMatchObject({ text: '完成' + i });
      expect(requests[i]!.onUsage).toHaveBeenCalledWith(
        expect.objectContaining({ input: 17 }), expect.objectContaining({ backend: family, account: 'same' }),
      );
      child.emit('close', 0);
      if (family === 'claude') expect(fs.existsSync(child.settings!)).toBe(false);
    }
    expect(f.kill.mock.calls).toEqual([[children[1]!.pid], [children[0]!.pid]]);
    expect(f.finish).not.toHaveBeenCalled();
    expect(engine.state().status).toBe('off');
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('发送后取消只结束本次，迟到回复不会重复结束或投递', async () => {
    const f = fixture(family);
    const runner = f.create();
    const child = children[0]!;
    child.ready();
    const ac = new AbortController();
    const req = input(ac.signal);
    const pending = runner.run(req);
    await flush();
    expect(child.prompts).toHaveLength(1);
    ac.abort();
    await expect(pending).rejects.toThrow('已取消');
    child.complete('迟到');
    await flush();
    expect(req.onDelta).not.toHaveBeenCalled();
    expect(child.writes.filter(w => w.type === 'abort')).toHaveLength(family === 'pi' ? 1 : 0);
    expect(f.kill.mock.calls).toEqual([[child.pid]]);
    expect(f.finish).not.toHaveBeenCalled();
    child.emit('close', 0);
    await expect(runner.run(input())).rejects.toThrow('只能用一次');
    expect(child.prompts).toHaveLength(1);
    expect(f.finish.mock.calls).toEqual(family === 'claude' ? [['same']] : []);
  });
});
