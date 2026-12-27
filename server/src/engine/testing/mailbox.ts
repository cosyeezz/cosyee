import type { RegistryOptions, RuntimeRegistry } from '../runtime/index.js';
import { SessionMailbox } from '../../session/mailbox.js';

/** 裸引擎测试没有主会话宿主，只向注册表中当前打开的实例交付。 */
export function testMailbox(registry: () => RuntimeRegistry): RegistryOptions['createMailbox'] {
  return store => new SessionMailbox({ store, delivery: {
    prepare: async (id, item, options) => registry().peekLocal(id)?.prepareDelivery(item, options?.urgent)
      ?? { status: 'deferred', error: '会话未打开' },
    deliver: async (id, item, claim) => registry().peekLocal(id)?.deliverReserved(item, claim)
      ?? { status: 'deferred', error: '会话已关闭' },
  } });
}
