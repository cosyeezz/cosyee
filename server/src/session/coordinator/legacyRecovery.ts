import { closeSync, createReadStream, openSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { sessionEntry } from '../../engine/shared/pathIds.js';
import { DamagedRecord } from '../../engine/shared/persisted.js';
import type { RecoveryPorts } from './recovery.js';

const names = /^(?:mcp__cosyee__|mcp_cosyee_|cosyee__|cosyee[.:/])*(?:EnterPlanMode|ExitPlanMode|enter_plan_mode|exit_plan_mode)$/;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function planCall(frame: unknown) {
  if (!object(frame) || typeof frame.type !== 'string') throw new DamagedRecord('历史帧损坏');
  if (frame.type !== 'assistant' || frame.parent_tool_use_id != null || frame.isSidechain === true) return;
  const message = frame.message;
  if (!object(message) || message.parent_tool_use_id != null || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (object(block) && block.type === 'tool_use' && block.parent_tool_use_id == null && typeof block.name === 'string' &&
        names.test(block.name) && typeof block.id === 'string' && block.id.trim() && object(block.input)) return block.id;
  }
}

// 原生历史没有运行库回合外键。仅在恢复前流式核对，不能凭工具名称、时间或旧轮正文直接认领。
async function nativeTrace(file: string, size: number, since: number | undefined, messages: readonly string[], tool?: string) {
  const input = createReadStream(file, { end: Math.max(0, size - 1) });
  const hash = createHash('sha256');
  input.on('data', chunk => { hash.update(chunk); });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let trace: string | undefined;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const frame: unknown = JSON.parse(line);
      if (!object(frame)) throw new DamagedRecord('原生历史损坏');
      if (frame.type === 'user' && !frame.isSidechain && frame.parent_tool_use_id == null && object(frame.message)) {
        const content = frame.message.content;
        if ((typeof frame.uuid === 'string' && messages.includes(frame.uuid)) || (!messages.length &&
            (typeof content === 'string' || (Array.isArray(content) && content.some(b => object(b) && b.type === 'text'))))) trace = undefined;
      }
      const call = planCall(frame);
      if (!call) continue;
      const at = typeof frame.timestamp === 'string' ? Date.parse(frame.timestamp) : NaN;
      if (tool === call || since === undefined || !Number.isFinite(at) || at >= since) trace = call;
    }
    return { trace, digest: hash.digest('hex') };
  } finally { lines.close(); input.destroy(); }
}

function stamp(file: string) {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
  return { identity: [dev, ino, size, mtimeNs, ctimeNs].join(':'), size: Number(size) };
}

// 只在恢复候选兑现时核实原始字节。分块读取，不把整份历史或解析结果常驻内存。
function digestOf(file: string, size: number) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const fd = openSync(file, 'r');
  try {
    while (size > 0) {
      const n = readSync(fd, buffer, 0, Math.min(size, buffer.length), null);
      if (!n) return;
      hash.update(buffer.subarray(0, n));
      size -= n;
    }
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

export class LegacyRecovery {
  constructor(private readonly p: RecoveryPorts) {}

  private snapshot(id: string) {
    const { store } = this.p.dual.local;
    const row = store.get(id);
    const turn = store.inflightTurnId(id);
    const boundary = turn ?? store.legacyTurnBoundary(id);
    const taken = this.taken.get(id);
    // 正常开轮可能在两次检查之间已结束；不能把旧状态点带到下一轮。
    if (taken && (turn || taken.boundary !== boundary)) this.taken.delete(id);
    const dot = !turn ? (this.p.dots.isLiveInflight?.(id) ? undefined : this.p.dots.getInflight?.(id)) ??
      this.taken.get(id)?.dot : undefined;
    const saved = store.legacyDecision(id);
    // 暂停由 Store.start 的正常开轮事务退役。建行、重标、隐藏卡及补建都不是换代。
    const target = JSON.stringify(['session', id]);
    const generation = JSON.stringify([target, turn, boundary, saved?.token]);
    const epoch = row && store.bindingEpoch(id);
    const version = JSON.stringify([generation, row?.createdAt, epoch]);
    return { row, turn, dot, target, saved, version, generation, epoch, boundary };
  }

  private receipt(id: string) {
    const { store, mailbox } = this.p.dual.local;
    if (!store.receipts.hasPending(id)) return;
    const rows = store.receipts.blocked(id);
    const first = rows[0];
    if (!first || mailbox.isDelivering(first.attempt)) return;
    return { attempt: first.attempt, startedAt: first.item.at,
      messageIds: rows.filter(r => r.attempt === first.attempt).map(r => r.item.messageId) };
  }

  private register(id: string, before: ReturnType<LegacyRecovery['snapshot']>, decision: 'review' | 'plan-hold', evidence: string) {
    const { store } = this.p.dual.local;
    // 异步读过的回合必须仍是同一对象；失配只撤销本次授权，不替新对象作决定。
    const write = (value: 'review' | 'plan-hold', source: string) => store.transaction(() =>
      this.snapshot(id).version === before.version &&
      store.saveLegacyDecision(id, before.saved?.token, before.target, value, source));
    const written = write(decision, evidence);
    if (written) store.onLegacyRollback(id, { write, decision, evidence });
    return written;
  }

  private classify(id: string) {
    const p = this.p;
    const { store } = p.dual.local;
    const snapshot = this.snapshot(id);
    const { row, turn, dot, target, saved, version } = snapshot;
    const result = (decision: 'allow' | 'review' | 'plan-hold') => ({ decision, version,
      generation: snapshot.generation, epoch: snapshot.epoch, opening: !row && !turn });
    if (saved?.target === target && saved.decision === 'plan-hold') return result(saved.decision);
    const stop = (decision: 'review' | 'plan-hold', evidence: string) => {
      if (saved?.target === target && saved.decision === decision) return result(decision);
      if (!this.register(id, snapshot, decision, evidence)) return result('review');
      return result(decision);
    };
    const plans = sessionEntry(p.store?.state.plans, id) ?? [];
    const requests = row?.requests ?? [];
    const prompts = p.legacyPrompts?.(id) ?? [];
    const terminal = (key: string) => plans.some(r => r.promptId === key && r.status !== 'pending');
    const request = requests.find(r => r.kind === 'plan');
    const card = prompts.find(r => r.kind === 'plan');
    const runner = p.runners.get(id);
    const live = runner?.promptItems?.().find(r => r.kind === 'plan');
    if (request || card || live) {
      const key = request?.requestId ?? card?.id ?? live!.id;
      const conflict = terminal(key) || (card && (terminal(card.id) || requests.some(r => r.requestId === card.id && r.kind !== 'plan'))) ||
        (request && prompts.some(r => r.id === request.requestId && r.kind !== 'plan'));
      return stop(conflict ? 'review' : 'plan-hold', `request:${key}`);
    }
    if (saved?.target === target) return result(saved.decision);
    const receipt = !turn ? this.receipt(id) : undefined;
    if ((!turn && !dot && !receipt) || (turn && runner?.turnId === turn && runner.status !== 'idle')) return result('allow');
    const detail = turn && store.hasTurn(id, turn) ? store.recoveryTurn(id, turn) : receipt;
    if (turn && detail && row && row.account.type !== 'claude') {
      const key = JSON.stringify([version, store.frameRevision(id, turn)]);
      if (this.runtime.get(id) !== key) {
        for (const frame of store.turnFrames(id, turn)) {
          const call = planCall(frame);
          if (call) return stop('plan-hold', `tool:${call}`);
        }
        this.runtime.set(id, key);
      }
    }
    const pending = plans.find(r => r.status === 'pending' && (!detail || !r.at || r.at >= detail.startedAt ||
      (r.toolUseId && r.toolUseId === dot?.toolUseId)));
    return pending ? stop('review', `pending:${pending.promptId}`) : result('allow');
  }

  inspect(id: string) {
    const result = this.classify(id);
    if (result.decision !== 'allow') return result;
    const source = this.source(id);
    if (!source || this.verified(id, source)) return result;
    // 未核实不是持久阳性；只能在异步扫描取得一致快照后再授权。
    return { ...result, decision: 'review' as const };
  }

  ticket(id: string) {
    let initial = this.classify(id);
    return () => {
      if (initial.decision !== 'allow') return false;
      const current = this.inspect(id);
      if (current.decision !== 'allow' || current.generation !== initial.generation) return false;
      if (initial.opening && !current.opening) {
        // 重扫只能更新文件证明，不能让另一张建行前的票跨过换绑。
        if (!this.p.dual.local.store.isInitialBinding(id, current.epoch)) return false;
        initial = current;
      }
      return initial.version === current.version;
    };
  }

  private readonly runtime = new Map<string, string>();

  private readonly scanned = new Map<string, { key: string; digest: string; generation: string; opening?: string }>();
  // 首次 inspect 与异步扫描之间文件也可能消失；存在性属于会话，不随回合或绑定换代重置。
  private readonly seen = new Set<string>();
  private readonly uncertain = new Map<string, string>();
  private readonly missing = new Map<string, string>();
  private readonly taken = new Map<string, { boundary: string | undefined; dot: NonNullable<ReturnType<RecoveryPorts['dots']['getInflight']>> }>();

  // takeInflight 删除磁盘状态点后，错峰和异步发送仍必须核对这份原生历史。
  take(id: string) {
    if (this.p.dots.isLiveInflight?.(id) || this.inspect(id).decision !== 'allow') return false;
    const before = this.snapshot(id);
    if (before.dot && !before.row) this.taken.set(id, { dot: before.dot, boundary: before.boundary });
    return true;
  }

  forget(id: string) {
    this.seen.delete(id); this.scanned.delete(id); this.uncertain.delete(id); this.missing.delete(id); this.taken.delete(id); this.runtime.delete(id);
  }
  clear() { this.seen.clear(); this.scanned.clear(); this.uncertain.clear(); this.missing.clear(); this.taken.clear(); this.runtime.clear(); }

  private source(id: string) {
    const p = this.p;
    const before = this.snapshot(id);
    const { row, turn, dot, version } = before;
    const receipt = !turn ? this.receipt(id) : undefined;
    if ((!turn && !dot && !receipt) || (row?.account.type ?? p.sessionStore.knownEngineId(id)) !== 'claude' ||
        row?.ephemeral || (row && (row.kind !== 'chat' || row.account.machine !== 'local'))) return;
    const runner = p.runners.get(id);
    const prior = this.scanned.get(id);
    if (prior && prior.generation !== before.generation) this.scanned.delete(id);
    if (this.uncertain.get(id) !== before.generation) this.uncertain.delete(id);
    // 初查没有文件也是一条恢复边界；准备驱动后不能按普通活跃回合跳过新文件。
    if (turn && runner?.turnId === turn && runner.status !== 'idle' && !this.scanned.has(id) &&
        !this.uncertain.has(id) && this.missing.get(id) !== before.generation) return;
    const file = p.sessions?.locateSync?.(row?.native?.id ?? id, row?.cwd ?? dot?.cwd, p.accountDir(id))?.file;
    let info;
    if (file) {
      try {
        info = stamp(file);
        this.seen.add(id);
      } catch (error) {
        // 定位后取样失败（包括文件刚被删除）不等同于从未定位到文件。
        this.uncertain.set(id, before.generation);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (!file) this.missing.set(id, before.generation);
    const history = JSON.stringify([before.generation, receipt, dot, file, info?.identity]);
    const key = JSON.stringify([version, history]);
    return { before, file, key, history, receipt, size: info?.size };
  }

  private verified(id: string, source: NonNullable<ReturnType<LegacyRecovery['source']>>) {
    const prior = this.scanned.get(id);
    if (this.uncertain.has(id)) return false;
    if (!source.file) return !prior && !this.seen.has(id);
    if (!prior || source.size === undefined) return false;
    // 仅纯状态点的首次建行可沿用同代、同目录、同文件的阴性证明。复核后立即锁定建行版本。
    const { row, dot } = source.before;
    const opening = prior.opening === source.history && row && dot && row.cwd === dot.cwd &&
      this.p.dual.local.store.isInitialBinding(id, source.before.epoch);
    if (prior.key !== source.key && !opening) return false;
    try {
      if (digestOf(source.file, source.size) !== prior.digest || this.source(id)?.key !== source.key ||
          this.scanned.get(id) !== prior) return false;
      if (opening) this.scanned.set(id, { key: source.key, digest: prior.digest, generation: prior.generation });
      return true;
    } catch (error) {
      this.uncertain.set(id, source.before.generation);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return false;
    }
  }

  native(id: string): Promise<boolean> | undefined {
    if (this.classify(id).decision !== 'allow') return;
    const source = this.source(id);
    if (!source || this.verified(id, source)) return;
    this.uncertain.set(id, source.before.generation);
    return this.scan(id);
  }

  private async scan(id: string) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const source = this.source(id);
        if (!source?.file || source.size === undefined) continue;
        const { before, key, file, receipt, size } = source;
        this.uncertain.set(id, before.generation);
        const detail = before.turn ? this.p.dual.local.store.recoveryTurn(id, before.turn) : receipt;
        const result = await nativeTrace(file, size, detail?.startedAt, detail?.messageIds ?? [], before.dot?.toolUseId)
          .catch(error => {
            if (this.source(id)?.key !== key) return;
            throw error;
          });
        if (!result) continue;
        const { trace, digest } = result;
        // 阳性和阴性同样要验证：被替换掉的残片不能写入当前对象。
        if (this.source(id)?.key !== key || digestOf(file, size) !== digest || this.source(id)?.key !== key) continue;
        if (trace) {
          if (!this.register(id, before, 'review', `native:${trace}`)) continue;
          this.uncertain.delete(id);
          return false;
        }
        this.scanned.set(id, { key, digest, generation: before.generation,
          ...(!before.row && before.dot && !receipt && { opening: source.history }) });
        this.uncertain.delete(id);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return false;
  }
}
