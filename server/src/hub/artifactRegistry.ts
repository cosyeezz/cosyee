import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { ArtifactRegistry, RegisteredArtifact } from './artifacts.js';
import { artifactSemantics } from './artifactSemantics.js';
import { HubError, type Artifact, type Evidence, type HubTask, type Role } from './contract.js';

/** 宿主独立核准的目标版次。grantId 是宿主持久授权代次，撤销重授必须换代，不可复用。 */
export interface ArtifactGrant {
  taskId: number;
  workspaceId: string;
  architectSessionId: string;
  sourceId: string;
  grantId: string;
  semantics: ReturnType<typeof artifactSemantics>;
  requirement: number;
  contract: number;
  version: number;
  commit: string;
  base: string;
  environment: string;
}

export type Measurement = ArtifactGrant & { ref: string; bytes: Uint8Array } & (
  | { kind: 'proposal'; wiring: readonly string[] }
  | Pick<Extract<RegisteredArtifact, { kind: 'run' }>,
    'kind' | 'criterion' | 'wiring' | 'entryObserved' | 'covers' | 'method' | 'result'>
);

/** 仅由宿主注入。take 按 symbol 身份消费真实采集回执，不从模型、路径或请求体恢复。 */
export interface ArtifactCollector {
  take(ticket: symbol): Measurement | undefined;
  current(taskId: number, workspaceId: string): ArtifactGrant | undefined;
}

const maxBytes = 256 * 1024;
const maxMetadata = 32 * 1024;
const maxLookups = 128;
const maxSnapshotBytes = 4 * 1024 * 1024;
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !!value.trim() && !value.includes('\0');
}
function list(value: readonly string[]) {
  return Array.isArray(value) && value.length <= maxLookups && value.every(text);
}
function valid(g: ArtifactGrant) {
  return [g.taskId, g.requirement, g.version].every(n => Number.isSafeInteger(n) && n > 0)
    && Number.isSafeInteger(g.contract) && g.contract >= 0
    && [g.semantics?.proposal, g.semantics?.run].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))
    && [g.workspaceId, g.architectSessionId, g.sourceId, g.grantId, g.commit, g.base, g.environment].every(text);
}
function matches(m: Measurement, g: ArtifactGrant) {
  return valid(m) && m.semantics.proposal === g.semantics.proposal
    && (m.kind === 'proposal' || m.semantics.run === g.semantics.run)
    && m.taskId === g.taskId && m.workspaceId === g.workspaceId && m.architectSessionId === g.architectSessionId
    && m.sourceId === g.sourceId && m.grantId === g.grantId && m.requirement === g.requirement && m.contract === g.contract;
}
function sameTarget(m: Measurement, g: ArtifactGrant) {
  return m.version === g.version && m.commit === g.commit && m.base === g.base && m.environment === g.environment;
}
function validRecord(m: Measurement) {
  return text(m.ref) && m.bytes instanceof Uint8Array && m.bytes.length > 0 && m.bytes.length <= maxBytes
    && (m.kind === 'proposal' ? m.contract > 0 && list(m.wiring) && m.wiring.length > 0
      : m.kind === 'run' && text(m.criterion) && text(m.wiring) && text(m.method) && list(m.covers)
        && typeof m.entryObserved === 'boolean' && ['pass', 'fail', 'untested'].includes(m.result)
        && (m.result !== 'pass' || m.entryObserved));
}
function digest(bytes: Uint8Array) { return createHash('sha256').update(bytes).digest('hex'); }

/** 只投影交接字段。未挂到任务上的材料仅允许架构师在相应提交前核对。 */
export function readRoleArtifact(reader: ArtifactRegistry, task: HubTask, role: Role, { ref, digest: hash }: Artifact) {
  const same = (a: Artifact) => a.ref === ref && a.digest === hash;
  const proposal = [task.proposal, task.reviewed].find(p => p && same(p.artifact));
  const delivery = task.delivery;
  const submitted = delivery?.evidence.find(e => same(e.log));
  const drafting = role === 'architect' && ['design', 'review', 'build'].includes(task.phase);
  const testing = role === 'architect' && task.phase === 'build';
  function stale(): never { throw new HubError(409, '工件与当前任务不符'); }
  if (!task.baseline || (!proposal && !submitted && !drafting)) return stale();
  const snapshot = reader.snapshot(task.id, task.workspaceId);
  const record = snapshot?.lookup(ref);
  if (!snapshot || !record || !same(record) || record.taskId !== task.id || record.workspaceId !== task.workspaceId
    || record.architectSessionId !== task.owners.architect || record.requirement !== task.requirement
    || !(record.bytes instanceof Uint8Array) || !record.bytes.length || record.bytes.length > maxBytes
    || digest(record.bytes) !== hash) return stale();
  const { kind, requirement, contract } = record;
  const artifact = { ref, digest: hash };
  if (kind === 'proposal') {
    if (proposal ? proposal.version !== task.contract || proposal.requirement !== requirement
      || contract !== proposal.version || !isDeepStrictEqual(record.wiring, proposal.wiring)
      : !drafting || contract !== task.contract + 1) return stale();
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(record.bytes);
    return { kind, requirement, contract, artifact, wiring: [...record.wiring], content };
  }
  const { version, commit, base, environment, criterion, wiring, method, result, entryObserved, covers } = record;
  const evidence: Evidence = { criterion, wiring, environment, method, result, log: artifact };
  if (kind !== 'run' || contract !== task.contract || commit !== snapshot.commit || base !== snapshot.base
    || environment !== snapshot.environment || !task.baseline.criteria.includes(criterion)) return stale();
  if (submitted && delivery) {
    if (version !== task.submission || version !== delivery.version || delivery.contract !== contract
      || delivery.requirement !== requirement || delivery.commit !== commit || delivery.base !== base
      || !isDeepStrictEqual(submitted, evidence)) return stale();
  } else if (!testing || version !== task.submission + 1) return stale();
  return { kind, requirement, contract, version, commit, base, evidence, entryObserved, covers: [...covers] };
}

/** 本机受保护库。写端只交给宿主，向 HubHost.artifacts 仅传 reader。 */
export class LocalArtifactRegistry {
  private readonly db: DatabaseSync;
  private closed = false;
  readonly reader: ArtifactRegistry = { snapshot: (id, workspace) => this.snapshot(id, workspace) };

  constructor(databasePath: string, private readonly collector: ArtifactCollector,
    private readonly getTask: (id: number) => HubTask | undefined) {
    if (typeof getTask !== 'function') throw new HubError(503, '缺少可信任务读取端');
    if (!isAbsolute(databasePath)) throw new HubError(503, '工件库路径无效');
    const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    this.db = new sqlite.DatabaseSync(databasePath);
    try {
      this.db.exec(`PRAGMA busy_timeout=250; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS hub_artifacts (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE,
          metadata TEXT NOT NULL CHECK(length(CAST(metadata AS BLOB)) <= ${maxMetadata}),
          digest TEXT NOT NULL, content BLOB NOT NULL CHECK(length(content) BETWEEN 1 AND ${maxBytes})
        )`);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private grant(id: number, workspace: string) {
    if (this.closed || !Number.isSafeInteger(id) || id <= 0 || !text(workspace)) return;
    const grant = this.collector.current(id, workspace);
    if (!grant || grant.taskId !== id || grant.workspaceId !== workspace || !valid(grant)) return;
    const task = this.getTask(id);
    if (!task?.baseline || task.id !== id || task.workspaceId !== workspace
      || task.owners.architect !== grant.architectSessionId || task.requirement !== grant.requirement) return;
    const semantics = artifactSemantics(task);
    if (grant.semantics.proposal !== semantics.proposal) return;
    // 复审会改变实测语义，但不应使先前登记的设计失效。
    return { grant: structuredClone(grant), run: semantics.run };
  }

  register(ticket: symbol): Artifact {
    const m = !this.closed && typeof ticket === 'symbol' ? this.collector.take(ticket) : undefined;
    if (!m) throw new HubError(403, '缺少宿主采集回执');
    const state = this.grant(m.taskId, m.workspaceId);
    if (!state || !matches(m, state.grant) || !sameTarget(m, state.grant)
      || (m.kind === 'run' && m.semantics.run !== state.run)) throw new HubError(403, '采集授权或版本已失效');
    if (!validRecord(m)) throw new HubError(400, '工件内容或测量记录无效');
    const { bytes, ...facts } = m;
    const metadata = JSON.stringify(facts);
    if (Buffer.byteLength(metadata) > maxMetadata) throw new HubError(400, '工件登记信息过大');
    const content = Buffer.from(bytes);
    const hash = digest(content);
    const result = this.db.prepare(`INSERT INTO hub_artifacts(ref,metadata,digest,content) VALUES(?,?,?,?)
      ON CONFLICT(ref) DO NOTHING`).run(m.ref, metadata, hash, content);
    if (result.changes !== 1) throw new HubError(409, '工件编号已登记');
    return { ref: m.ref, digest: hash };
  }

  private snapshot(taskId: number, workspaceId: string): ReturnType<ArtifactRegistry['snapshot']> {
    const state = this.grant(taskId, workspaceId);
    if (!state) return;
    const { grant } = state;
    // 只追加：固定序号上界即可隔离后写入，不跨调用持有读事务。
    const ceiling = this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM hub_artifacts').get()!.seq;
    if (typeof ceiling !== 'number' || !Number.isSafeInteger(ceiling)) return;
    const query = this.db.prepare(`SELECT metadata,digest,content FROM hub_artifacts
      WHERE ref=? AND seq<=? AND length(content)+length(CAST(metadata AS BLOB))<=?`);
    let remaining = maxSnapshotBytes;
    let calls = maxLookups;
    return Object.freeze({ commit: grant.commit, base: grant.base, environment: grant.environment,
      lookup: (ref: string): RegisteredArtifact | undefined => {
        if (calls-- <= 0 || !text(ref) || !isDeepStrictEqual(state, this.grant(taskId, workspaceId))) return;
        const row = query.get(ref, ceiling, remaining);
        if (!row || typeof row.metadata !== 'string' || !(row.content instanceof Uint8Array)) return;
        remaining -= Buffer.byteLength(row.metadata) + row.content.length;
        const m: Measurement = { ...JSON.parse(row.metadata), bytes: row.content };
        if (m.ref !== ref || !matches(m, grant) || !validRecord(m)) return;
        const hash = digest(m.bytes);
        if (hash !== row.digest) return;
        const common = { ref, digest: hash, bytes: m.bytes, taskId, workspaceId, architectSessionId: m.architectSessionId,
          requirement: m.requirement, contract: m.contract };
        // 设计先于实施，保持需求、契约和授权绑定；实测必须仍是当前交付目标。
        if (m.kind === 'proposal') return { ...common, kind: m.kind, wiring: m.wiring };
        if (m.semantics.run !== state.run || !sameTarget(m, grant)) return;
        return { ...common, kind: m.kind, version: m.version, commit: m.commit, base: m.base, environment: m.environment,
          criterion: m.criterion, wiring: m.wiring, entryObserved: m.entryObserved, covers: m.covers,
          method: m.method, result: m.result };
      } });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
