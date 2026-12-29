import { expect, it } from 'vitest';
import { startServer, type StartOptions } from './server.js';

it('启用管家却缺少身份宿主，在打开库和检查监听地址之前拒绝启动', async () => {
  await expect(startServer({ host: 'invalid', hub: {} as StartOptions['hub'] })).rejects.toMatchObject({ status: 503 });
});
