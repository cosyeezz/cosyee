import { expect, it } from 'vitest';
import { startServer, type StartOptions } from './server.js';

it('受信总装不能在无认证、冲突宿主或替换前台与合并端口时启动', async () => {
  const managedHub = {} as NonNullable<StartOptions['managedHub']>;
  const base = { host: 'invalid', authToken: 'test', managedHub };
  for (const opts of [{ ...base, authToken: undefined }, { ...base, hub: {} as StartOptions['hub'] },
    { ...base, managedHub: { ...managedHub, front: undefined } }, { ...base, managedHub: { ...managedHub, mergeGit: undefined } }]) {
    await expect(startServer(opts)).rejects.toMatchObject({ status: 503 });
  }
});

it('受信总装缺少固定 SQL 代次时不打开账号库，也不以授权代次代替', async () => {
  for (const accountGeneration of [undefined, 0, -1, 1.5, Infinity, '7']) {
    const managedHub = { accountGeneration, generation: '7' } as NonNullable<StartOptions['managedHub']>;
    await expect(startServer({ host: 'invalid', authToken: 'test', managedHub })).rejects.toMatchObject({
      status: 503, message: '管家账号代次无效',
    });
  }
});

it('启用管家却缺少身份宿主，在打开库和检查监听地址之前拒绝启动', async () => {
  await expect(startServer({ host: 'invalid', hub: {} as StartOptions['hub'] })).rejects.toMatchObject({ status: 503 });
});
