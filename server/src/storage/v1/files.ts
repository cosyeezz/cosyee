import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, opendir, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

export type FileInfo = { id: string; created: number; bytes: number; sha256: string }
export type FileCursor = Pick<FileInfo, 'created' | 'id'>
export type ReferenceCheck = (id: string) => Promise<boolean | undefined>
export type FileOptions = {
  background?: {yieldBackgroundIO():Promise<void>}
  references: Record<string, ReferenceCheck>
  clock?: () => number
  graceMs?: number
  chunkBytes?: number
  bytesPerSecond?: number
  maxBytes?: number
  maxFiles?: number
  pageSize?: number
  sweepSize?: number
}
type Manifest = FileInfo & { pins: string[]; since: number | null; roles: string[] }
const opaque = () => randomBytes(16).toString('hex')
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const validId = (id: string) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0
function limit(n: number, max = Number.MAX_SAFE_INTEGER) {
  if (!natural(n) || !n || n > max) throw new Error('invalid limit')
  return n
}
function info({ id, created, bytes, sha256 }: Manifest): FileInfo {
  return { id, created, bytes, sha256 }
}
function compare(a: FileCursor, b: FileCursor) {
  return a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}
async function stat(path: string) {
  try { return await lstat(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}
async function syncDir(path: string) {
  // Node cannot open a directory for fsync on Windows. Require a private parent ACL there.
  if (process.platform === 'win32') return
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
function parseLog(text: string, id: string): Manifest {
  const payload = text.slice(65)
  if (text.slice(0, 65) !== digest(payload) + '\n') throw new Error('manifest checksum')
  const row: Manifest = JSON.parse(payload)
  if (row.id !== id || !natural(row.created) || !natural(row.bytes) ||
      typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) ||
      !Array.isArray(row.pins) || row.pins.length > 256 || !row.pins.every(validId) ||
      !Array.isArray(row.roles) || !row.roles.length || !row.roles.every(role => typeof role === 'string') ||
      (row.since !== null && (!natural(row.since) || row.pins.length))) throw new Error('invalid manifest')
  return row
}

/** One exclusive owner. A crash leaves .owner: only the supervisor may clear it after proving exit.
 * Register every referencing role. Acquire a pin BEFORE a business transaction or backup;
 * release only after commit/rollback is known or the backup has finished. Never mutate
 * references from a check callback. No callbacks run under a database transaction here.
 */
export class FileStore {
  private readonly background?: FileOptions['background']
  private readonly dir: string
  private readonly checks: [string, ReferenceCheck][]
  private readonly clock: () => number
  private readonly grace: number
  private readonly chunk: number
  private readonly rate: number
  private readonly maxBytes: number
  private readonly maxFiles: number
  private readonly pageSize: number
  private readonly sweepSize: number
  private readonly rows = new Map<string, Manifest>()
  private readonly index: FileCursor[] = []
  private cursor: FileCursor | undefined
  private nextIO = 0
  private busy = false
  private closed = false
  private failed = false

  private constructor(root: string, options: FileOptions) {
    this.background=options.background
    this.dir = join(root, 'files')
    this.checks = Object.entries(options.references)
    if (!['global', 'sessions', 'usage'].every(name => this.checks.some(([role]) => role === name)) ||
        !this.checks.every(([role, check]) => role.length && typeof check === 'function')) {
      throw new Error('invalid reference registry')
    }
    this.clock = options.clock ?? Date.now
    this.grace = limit(options.graceMs ?? 86_400_000)
    this.chunk = limit(options.chunkBytes ?? 64 * 1024, 1024 * 1024)
    this.rate = limit(options.bytesPerSecond ?? 32 * 1024 * 1024)
    this.maxBytes = limit(options.maxBytes ?? 1024 ** 3)
    this.maxFiles = limit(options.maxFiles ?? 50_000, 1_000_000)
    this.pageSize = limit(options.pageSize ?? 100, 1000)
    this.sweepSize = limit(options.sweepSize ?? 32, 256)
  }

  static async open(root: string, options: FileOptions) {
    const store = new FileStore(root, options)
    const dir = store.dir
    if (!(await lstat(root)).isDirectory()) throw new Error('invalid root')
    if (!(await stat(dir))) { await mkdir(dir, { mode: 0o700 }); await syncDir(root) }
    const meta = await lstat(dir)
    if (!meta.isDirectory() || (process.platform !== 'win32' && (meta.mode & 0o077))) throw new Error('unsafe directory')
    const marker = join(dir, '.owner')
    const claim = () => open(marker, 'wx', 0o600)
    const owner = await claim().catch(async error => {
      if (error.code !== 'EEXIST') throw error
      // Only one contender may inspect and replace a stale marker.
      const fence = join(dir, '.recovering')
      const gate = await open(fence, 'wx', 0o600)
      try {
        const meta = await lstat(marker)
        if (!meta.isFile() || meta.size > 128 || meta.nlink !== 1) throw error
        const probe = await open(marker, 'r')
        let value: string
        try { value = await probe.readFile('utf8') } finally { await probe.close() }
        if (!/^[1-9][0-9]{0,9}:[a-f0-9]{32}$/.test(value)) throw error
        const pid = Number(value.split(':')[0])
        if (pid > 2147483647) throw error
        try { process.kill(pid, 0); throw error } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
        await unlink(marker)
        return await claim()
      } finally { await gate.close(); await unlink(fence) }
    })
    try {
      try { await owner.writeFile(process.pid + ':' + opaque()); await owner.sync() } finally { await owner.close() }
      await syncDir(dir)
      await store.recover()
      return store
    } catch (error) { await store.close(); throw error }
  }

  async close() {
    if (this.closed) return
    if (this.busy) throw new Error('busy')
    this.closed = true
    await unlink(join(this.dir, '.owner'))
    await syncDir(this.dir)
  }

  private async run<T>(work: () => Promise<T>) {
    if (this.closed || this.failed) throw new Error('reopen required')
    if (this.busy) throw new Error('overloaded')
    this.busy = true
    try { return await work() } finally { this.busy = false }
  }

  private now() {
    const value = this.clock()
    if (!natural(value)) throw new Error('invalid time')
    return value
  }

  private async pace(bytes: number) {
    const delay = this.nextIO - performance.now()
    if (delay > 0) await sleep(Math.ceil(delay))
    this.nextIO = Math.max(this.nextIO, performance.now()) + bytes * 1000 / this.rate
  }

  private path(id: string, suffix: string) { return join(this.dir, `${id}.${suffix}`) }
  private get(id: string) {
    if (!validId(id)) throw new Error('invalid id')
    const row = this.rows.get(id)
    if (!row) throw new Error('missing file')
    return row
  }

  // Per-ID compacted journal. Only a synced and renamed .log is authoritative.
  private async save(row: Manifest) {
    const payload = JSON.stringify(row)
    if (Buffer.byteLength(payload) + 65 > 64 * 1024) throw new Error('manifest limit')
    const temp = this.path(row.id, 'new')
    try {
      const handle = await open(temp, 'wx', 0o600)
      try { await handle.writeFile(digest(payload) + '\n' + payload); await handle.sync() } finally { await handle.close() }
      await rename(temp, this.path(row.id, 'log'))
      await syncDir(this.dir)
      this.rows.set(row.id, row)
    } catch (error) { this.failed = true; throw error }
  }

  private async recover() {
    const groups = new Map<string, Set<string>>()
    for await (const entry of await opendir(this.dir)) {
      if (entry.name === '.owner' || entry.name === '.recovering') continue
      const match = /^([a-f0-9]{32})\.(part|blob|log|new|gone)$/.exec(entry.name)
      if (!match) throw new Error('unexpected file')
      const id = match[1]!, kind = match[2]!
      const meta = await lstat(join(this.dir, entry.name))
      if (!meta.isFile() || meta.nlink !== 1 || (process.platform !== 'win32' && (meta.mode & 0o077))) throw new Error('unsafe file')
      if (!groups.has(id)) groups.set(id, new Set())
      if (groups.size > this.maxFiles) throw new Error('file limit')
      groups.get(id)!.add(kind)
    }
    for (const [id, kinds] of groups) {
      if (kinds.has('new')) await unlink(this.path(id, 'new'))
      if (kinds.has('gone')) {
        if (kinds.has('log') || kinds.has('part')) throw new Error('ambiguous deletion')
        const deleted = await this.load(id, 'gone')
        if (deleted.pins.length || deleted.since === null) throw new Error('invalid deletion')
        await this.finishDelete(id, kinds.has('blob'))
        continue
      }
      if (!kinds.has('log')) {
        if (kinds.has('blob')) throw new Error('missing manifest')
        if (kinds.has('part')) await unlink(this.path(id, 'part'))
        continue
      }
      const row = await this.load(id, 'log')
      if (kinds.has('part') === kinds.has('blob')) throw new Error('ambiguous publication')
      const partial = kinds.has('part')
      await this.verify(row, partial ? 'part' : 'blob')
      if (partial) await rename(this.path(id, 'part'), this.path(id, 'blob'))
      this.rows.set(id, row)
      this.index.push({ id, created: row.created })
    }
    this.index.sort(compare)
    await syncDir(this.dir)
  }

  private async load(id: string, kind: string) {
    const handle = await open(this.path(id, kind), 'r')
    try {
      if ((await handle.stat()).size > 64 * 1024) throw new Error('manifest limit')
      return parseLog(await handle.readFile('utf8'), id)
    } finally { await handle.close() }
  }

  private position(cursor: FileCursor) {
    let low = 0, high = this.index.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (compare(this.index[mid]!, cursor) <= 0) low = mid + 1
      else high = mid
    }
    return low
  }

  list(after?: FileCursor, count = this.pageSize) {
    if (this.closed || this.failed) throw new Error('reopen required')
    if (this.busy) throw new Error('overloaded')
    if (after && (!validId(after.id) || !natural(after.created))) throw new Error('invalid cursor')
    const start = after ? this.position(after) : 0
    const end = start + Math.min(limit(count), this.pageSize)
    const items = this.index.slice(start, end).map(({ id }) => info(this.get(id)))
    return { items, next: end < this.index.length ? { ...this.index[end - 1]! } : undefined }
  }

  put(source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, expected?: string) {
    return this.run(async () => {
      await this.background?.yieldBackgroundIO()
      if (this.rows.size >= this.maxFiles) throw new Error('file limit')
      const id = opaque(), token = opaque(), temp = this.path(id, 'part')
      if (this.rows.has(id)) throw new Error('id collision')
      const hash = createHash('sha256')
      let bytes = 0
      const handle = await open(temp, 'wx', 0o600)
      try {
        try {
          for await (const data of source) {
            if (!(data instanceof Uint8Array) || data.length > this.maxBytes - bytes) throw new Error('byte limit')
            for (let start = 0; start < data.length; start += this.chunk) {
              const block = Buffer.from(data.subarray(start, start + this.chunk))
              await this.pace(block.length)
              for (let offset = 0; offset < block.length;) {
                const { bytesWritten } = await handle.write(block, offset, block.length - offset)
                if (!bytesWritten) throw new Error('short write')
                offset += bytesWritten
              }
              hash.update(block)
              bytes += block.length
            }
          }
          await handle.sync()
        } finally { await handle.close() }
        const sha256 = hash.digest('hex')
        if (expected !== undefined && expected !== sha256) throw new Error('checksum mismatch')
        const row = { id, created: this.now(), bytes, sha256, pins: [token], since: null, roles: this.checks.map(([role]) => role) }
        await this.save(row)
        try {
          await rename(temp, this.path(id, 'blob'))
          await syncDir(this.dir)
        } catch (error) { this.failed = true; throw error }
        this.index.splice(this.position(row), 0, { id, created: row.created })
        return { ...info(row), token }
      } catch (error) {
        if (!this.failed) await unlink(temp)
        throw error
      }
    })
  }

  private async verify(row: Manifest, kind: string, consume?: (chunk: Buffer) => void | Promise<void>) {
    const path = this.path(row.id, kind)
    const meta = await lstat(path)
    if (!meta.isFile() || meta.nlink !== 1 || meta.size !== row.bytes) throw new Error('checksum mismatch')
    const handle = await open(path, 'r')
    try {
      const hash = createHash('sha256')
      let remaining = row.bytes
      while (remaining) {
        const block = Buffer.alloc(Math.min(this.chunk, remaining))
        await this.pace(block.length)
        const { bytesRead } = await handle.read(block)
        if (!bytesRead) throw new Error('checksum mismatch')
        const data = block.subarray(0, bytesRead)
        hash.update(data)
        if (consume) await consume(data)
        remaining -= bytesRead
      }
      if (hash.digest('hex') !== row.sha256) throw new Error('checksum mismatch')
      return info(row)
    } finally { await handle.close() }
  }

  /** Stream to a staging sink: do not publish the result until the final checksum resolves. */
  read(id: string, consume: (chunk: Buffer) => void | Promise<void>) {
    return this.run(() => this.verify(this.get(id), 'blob', consume))
  }

  protect(id: string) {
    return this.run(async () => {
      const row = this.get(id)
      if (row.pins.length >= 256) throw new Error('pin limit')
      const token = opaque()
      const roles = [...new Set([...row.roles, ...this.checks.map(([name]) => name)])]
      await this.save({ ...row, roles, pins: [...row.pins, token], since: null })
      return token
    })
  }

  release(id: string, token: string) {
    return this.run(async () => {
      if (!validId(id) || !validId(token)) throw new Error('invalid release')
      const row = this.rows.get(id)
      if (!row?.pins.includes(token)) return
      await this.save({ ...row, pins: row.pins.filter(pin => pin !== token) })
    })
  }

  private async finishDelete(id: string, blob: boolean) {
    if (blob) { await unlink(this.path(id, 'blob')); await syncDir(this.dir) }
    await unlink(this.path(id, 'gone'))
    await syncDir(this.dir)
  }

  collect() {
    return this.run(async () => {
      const start = this.cursor ? this.position(this.cursor) : 0
      const batch = this.index.slice(start, start + this.sweepSize)
      this.cursor = start + batch.length < this.index.length ? batch.at(-1) : undefined
      let removed = 0, unavailable = 0
      for (const key of batch) {
        const row = this.get(key.id)
        if (row.pins.length) continue
        const roles = this.checks.map(([name]) => name)
        let clear = row.roles.every(role => roles.includes(role))
        if (!clear) unavailable++
        if (clear) for (const [, check] of this.checks) {
          const result = await Promise.resolve().then(() => check(row.id)).catch(() => undefined)
          if (result !== false) {
            if (result !== true) unavailable++
            clear = false
            break
          }
        }
        const now = this.now()
        if (!clear || row.since === null || now < row.since) {
          const since = clear ? now : null
          if (row.since !== since) await this.save({ ...row, since })
          continue
        }
        if (now - row.since < this.grace) continue
        try {
          await rename(this.path(row.id, 'log'), this.path(row.id, 'gone'))
          await syncDir(this.dir)
          await this.finishDelete(row.id, true)
        } catch (error) { this.failed = true; throw error }
        this.rows.delete(row.id)
        this.index.splice(this.position(row) - 1, 1)
        removed++
      }
      return { checked: batch.length, removed, unavailable }
    })
  }
}

type CacheOptions = { maxEntries: number; maxBytes: number; idleMs: number; clock?: () => number }
type Entry = { db: string; data: Buffer; touched: number }

/** Payload-byte bounded LRU. Call committed after successful commits and trim(true) on pressure. */
export class VersionedCache {
  private readonly entries = new Map<string, Entry>()
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly idleMs: number
  private readonly clock: () => number
  private used = 0

  constructor(options: CacheOptions) {
    this.maxEntries = limit(options.maxEntries)
    this.maxBytes = limit(options.maxBytes)
    this.idleMs = limit(options.idleMs)
    this.clock = options.clock ?? performance.now.bind(performance)
  }
  get bytes() { return this.used }
  get size() { return this.entries.size }

  private key(db: string, version: number, key: string) {
    if (!natural(version) || !db.length || db.length > 128 || key.length > 1024) throw new Error('invalid cache key')
    return JSON.stringify([db, version, key])
  }
  private drop(key: string, entry: Entry) {
    this.entries.delete(key)
    this.used -= entry.data.length
  }
  get(db: string, version: number, key: string) {
    const id = this.key(db, version, key)
    const entry = this.entries.get(id)
    if (!entry) return undefined
    const now = this.clock()
    if (now - entry.touched >= this.idleMs) { this.drop(id, entry); return undefined }
    this.entries.delete(id)
    entry.touched = now
    this.entries.set(id, entry)
    return Buffer.from(entry.data)
  }
  set(db: string, version: number, key: string, data: Uint8Array) {
    const id = this.key(db, version, key)
    const old = this.entries.get(id)
    if (old) this.drop(id, old)
    if (data.length > this.maxBytes) return
    this.entries.set(id, { db, data: Buffer.from(data), touched: this.clock() })
    this.used += data.length
    this.trim()
  }
  committed(db: string) {
    for (const [key, entry] of this.entries) if (entry.db === db) this.drop(key, entry)
  }
  trim(pressure = false) {
    const now = this.clock()
    for (const [key, entry] of this.entries) {
      if (!pressure && this.size <= this.maxEntries && this.used <= this.maxBytes && now - entry.touched < this.idleMs) break
      this.drop(key, entry)
    }
  }
}
