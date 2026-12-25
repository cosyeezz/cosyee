import type { AccountRef, QuotaWindow } from '@cosyee/shared';
import { fault, type DriverProcess, type EngineAdapter, type Placement } from '../../contract.js';
import { adapter, homeSite, type AdapterOptions } from '../acp/adapter.js';
import { createAcpDriver } from '../acp/driver.js';
import { environment } from '../acp/session.js';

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
  // 虚拟机里登录的账号没有 kiro.rs 凭据，不能去查本机服务
  const cliAuth = async (ref: AccountRef) => !!(await o.accounts()).find(a => a.id === ref.accountId)?.vm;
  return adapter('kirocli', 'Kiro CLI', ['compact', 'ask', 'plan', 'login', 'background'],
    {
      ...o,
      quota: async ref => await cliAuth(ref) ? null : (await get(ref)).quota(),
      disabledCapabilities: {
        ...o.disabledCapabilities,
        skills: 'Kiro 文档对自定义 agent 是否默认继承 skills 互相矛盾，chat.disableInheritingDefaultResources 是 CLI 全局/工作区设置，ACP _meta 无法按会话传入，excludedTools 只排除工具不等于关闭原生 skills 资源发现',
      },
    }, (a, sandbox) => {
      if (!!a.vm !== sandbox) throw fault('ACCOUNT_UNAVAILABLE', a.vm ? '这个账号只能在虚拟机里使用' : '请重新添加账号，在虚拟机里登录');
      const site = homeSite(a, sandbox, '.kiro');
      if (a.vm) site.auth = 'cli';
      site.env = {
        KIRO_HOME: site.home,
        KIRO_TEST_DB_PATH: site.home + '/data.sqlite3',
        KIRO_DISABLE_SESSION_TITLE_LLM: '1',
        // 沙箱 /mnt 仅 256m，Kiro 3.14 运行时由安装阶段预解包到只读 /cli/runtime 跨账号复用。
        ...(sandbox ? { KIRO_RUNTIME_DIR: '/cli/runtime' } : {}),
      };
      return site;
    }, async (ctx, cli) => createAcpDriver('kirocli', ctx, cli), async (op, ref) => {
      if (await cliAuth(ref)) throw fault('UNSUPPORTED', '这个账号的登录信息只在虚拟机里');
      if (op === 'kiro.apiKey') return (await get(ref)).apiKey();
      if (op !== 'kiro.accessToken') throw fault('UNSUPPORTED', '未知的 Kiro 操作');
      const reply = await (await get(ref)).accessToken({ refreshBelowMs: 300_000 });
      if (!reply.accessToken || !(Date.parse(reply.expiresAt) >= Date.now() + 180_000))
        throw fault('AUTH_REQUIRED', 'Kiro 登录已过期或即将过期');
      return reply;
    });
}

/** 在账号的沙箱里运行一条 kiro-cli 登录相关命令，与会话用同一个目录和网络 */
export async function spawnKiroLogin(adapter: EngineAdapter, placement: Pick<Placement, 'resolve' | 'spawn'>, ref: AccountRef,
  args: readonly string[], signal: AbortSignal): Promise<DriverProcess> {
  if (placement.resolve(ref).mode !== 'vm') throw fault('UNSUPPORTED', '只能在虚拟机里登录 Kiro 命令行');
  const { home, env, unset } = await adapter.site(ref.accountId, 'sandbox');
  return placement.spawn(ref, '/cli/bin/kiro-cli', args, { env: environment({ accountId: ref.accountId, home, env, unset }), signal });
}
