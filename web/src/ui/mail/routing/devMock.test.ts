import { describe, expect, it } from 'vitest';
import { makeClient } from '../../../dev/mail';

describe('dev mail mock：域名邮箱转发', () => {
  it('断开后重新连接恢复演示域名，bad Token 仍报错', async () => {
    const client = makeClient('ready');
    const before = await client.routingOverview();
    expect(before.configured).toBe(true);
    expect(before.domains.length).toBeGreaterThan(0);
    const names = before.domains.map((d) => d.name);

    await client.routingClearToken();
    expect((await client.routingOverview()).configured).toBe(false);

    await expect(client.routingSaveToken('bad')).rejects.toThrow('Token 校验失败');
    expect((await client.routingOverview()).configured).toBe(false);

    const after = await client.routingSaveToken('good');
    expect(after.configured).toBe(true);
    expect(after.tokenValid).toBe(true);
    expect(after.domains.map((d) => d.name)).toEqual(names);
    expect(after.domains[0]!.aliases.some((a) => a.address === 'alice.chen@example.me')).toBe(true);
  }, 10_000);
});
