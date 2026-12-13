import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { VaultAi } from './ai.js';
import { handleVaultAiRoute } from './aiRoutes.js';

function request(body: unknown, assertSession = () => {}) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST' }) as IncomingMessage;
  const writeHead = vi.fn();
  const end = vi.fn();
  const res = { writeHead, end } as unknown as ServerResponse;
  const vaultAi = new VaultAi({
    service: { listItems: () => [], getItem: () => null, putItem: () => { throw new Error(); } },
    getConfig: () => ({ enabled: true, route: null }),
  });
  const url = new URL('http://localhost/api/vault/ai/organize');
  return { req, writeHead, end, run: () => handleVaultAiRoute(req, res, url, { vaultAi, assertSession }) };
}

it('鉴权拒绝时不读请求体', async () => {
  const { req, run } = request({}, () => { throw new Error('禁止访问'); });
  await expect(run()).rejects.toThrow('禁止访问');
  expect(req.readableDidRead).toBe(false);
});

it('仅图片允许超过 1 MB，并返回前端可识别的路线错误', async () => {
  const data = 'x'.repeat(1024 * 1024);
  const text = request({ text: data, source: 'manual' });
  expect(await text.run()).toBe(true);
  expect(text.writeHead.mock.calls[0]![0]).toBe(413);
  const photo = request({ image: { mimeType: 'image/png', data }, source: 'photo' });
  expect(await photo.run()).toBe(true);
  expect(JSON.parse(photo.end.mock.calls[0]![0])).toMatchObject({
    code: 'image_route_unsupported', error: '没有可用的 Pi 账号，请先在设置里添加并登录 Pi',
  });
  const huge = request({ image: { mimeType: 'image/png', data: data.repeat(12) }, source: 'photo' });
  await huge.run();
  expect(huge.writeHead.mock.calls[0]![0]).toBe(413);
});
