import { expect, it, vi } from 'vitest';
import { createToolRouter } from './tools.js';

const call = (name: string, args: Record<string, unknown> = {}) => ({
  name, args, sessionId: 's1', accountId: 'a1', cwd: '/tmp',
});

it('未注册工具抛 UNSUPPORTED，原型属性名不会误命中', async () => {
  const router = createToolRouter({});
  await expect(router(call('missing'))).rejects.toMatchObject({
    code: 'UNSUPPORTED', message: '不支持的工具：missing',
  });
  await expect(router(call('toString'))).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it('路由到处理器并透传调用参数与取消信号，处理器异常转为工具错误结果', async () => {
  const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: '已处理' }] }));
  const router = createToolRouter({ query: handler });
  const input = call('query', { path: 'a' });
  const controller = new AbortController();
  const result = await router(input, { signal: controller.signal });
  expect(result).toEqual({ content: [{ type: 'text', text: '已处理' }] });
  expect(handler).toHaveBeenCalledWith(input, { signal: controller.signal });

  const throwing = createToolRouter({
    broken() { throw new Error('处理器坏了'); },
    async rejecting() { throw new Error('异步失败'); },
  });
  expect(await throwing(call('broken'))).toEqual({
    content: [{ type: 'text', text: '处理器坏了' }], isError: true,
  });
  expect(await throwing(call('rejecting'))).toEqual({
    content: [{ type: 'text', text: '异步失败' }], isError: true,
  });
});
