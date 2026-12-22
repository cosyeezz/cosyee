import { createHash } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { Storage, type Step } from './core.ts'

const roles = ['global', 'sessions', 'usage'] as const
type Role = typeof roles[number]
type Reader = Pick<ReturnType<Storage['store']>, 'read'>
type Release = () => Promise<void>
export interface Coordination {
  // Drain ordinary writes and exclude other maintenance; releasing must respect blocked roles.
  pause(roles: readonly Role[]): Promise<Release>
  block(role: Role, cause: unknown, recovery?: string): Promise<void>
}
export type Migration = { module: string; version: number; steps: Step[] }
type Version = { module: string; version: number; digest: string }
type State = { watermark: string; pending: string[]; files: string[] }
type Database = State & { versions: Version[]; checksum: string }
type Manifest = {
  format: 1; strict: boolean; databases: Record<Role, Database>
  files: { id: string; checksum: string }[]
}
export interface SnapshotHooks {
  // Fence GC before the first snapshot, including files whose last reference disappears during backup.
  protect(): Promise<Release>
  exportFile(id: string, destination: string): Promise<void>
  // Validate business references and deduplication invariants, return stable, ordered metadata.
  inspect(role: Role, db: Reader): Promise<State>
  reconcile(states: Record<Role, Database>): Promise<void>
}

function check(status: string) {
  if (status !== 'committed' && status !== 'duplicate') throw Error(`maintenance: ${status}`)
}
async function versions(db: Reader): Promise<Version[]> {
  const exists = await db.read([{ sql: "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='_migrations'" }])
  check(exists.status)
  if (!exists.rows[0].length) return []
  const result = await db.read([{ sql: 'SELECT module,version,digest FROM _migrations ORDER BY module,version' }])
  check(result.status)
  const history: Version[] = result.rows[0]
  const counts = new Map<string, number>()
  for (const row of history) {
    if (row.version !== (counts.get(row.module) ?? 0) + 1 || !/^[a-f0-9]{64}$/.test(row.digest)) throw Error('invalid migration history')
    counts.set(row.module, row.version)
  }
  return history
}
async function verify(db: Reader) {
  const result = await db.read([
    { sql: 'SELECT * FROM pragma_integrity_check LIMIT 1' },
    { sql: 'SELECT 1 FROM pragma_foreign_key_check LIMIT 1' },
  ], { timeoutMs: 120_000, priority: 4 })
  check(result.status)
  if (result.rows[0][0]?.integrity_check !== 'ok' || result.rows[1].length) throw Error('integrity or foreign key failure')
}
async function checksum(path: string) {
  if (!(await lstat(path)).isFile()) throw Error('not a regular file')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
export async function availableBytes(dir: string) {
  const fs = await statfs(dir, { bigint: true })
  return fs.bavail * fs.bsize
}
async function copy(source: string, target: string, digest: string) {
  const info = await lstat(source)
  if (!info.isFile() || BigInt(info.size) > await availableBytes(join(target, '..'))) throw Error('invalid file or insufficient space')
  await copyFile(source, target, constants.COPYFILE_EXCL)
  if (await checksum(target) !== digest) throw Error('checksum mismatch')
}
async function publish(dir: string, data: unknown) {
  const json = JSON.stringify(data)
  if (Buffer.byteLength(json) > 8 * 1024 * 1024) throw Error('manifest limit')
  const tmp = join(dir, 'manifest.tmp')
  const file = await open(tmp, 'wx', 0o600)
  try {
    await file.writeFile(json)
    await file.sync()
  } finally { await file.close() }
  await rename(tmp, join(dir, 'manifest.json'))
}
async function load(dir: string) {
  const path = join(dir, 'manifest.json')
  const info = await lstat(path)
  if (!info.isFile() || info.size > 8 * 1024 * 1024) throw Error('invalid manifest')
  const data = JSON.parse(await readFile(path, 'utf8'))
  if (data?.format !== 1) throw Error('unsupported manifest')
  return data
}
async function isolated<T>(dir: string, action: (storage: Storage) => Promise<T>) {
  const storage = new Storage(dir)
  await storage.start()
  try { return await action(storage) } finally { await storage.close() }
}

// Supply complete, contiguous histories for the modules being upgraded. One FULL transaction
// includes every pending step and receipt, so SQL failure rolls back the entire upgrade.
export async function migrate(storage: Storage, role: Role, plan: Migration[], parent: string, gate: Coordination) {
  const release = await gate.pause([role])
  let recovery: string | undefined
  try {
    const db = storage.store(role)
    const history = await versions(db)
    const applied = new Map(history.map(row => [`${row.module}:${row.version}`, row]))
    const counts = new Map<string, number>()
    const pending: Step[] = []
    const receipts: Version[] = []
    for (const { module, version, steps } of structuredClone(plan)) {
      if (!/^[a-zA-Z0-9_.-]{1,96}$/.test(module) || version !== (counts.get(module) ?? 0) + 1 || !steps.length) throw Error('invalid module or version')
      counts.set(module, version)
      const digest = createHash('sha256').update(JSON.stringify(steps.map(s => [s.sql, s.params ?? [], s.expect ?? null]), (_, v) => {
        if (typeof v === 'bigint') return { bigint: String(v) }
        if (typeof v === 'number' && !Number.isFinite(v)) throw Error('invalid migration number')
        return v
      })).digest('hex')
      const previous = applied.get(`${module}:${version}`)
      if (previous) {
        if (previous.digest !== digest) throw Error('migration digest mismatch')
        continue
      }
      receipts.push({ module, version, digest })
      pending.push(...steps, { sql: 'INSERT INTO _migrations(module,version,digest) VALUES(?,?,?)', params: [module, version, digest], expect: 1 })
    }
    for (const row of history) {
      if (counts.has(row.module) && row.version > counts.get(row.module)!) throw Error('migration version downgrade')
    }
    if (!pending.length) return
    await verify(db)
    const dir = await mkdtemp(join(parent, 'cosyee-migration-'))
    const path = join(dir, `${role}.db`)
    await db.backup(path)
    await publish(dir, { format: 1, role, versions: history, checksum: await checksum(path) })
    recovery = dir
    const id = 'migration:' + createHash('sha256').update(JSON.stringify(receipts)).digest('hex')
    const result = await db.write([
      { sql: 'CREATE TABLE IF NOT EXISTS _migrations(module TEXT NOT NULL,version INTEGER NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(module,version))' },
      ...pending,
    ], { id, durability: 'full', timeoutMs: 120_000 })
    check(result.status)
    const recorded = new Set((await versions(db)).map(row => `${row.module}:${row.version}:${row.digest}`))
    for (const row of [...history, ...receipts]) {
      if (!recorded.has(`${row.module}:${row.version}:${row.digest}`)) throw Error('missing migration receipt')
    }
    await verify(db)
    return recovery
  } catch (error) {
    await gate.block(role, error, recovery)
    throw error
  } finally { await release() }
}

// Never replace an open database, even on unknown commit. The owner chooses when to switch.
export async function restoreMigration(source: string, target: string, role: Role) {
  const point = await load(source)
  if (point.role !== role) throw Error('migration role mismatch')
  await mkdir(target, { mode: 0o700 })
  await copy(join(source, `${role}.db`), join(target, `${role}.db`), point.checksum)
  await isolated(target, async storage => {
    const db = storage.store(role)
    await verify(db)
    if (JSON.stringify(await versions(db)) !== JSON.stringify(point.versions)) throw Error('migration history mismatch')
  })
}

function fileIds(states: Record<Role, Database>) {
  const ids = new Set<string>()
  for (const role of roles) {
    const state = states[role]
    if (typeof state.watermark !== 'string' || !Array.isArray(state.pending) || !Array.isArray(state.files)) throw Error('invalid state')
    for (const id of state.files) {
      if (typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/.test(id) || /^(con|prn|aux|nul|com\d|lpt\d)$/.test(id)) throw Error('invalid file id')
      ids.add(id)
    }
  }
  return [...ids].sort()
}
async function inspect(storage: Storage, role: Role, hooks: Pick<SnapshotHooks, "inspect">) {
  const db = storage.store(role)
  await verify(db)
  const { watermark, pending, files } = await hooks.inspect(role, db)
  return { watermark, pending, files, versions: await versions(db) }
}

// Passing a gate requests a strict point. Hashing, validation and file transfer are outside the pause.
export async function backup(storage: Storage, dir: string, hooks: SnapshotHooks, gate?: Coordination) {
  await mkdir(dir, { mode: 0o700 })
  await mkdir(join(dir, 'files'), { mode: 0o700 })
  const unpin = await hooks.protect()
  try {
    const resume = await gate?.pause(roles)
    try {
      for (const role of roles) await storage.store(role).backup(join(dir, `${role}.db`))
    } finally { await resume?.() }
    const databases = {} as Record<Role, Database>
    await isolated(dir, async snapshot => {
      for (const role of roles) databases[role] = { ...await inspect(snapshot, role, hooks), checksum: '' }
    })
    for (const role of roles) databases[role].checksum = await checksum(join(dir, `${role}.db`))
    const manifest: Manifest = { format: 1, strict: !!gate, databases, files: [] }
    for (const id of fileIds(databases)) {
      const path = join(dir, 'files', id)
      await hooks.exportFile(id, path)
      manifest.files.push({ id, checksum: await checksum(path) })
    }
    await publish(dir, manifest)
    return manifest
  } finally { await unpin() }
}

// Only a successful return makes the new directory eligible for a switch.
export async function restore(source: string, target: string, hooks: Pick<SnapshotHooks, 'inspect' | 'reconcile'>) {
  const manifest: Manifest = await load(source)
  const ids = fileIds(manifest.databases)
  if (ids.length !== manifest.files.length || ids.some((id, i) => id !== manifest.files[i].id)) throw Error('reference mismatch')
  await mkdir(target, { mode: 0o700 })
  await mkdir(join(target, 'files'), { mode: 0o700 })
  for (const role of roles) await copy(join(source, `${role}.db`), join(target, `${role}.db`), manifest.databases[role].checksum)
  for (const { id, checksum } of manifest.files) await copy(join(source, 'files', id), join(target, 'files', id), checksum)
  await isolated(target, async storage => {
    for (const role of roles) {
      const { checksum, ...expected } = manifest.databases[role]
      const actual = await inspect(storage, role, hooks)
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(`snapshot mismatch: ${role}`)
    }
    await hooks.reconcile(manifest.databases)
  })
  return manifest
}

export async function simulateSwitch(original: string, candidate: string, select: (path: string) => Promise<void>) {
  try { await select(candidate) } finally { await select(original) }
}
