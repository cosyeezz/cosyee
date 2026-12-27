// 旧执行器建的会话只有原生记录和绑定，引擎库里没有登记。续接时沿用原记录，续不上就报错，不改原记录、不另建会话。
// Pi 见 routing.test.ts“认领旧 Pi 会话并保留回退文件”，Agy 见同文件“registers all seven local engines…”。
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { CONFIG, crashFixture, SID, until } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
afterEach(() => f.dispose());

const THREAD = '33333333-3333-4333-8333-333333333333';
const files = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name));

function claude(write: boolean) {
  f = crashFixture();
  const h = f.boot();
  const row = (uuid: string, parentUuid: string | null, type: string, content: unknown) => JSON.stringify({ type, uuid, parentUuid, sessionId: SID,
    cwd: h.cwd, timestamp: new Date(0).toISOString(), message: { role: type, content, ...(type === 'assistant' && { id: 'm1', model: 'sonnet' }) } }) + '\n';
  const old = row(SID.replace(/2/g, '4'), null, 'user', '旧问题') + row(SID.replace(/2/g, '5'), SID.replace(/2/g, '4'), 'assistant', [{ type: 'text', text: '旧回答' }]);
  const file = h.history();
  if (write) fs.writeFileSync(file, old);
  return { h, old, file, native: SID, dir: path.dirname(file) };
}
function codex(write: boolean) {
  f = crashFixture('codex');
  const h = f.boot();
  const old = JSON.stringify([{ id: 'old-turn', status: 'completed', items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: '旧问题' }] },
    { id: 'a1', type: 'agentMessage', text: '旧回答' }] }]);
  const dir = path.join(h.home, 'codex'), file = path.join(dir, `thread-${THREAD}.json`);
  if (write) fs.writeFileSync(file, old);
  h.sessionStore.bind(SID, { engine: 'codex', accountId: 'a', nativeId: THREAD });
  return { h, old, file, native: THREAD, dir };
}
const engines = { claude, codex };

it.each(['claude', 'codex'] as const)('%s：旧会话沿用原记录续接，旧内容保留', async engine => {
  const { h, old, file, native } = engines[engine](true);
  h.send('接着做');
  await until(() => f.received().length && h.manager['runners'].get(SID)?.status === 'idle' && fs.readFileSync(file, 'utf8').includes('接着做'), '没有续接');
  expect(f.starts()).toMatchObject([{ start: native, resume: true }]);
  expect(f.received()).toEqual([expect.stringContaining('接着做')]);
  const now = fs.readFileSync(file, 'utf8');
  if (engine === 'claude') expect(now.startsWith(old)).toBe(true);
  else expect(JSON.parse(now)[0]).toEqual(JSON.parse(old)[0]);
  expect(now).toContain('接着做');
  expect(h.store.get(SID)?.native?.id).toBe(native);
  expect(h.stop).toBeNull();
});

it('codex：原记录已不在时报出原因，不另建会话', async () => {
  const { h, dir } = codex(false);
  const before = files(dir);
  h.send('接着做');
  await until(() => h.errors.length, '没有报错');
  await h.dual.local.mailbox.whenIdle(SID);
  expect(h.errors.join()).toContain('找不到这个会话的原生记录');
  expect(h.errors).toHaveLength(1);
  expect(h.stop).toMatchObject({ state: 'stopped', reason: expect.stringContaining('找不到这个会话的原生记录') });
  expect(f.starts()).toEqual([]);
  expect(f.received()).toEqual([]);
  expect(files(dir)).toEqual(before);
});

it('claude：引擎登记过的会话原记录丢了就报错；从没登记过的按同一编号新建', async () => {
  const { h, file } = claude(true);
  h.send('接着做');
  await until(() => f.received().length && h.manager['runners'].get(SID)?.status === 'idle', '没有续接');
  await h.close();
  const copy = f.crash();
  fs.rmSync(f.historyOf(copy));
  const lost = f.boot(copy);
  f.clear();
  lost.send('再接着做');
  await until(() => lost.errors.length, '没有报错');
  expect(lost.errors.join()).toContain('原生记录尚未落盘或已丢失');
  expect(f.starts()).toEqual([]);
  expect(fs.existsSync(lost.history())).toBe(false);
  expect(fs.existsSync(file)).toBe(true);
  await f.dispose();

  const fresh = claude(false).h;
  fresh.send('开始');
  await until(() => f.received().length, '没有新建');
  expect(f.starts()).toMatchObject([{ start: SID, resume: false }]);
});

it.each(['交接', '重试'])('%s：系统头启动失败，保留引擎停止记录并返回明确错误', async mode => {
  const { h } = claude(true);
  h.sessionStore.setConfig(SID, CONFIG);
  fs.writeFileSync(path.join(f.root, 'cli.cjs'), `if (process.argv.includes('--version')) console.log('2.1.351'); else process.exitCode = 1;`);
  if (mode === '交接') {
    const runner = h.manager['recoveryRunner'](SID, h.cwd, CONFIG, true);
    await runner.holdForHandoff(THREAD);
    await expect(runner.send('整理', CONFIG, THREAD, 'later', undefined, 'system')).rejects.toThrow();
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatch(/已断开|已退出/);
  } else {
    h.stops.set(SID, { kind: 'fatal', reason: '原记录', state: 'stopped', attempts: 0, at: 1, cwd: h.cwd });
    expect(await h.manager.coordinator.retry.now(SID)).toMatchObject({ ok: false, error: expect.stringMatching(/已断开|已退出/) });
  }
  expect(h.stop).toMatchObject({ state: 'stopped', reason: expect.stringMatching(/已断开|已退出/) });
  expect(f.received()).toEqual([]);
});

it.each(['claude', 'codex'] as const)('%s：命令行起不来时报错，原记录一字不变', async engine => {
  const { h, old, file, dir } = engines[engine](true);
  const before = files(dir);
  fs.writeFileSync(path.join(f.root, engine === 'claude' ? 'cli.cjs' : 'codex.cjs'),
    `if (process.argv.includes('--version')) console.log(${JSON.stringify(engine === 'claude' ? '2.1.351' : 'codex-cli 0.177.1')});
else { process.stderr.write('cannot resume'); process.exitCode = 1; }`);
  h.send('接着做');
  await until(() => h.errors.length || h.stop, '没有报错');
  expect(h.errors.join()).toMatch(/已断开|已退出/);
  expect(h.stop?.state).not.toBe('waiting');
  expect(fs.readFileSync(file, 'utf8')).toBe(old);
  expect(files(dir)).toEqual(before);
  expect(f.received()).toEqual([]);
});
