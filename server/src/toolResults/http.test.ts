import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { expect, it, onTestFinished } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { tempDir } from '../vm/testkit.js';
import { ToolResults } from './index.js';

async function setup(enabled = true) {
  const dir = await tempDir('cosyee-result-http-');
  const toolResults = enabled ? new ToolResults({ dataHome: dir.path, describe: () => undefined, parentOf: () => undefined }) : undefined;
  onTestFinished(async () => { toolResults?.close(); await dir.remove(); });
  const handle = createHandler({ port: () => 12345, agentToken: 'agent', toolResults } as HttpDeps);
  return async (path: string, patch?: object, token?: string) => {
    const req = Object.assign(Readable.from(patch ? [Buffer.from(JSON.stringify(patch))] : []), {
      url: '/api/tool-results/' + path, method: patch ? 'PUT' : 'GET',
      headers: { host: '127.0.0.1:12345', 'x-cosyee-agent-token': token },
    });
    const result = { status: 0, body: {} };
    const res = { writeHead(status: number) { result.status = status; }, end(data: string) { result.body = JSON.parse(data); } };
    await handle(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return result;
  };
}

it('界面保存设置后可读回，统计支持默认天数和指定天数', async () => {
  const request = await setup();
  const patch = { enabled: false, thresholdTokens: 4200 };
  expect(await request('settings', patch)).toMatchObject({ status: 200, body: patch });
  expect(await request('settings')).toMatchObject({ status: 200, body: patch });
  expect(await request('stats')).toMatchObject({ status: 200, body: { days: 30 } });
  expect(await request('stats?days=365')).toMatchObject({ status: 200, body: { days: 365 } });
});

it('拒绝非法设置和越界或非整数天数', async () => {
  const request = await setup();
  for (const patch of [{ enabled: 1 }, { thresholdTokens: 1999 }]) expect((await request('settings', patch)).status).toBe(400);
  for (const days of [0, 1.5, 366]) expect((await request('stats?days=' + days)).status).toBe(400);
});

it.each([['settings', undefined], ['settings', { enabled: true }], ['stats', undefined]] as const)(
  '%s %j 未启用回 404，代理和夹带代理头的界面请求均回 403', async (path, patch) => {
    const disabled = await setup(false);
    expect((await disabled(path, patch)).status).toBe(404);
    const request = await setup();
    for (const token of ['agent', 'invalid']) expect((await request(path, patch, token)).status).toBe(403);
  });
