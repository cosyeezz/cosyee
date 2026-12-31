import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import type { HubApi } from './api';
import { HubError, type TaskStore } from './contract';

export type IntentSignal = 'new' | 'supplement' | 'answer' | 'clarify';
export type IntentTarget = { kind: 'new'; workspaceId: string } | { kind: 'task'; itemId: number };
interface Grant { workspaceId: string; generation: string }
interface Candidate extends Grant { itemId: number; revision: number }
export interface IntentHost {
  api: Pick<HubApi, 'handle'> & Partial<Pick<HubApi, 'sendReviewed'>>;
  store: Pick<TaskStore, 'get' | 'replay'>;
  /** 受信宿主提供已授权的有限候选页，不接收模型给出的范围。 */
  scope(): { workspaces: readonly Grant[]; taskIds: readonly number[] };
}
export interface IntentCard {
  clientId: string;
  text: string;
  signal: IntentSignal;
  version: string;
  previousPick?: string;
  workspaces: Grant[];
  tasks: Candidate[];
  selected?: IntentTarget;
  state: 'pending' | 'review' | 'sending' | 'sent';
}

function check(ok: unknown, status: HubError['status'] = 409): asserts ok {
  if (!ok) throw new HubError(status, '分流请求无效或已变化，请重新核对');
}
function valid(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0') && Buffer.from(value).toString() === value;
}
function scope(host: IntentHost) {
  const { workspaces, taskIds } = host.scope();
  check(workspaces.length <= 100 && taskIds.length <= 100, 503);
  const grants = new Map<string, Grant>();
  for (const { workspaceId, generation } of workspaces) {
    check(valid(workspaceId) && !/[\\/:]/.test(workspaceId) && !['.', '..'].includes(workspaceId)
      && valid(generation) && !grants.has(workspaceId), 403);
    grants.set(workspaceId, { workspaceId, generation });
  }
  const ids = new Set(taskIds);
  for (const id of ids) check(Number.isSafeInteger(id) && id > 0, 403);
  return { grants, ids };
}
function available(host: IntentHost, id: number) {
  const task = host.store.get(id);
  if (task && task.id === id && !['merging', 'merged', 'abandoned'].includes(task.phase)) return task;
}

/** 与 HubApi 共用串行任务宿主。只写分流表；提交前先持久冻结目标，不跨 API 持有 SQLite 写锁。 */
export class IntentRouter {
  private readonly db: DatabaseSync;
  constructor(path: string, private readonly host: IntentHost) {
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    this.db = new sqlite.DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS hub_intents (id TEXT PRIMARY KEY NOT NULL, card TEXT NOT NULL)`);
    } catch (error) { this.db.close(); throw error; }
  }
  close() { this.db.close(); }

  openCards() {
    const cards: IntentCard[] = [];
    for (const row of this.db.prepare(`SELECT card FROM hub_intents WHERE json_extract(card,'$.state') <> 'sent' ORDER BY rowid`).iterate()) {
      try { cards.push(this.visible(JSON.parse(String(row.card)))); }
      catch (error) {
        if (!(error instanceof HubError) || ![403, 409].includes(error.status)) throw error;
      }
    }
    return cards;
  }

  byVersion(version: string, pick = false) {
    check(valid(version), 400);
    const rows = this.db.prepare(`SELECT id FROM hub_intents WHERE json_extract(card,'$.version')=?
      OR (?=1 AND json_extract(card,'$.previousPick')=?) LIMIT 2`).all(version, Number(pick), version);
    check(rows.length === 1);
    return this.read(String(rows[0].id));
  }

  private load(clientId: string): IntentCard | undefined {
    check(valid(clientId), 400);
    const row = this.db.prepare('SELECT card FROM hub_intents WHERE id=?').get(clientId);
    if (row) return JSON.parse(String(row.card));
  }
  private save(before: IntentCard, after: IntentCard) {
    const result = this.db.prepare('UPDATE hub_intents SET card=? WHERE id=? AND card=?')
      .run(JSON.stringify(after), before.clientId, JSON.stringify(before));
    check(result.changes === 1);
    return after;
  }

  stage(clientId: string, text: string, signal: IntentSignal): IntentCard {
    check(valid(clientId) && valid(text) && ['new', 'supplement', 'answer', 'clarify'].includes(signal), 400);
    if (!this.load(clientId)) {
      const card: IntentCard = { clientId, text, signal, version: randomUUID(), workspaces: [], tasks: [], state: 'pending' };
      if (signal !== 'answer') {
        const { grants, ids } = scope(this.host);
        card.workspaces = [...grants.values()];
        for (const itemId of ids) {
          const task = available(this.host, itemId);
          const grant = task && grants.get(task.workspaceId);
          if (task && grant) card.tasks.push({ ...grant, itemId, revision: task.revision });
        }
      }
      this.db.prepare('INSERT INTO hub_intents(id,card) VALUES (?,?) ON CONFLICT(id) DO NOTHING').run(clientId, JSON.stringify(card));
    }
    const card = this.load(clientId);
    check(card && card.text === text && card.signal === signal);
    return this.visible(card);
  }

  read(clientId: string) {
    const card = this.load(clientId);
    check(card);
    return this.visible(card);
  }

  private visible(card: IntentCard): IntentCard {
    if (card.signal === 'answer') return card;
    const { grants, ids } = scope(this.host);
    const live = (g: Grant) => grants.get(g.workspaceId)?.generation === g.generation;
    const workspaces = card.workspaces.filter(live);
    const tasks = card.tasks.filter(t => {
      if (!live(t) || !ids.has(t.itemId)) return false;
      const task = available(this.host, t.itemId);
      return task?.workspaceId === t.workspaceId && task.revision === t.revision;
    });
    if (card.selected) {
      this.authorize(card, { grants, ids });
      const target = card.selected;
      if (card.state === 'review' && target.kind === 'task') check(tasks.some(t => t.itemId === target.itemId));
    }
    return { ...card, workspaces, tasks };
  }

  private authorize(card: IntentCard, current: ReturnType<typeof scope>) {
    const target = card.selected;
    check(target && card.signal !== 'answer', 403);
    const bound = target.kind === 'new' ? card.workspaces.find(g => g.workspaceId === target.workspaceId)
      : card.tasks.find(t => t.itemId === target.itemId);
    check(bound && current.grants.get(bound.workspaceId)?.generation === bound.generation, 403);
    if (target.kind === 'task') {
      check(current.ids.has(target.itemId), 403);
      const task = this.host.store.get(target.itemId);
      check(task && task.id === target.itemId && task.workspaceId === bound.workspaceId, 403);
    }
  }

  /** 只从已认证的用户选择事件调用；选择本身不写任务。 */
  select(clientId: string, version: string, target: IntentTarget): IntentCard {
    const card = this.load(clientId);
    check(card && valid(version) && ['pending', 'review'].includes(card.state));
    const retry = card.previousPick === version && card.state === 'review';
    check(retry || card.version === version);
    check(target && Object.keys(target).length === 2, 400);
    const visible = this.visible(card);
    let selected: IntentTarget;
    if (target.kind === 'new') {
      const grant = visible.workspaces.find(g => g.workspaceId === target.workspaceId);
      check(grant, 403);
      selected = { kind: 'new', workspaceId: grant.workspaceId };
    } else {
      check(target.kind === 'task', 400);
      const task = visible.tasks.find(t => t.itemId === target.itemId);
      check(task, 403);
      selected = { kind: 'task', itemId: task.itemId };
    }
    if (retry) {
      check(JSON.stringify(card.selected) === JSON.stringify(selected));
      return visible;
    }
    return this.save(card, { ...visible, previousPick: version, version: randomUUID(), selected, state: 'review' });
  }

  private receipt(card: IntentCard) {
    const target = card.selected;
    check(target);
    const ordered = target.kind === 'task' ? { itemId: target.itemId, kind: target.kind } : target;
    const fingerprint = createHash('sha256').update(JSON.stringify({ original: card.text, target: ordered })).digest('hex');
    return this.host.store.replay(JSON.stringify(['user', card.clientId]), fingerprint);
  }

  /** 仅对账已落库的用户确认，不在恢复或读取快照时补发任务。 */
  reconcileReceipts() {
    const rows = this.db.prepare(`SELECT card FROM hub_intents WHERE json_extract(card,'$.state')='sending'`).all();
    for (const row of rows) {
      const card: IntentCard = JSON.parse(String(row.card));
      if (this.receipt(card)) this.save(card, { ...card, state: 'sent' });
    }
  }

  /** 用户复核原文、目标及版本后调用；不确定结果只允许原号原版本重试。 */
  confirm(clientId: string, version: string): IntentCard {
    let card = this.load(clientId);
    check(card && card.version === version && card.selected && card.state !== 'pending');
    const target = card.selected;
    this.authorize(card, scope(this.host));
    // 与 HubApi.operation 的排序 JSON 保持一致；回执先于版本判断，补充本身也会推进版本。
    if (this.receipt(card)) {
      // 未经复核就存在的同号操作不能认领为本卡提交。
      check(card.state !== 'review');
    } else {
      check(card.state === 'review' || card.state === 'sending');
      if (target.kind === 'task') {
        const bound = card.tasks.find(t => t.itemId === target.itemId);
        const task = available(this.host, target.itemId);
        check(bound && task && task.workspaceId === bound.workspaceId && task.revision === bound.revision);
      }
      if (card.state === 'review') card = this.save(card, { ...card, state: 'sending' });
      const body = { clientId, text: card.text, target };
      const api = this.host.api;
      let status = 503;
      if (api.sendReviewed) {
        const revision = target.kind === 'task' ? card.tasks.find(t => t.itemId === target.itemId)?.revision : undefined;
        check(target.kind === 'new' || revision !== undefined);
        api.sendReviewed(body, revision);
      } else status = api.handle('POST', '/api/hub/send', body).status;
      if (!this.receipt(card)) {
        throw new HubError(status === 400 || status === 403 || status === 409 ? status : 503, '任务尚未核实，请按原号重试');
      }
    }
    if (card.state !== 'sent') card = this.save(card, { ...card, state: 'sent' });
    return this.visible(card);
  }
}
