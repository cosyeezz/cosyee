import type { AccountRef, QuotaWindow } from '@cosyee/shared';
import { fault } from '../../contract.js';
import { adapter, homeSite, type AdapterOptions } from '../acp/adapter.js';
import { createAcpDriver } from '../acp/driver.js';

export interface KiroAccess {
  url: string;
  credentialId: number;
  apiKey(): Promise<string | null>;
  accessToken(o: { refreshBelowMs: number }): Promise<{
    accessToken: string; expiresAt: string; profileArn?: string; authMethod: 'social' | 'IdC'; provider: string;
  }>;
  quota(): Promise<QuotaWindow[] | null>;
}

/** I 组按账号定位唯一实例。回调闭包已绑定该实例与凭据，不接收来自驱动的地址或账号。 */
export interface KiroAccessProvider {
  forAccount(account: AccountRef): Promise<KiroAccess>;
}

export function createKiroCliAdapter(o: AdapterOptions & { instances: KiroAccessProvider }) {
  const get = (ref: AccountRef) => o.instances.forAccount(ref);
  return adapter('kirocli', 'Kiro CLI', ['compact', 'ask', 'plan', 'login', 'background'],
    {
      ...o,
      quota: async ref => (await get(ref)).quota(),
      disabledCapabilities: {
        ...o.disabledCapabilities,
        skills: 'Kiro 文档对自定义 agent 是否默认继承 skills 互相矛盾，chat.disableInheritingDefaultResources 是 CLI 全局/工作区设置，ACP _meta 无法按会话传入，excludedTools 只排除工具不等于关闭原生 skills 资源发现',
      },
    }, (a, sandbox) => {
      const site = homeSite(a, sandbox, '.kiro');
      site.env = { KIRO_HOME: site.home, KIRO_TEST_DB_PATH: site.home + '/data.sqlite3', KIRO_DISABLE_SESSION_TITLE_LLM: '1' };
      return site;
    }, async (ctx, cli) => createAcpDriver('kirocli', ctx, cli), async (op, ref) => {
      if (op === 'kiro.apiKey') return (await get(ref)).apiKey();
      if (op !== 'kiro.accessToken') throw fault('UNSUPPORTED', '未知的 Kiro 操作');
      const reply = await (await get(ref)).accessToken({ refreshBelowMs: 300_000 });
      if (!reply.accessToken || !(Date.parse(reply.expiresAt) >= Date.now() + 180_000))
        throw fault('AUTH_REQUIRED', 'Kiro 登录已过期或即将过期');
      return reply;
    });
}
