// 保险箱设置「Chrome 扩展」区块的内存 mock（?dev=vault-memo&scene=settings&tabs=ready|empty|error）
import type { TabsProfile } from '@cosyee/shared';
import type { TabsWebClient } from '../ui/vault/memo/TabsExtensionSection';

const MIN = 60_000;

function seed(): TabsProfile[] {
  const now = Date.now();
  return [
    {
      id: 'p-work',
      name: '工作',
      email: 'me@work.example',
      shareTo: ['p-home'],
      siteThresholds: { 'github.com': 14, 'youtube.com': null, 'news.ycombinator.com': 3 },
      excludedSites: ['bank.example', 'mail.google.com'],
      pairings: [{ id: 'pr-1', extensionId: 'fkaofklhcgdhegilmcfpckdcoljhhefj', lastSeenAt: now - 4 * MIN }],
    },
    {
      id: 'p-home',
      name: '个人',
      email: null,
      shareTo: [],
      siteThresholds: {},
      excludedSites: ['bank.example'],
      pairings: [{ id: 'pr-2', extensionId: 'fkaofklhcgdhegilmcfpckdcoljhhefj', lastSeenAt: now - 3 * 24 * 60 * MIN }],
    },
    {
      id: 'p-test',
      name: '测试用的一个名字很长的 Chrome 个人资料',
      email: 'a-very-long-address-for-testing@example.com',
      shareTo: [],
      siteThresholds: {},
      excludedSites: [],
      pairings: [],
    },
  ];
}

export function makeTabsMock(mode: string): TabsWebClient {
  let list = mode === 'empty' ? [] : seed();
  const delay = <T>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 120));
  return {
    pairCode: () => delay({ code: '048213', expiresAt: Date.now() + 10 * MIN }),
    profiles: () => (mode === 'error' ? Promise.reject(new Error('HTTP 404')) : delay(structuredClone(list))),
    updateProfile: (id, patch) => {
      list = list.map((p) => (p.id === id ? { ...p, ...patch } : p));
      return delay(structuredClone(list.find((p) => p.id === id)!));
    },
    deletePairing: (id) => {
      list = list.map((p) => ({ ...p, pairings: p.pairings.filter((x) => x.id !== id) }));
      return delay(undefined);
    },
  };
}
