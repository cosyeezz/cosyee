// 会话轨迹按账号分段，以及额度窗口的筛选条件。
import {
  costTotal,
  requestCost,
  type LedgerBackend,
  type LedgerWindowKind,
  type PriceTable,
  type SessionAccountUsageSegment,
} from '@cosyee/shared';
import type { AccountSwitchLogEntry } from '../accounts/switchLog.js';
import type { LedgerRequest } from './sink.js';

export interface LedgerWindowFilter {
  backend?: LedgerBackend;
  account?: string;
  kind?: LedgerWindowKind;
}

/** 按时间顺序将单会话的账本请求与账号切换日志合并为按账号连续分段（切换事件处开新段并附 switch 信息） */
export function buildAccountUsageSegments(
  requests: readonly LedgerRequest[],
  switches: readonly AccountSwitchLogEntry[],
  prices: PriceTable,
): SessionAccountUsageSegment[] {
  // 只算主会话自己的请求：委派 / 翻译 / 邮件整理记在独立账号或后台，混进来会把轨迹切成碎段
  const reqs = requests
    .filter((r) => r.layer === 'main' || r.layer === 'native' || r.layer === 'internal')
    .sort((a, b) => a.at - b.at);
  const sws = switches.slice().sort((a, b) => a.at - b.at);
  const segments: SessionAccountUsageSegment[] = [];
  let segmentBackend: LedgerBackend | undefined;

  const openSwitch = (sw: AccountSwitchLogEntry) => {
    // 切换日志只有账号 id，新段的后端由首条请求确定。
    segmentBackend = undefined;
    const prev = segments[segments.length - 1];
    if (prev) prev.to = sw.at;
    segments.push({
      account: sw.to,
      from: sw.at,
      to: null,
      tokens: 0,
      cost: 0,
      switch: { forced: sw.forced },
    });
  };

  let si = 0;
  for (const r of reqs) {
    while (si < sws.length && (sws[si]!.at < r.at || (sws[si]!.at === r.at && sws[si]!.to === r.account))) {
      openSwitch(sws[si++]!);
    }
    const tokens =
      Math.max(0, r.input) +
      Math.max(0, r.create5m) +
      Math.max(0, r.create1h) +
      Math.max(0, r.read) +
      Math.max(0, r.output);
    const parts = (r.credits ?? 0) > 0
      ? null
      : requestCost(prices, {
          model: r.model ?? undefined,
          input: r.input,
          create: r.create5m + r.create1h,
          create1h: r.create1h,
          read: r.read,
          output: r.output,
          fast: r.fast,
          usGeo: r.usGeo,
        });
    const cost = parts ? costTotal(parts) : 0;

    let cur = segments[segments.length - 1];
    if (!cur || cur.account !== r.account || (segmentBackend !== undefined && segmentBackend !== r.backend)) {
      if (cur) cur.to = r.at;
      cur = {
        account: r.account,
        from: r.at,
        to: null,
        tokens: 0,
        cost: 0,
      };
      segments.push(cur);
    }
    segmentBackend = r.backend;
    cur.tokens += tokens;
    cur.cost = Math.round((cur.cost + cost) * 1e8) / 1e8;
  }

  while (si < sws.length) {
    openSwitch(sws[si++]!);
  }

  return segments;
}
