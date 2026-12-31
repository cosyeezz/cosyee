import { isIPv4 } from 'node:net';
import { userInfo } from 'node:os';
import { DirectJobs, type DirectActions } from './directJob.js';
import { DirectMemory } from './directMemory.js';
import { pingPeer, readStatus, runTailscale, type TsStatus } from './cli.js';
import type { NetworkService } from './watch.js';

// The network login, not the selected model account, owns the private rules.
type Status = TsStatus & { Self?: { UserID?: number }; CurrentTailnet?: { StableID?: string; MagicDNSSuffix?: string } };
export function directOwner(s: Status) {
  const realm = s.CurrentTailnet?.StableID || s.CurrentTailnet?.MagicDNSSuffix || s.MagicDNSSuffix;
  const uid = s.Self?.UserID;
  if (!s.Self?.ID || !realm || !uid || !Number.isSafeInteger(uid) || s.BackendState !== 'Running') {
    throw new Error('无法确认当前 Tailscale 登录身份');
  }
  return JSON.stringify([userInfo().username, realm, uid]);
}

export function directSnapshot(s: Status, ip: string, network: string) {
  const owner = directOwner(s);
  const peers = Object.values(s.Peer ?? {});
  const p = peers.find(row => row.TailscaleIPs?.includes(ip));
  if (!p?.ID || !p.Online || p.Expired || (p.KeyExpiry && Date.parse(p.KeyExpiry) <= Date.now())) throw new Error('目标节点离线、已过期或不在当前网络');
  return {
    owner, pair: JSON.stringify([s.Self!.ID, p.ID, s.Version, p.OS]), network,
    active: peers.filter(row => row.ID !== p.ID && row.Active && row.CurAddr).map(row => row.ID),
    direct: !!p.CurAddr && !p.PeerRelay, reverse: process.platform !== 'darwin' && /macOS|darwin/i.test(p.OS),
  };
}

type Dependencies = Pick<DirectActions, 'ai' | 'verify' | 'apply' | 'probe' | 'network'>;
export class DirectService {
  private current?: { owner: string; jobs: DirectJobs };
  private readonly ops: DirectActions;
  constructor(private readonly home: string, network: NetworkService, actions: Dependencies,
    private readonly status: () => Promise<Status> = readStatus) {
    this.ops = {
      ...actions,
      serialize: work => network.serializeDirect(work),
      inspect: async ip => directSnapshot(await this.status(), ip, await network.directNetworkKey()),
      ping: pingPeer,
      refresh: async () => {
        const result = await runTailscale(['debug', 'restun'], 5000);
        if (result.code !== 0) throw new Error('刷新失败');
      },
    };
  }
  stop() { return this.current?.jobs.stop(); }

  async request(experience: boolean, post: boolean, body: Record<string, unknown>) {
    const { peer, action, id } = body;
    if (!experience && (typeof peer !== 'string' || !isIPv4(peer) || !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(peer))) throw new Error('需要 Tailscale 节点 IPv4');
    const state = await this.status();
    const owner = directOwner(state);
    if (this.current?.owner !== owner) {
      this.stop();
      if (this.current?.jobs.busy) throw new Error('正在结束之前的优化');
      this.current = { owner, jobs: new DirectJobs(owner, new DirectMemory(this.home, owner), this.ops) };
    }
    const { jobs } = this.current;
    if (experience) {
      if (post) {
        if (action !== 'clear' && action !== 'enable' && action !== 'disable' && action !== 'delete') throw new Error('无效经验操作');
        if (action !== 'clear' && typeof id !== 'string') throw new Error('缺少经验标识');
        if (jobs.busy) throw new Error('优化期间请勿修改经验');
        jobs.memory.manage(action, typeof id === 'string' ? id : undefined);
      }
      return { items: jobs.memory.list() };
    }
    const ip = peer as string;
    if (!post) return { job: jobs.get(ip) };
    if (action === 'cancel' && typeof id === 'string') return { job: jobs.cancel(ip, id) };
    if (action !== 'start') throw new Error('无效优化操作');
    directSnapshot(state, ip, '');
    return { job: jobs.start(ip) };
  }
}
