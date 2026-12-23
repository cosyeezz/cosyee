import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { Json } from '../acp/rpc.js';
import { CodeBuddyLog } from './usage.js';

async function setup() {
  const config = await mkdtemp(path.join(tmpdir(), 'cosyee-cb-'));
  onTestFinished(() => rm(config, { recursive: true, force: true }));
  const dir = path.join(config, 'projects', 'any');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'sid.jsonl');
  return { log: new CodeBuddyLog(config, 'sid'), write: (...rows: (Json | string)[]) =>
    appendFile(file, rows.map(r => typeof r === 'string' ? r : JSON.stringify(r) + '\n').join('')) };
}
const usage = (prompt: number) => ({ prompt_tokens: prompt, completion_tokens: 2 });
const call = (messageId: string, prompt: number) => ({ type: 'function_call', providerData: { messageId, model: 'm', rawUsage: usage(prompt) } });
const answer = (messageId: string, prompt: number) => ({ type: 'message', role: 'assistant', providerData: { messageId, model: 'm', rawUsage: usage(prompt) } });

it('续接前的旧用量不算；同一请求的多行只算一次；占用取会话记录', async () => {
  const s = await setup();
  await s.write(answer('old', 900), { type: 'context-usage', contextTokens: 900 });
  await s.log.begin();
  await s.write(call('a', 100), call('a', 100), answer('b', 200), { type: 'message', role: 'user' }, { type: 'context-usage', contextTokens: 210 });
  const { points, contextTokens } = await s.log.read(['codebuddy:sid:a', 'codebuddy:sid:b']);
  expect(points.map(p => [p.id, p.usage.input, p.usage.output, p.usage.model])).toEqual([
    ['codebuddy:sid:a', 100, 2, 'm'], ['codebuddy:sid:b', 200, 2, 'm']]);
  expect(contextTokens).toBe(210);
});

it('只读新增的行，没写完的末行留到下次，迟到的用量由下一回合补上', async () => {
  const s = await setup();
  await s.log.begin();
  const late = JSON.stringify(answer('late', 50)) + '\n';
  await s.write(call('a', 100), late.slice(0, 20));
  expect((await s.log.read([])).points.map(p => p.id)).toEqual(['codebuddy:sid:a']);
  await s.write(late.slice(20), answer('c', 60));
  expect((await s.log.read(['codebuddy:sid:c'])).points.map(p => p.id)).toEqual(['codebuddy:sid:late', 'codebuddy:sid:c']);
  await s.log.begin();
  expect((await s.log.read([])).points).toEqual([]);
});

it('用量或占用为 0、坏行、没有会话记录时按未知处理，不报 0', async () => {
  const s = await setup();
  expect(await s.log.read(['codebuddy:sid:a'])).toEqual({ points: [], contextTokens: undefined });
  await s.write('{bad\n', answer('zero', 0), { type: 'context-usage', contextTokens: 0 });
  expect(await s.log.read([])).toEqual({ points: [], contextTokens: undefined });
});
