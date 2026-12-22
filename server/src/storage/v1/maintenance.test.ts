import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Storage } from './core.ts'
import { backup, migrate, restore, restoreMigration, simulateSwitch, type Coordination, type SnapshotHooks } from './maintenance.ts'

import {it} from './storage.fixture.ts'
it('maintenance',async({root})=>test(root))
async function test(root: string) {
  const dir = await mkdtemp(join(root, 'maintenance-'))
  const live = join(dir, 'live')
  await mkdir(live)
  const storage = new Storage(live)
  await storage.start()
  try {
    const store = storage.store('sessions')
    let held = false
    let blocked = ''
    let recovery: string | undefined
    const gate: Coordination = {
      async pause(roles) {
        assert(!held)
        held = true
        return async () => { held = false }
      },
      async block(role, cause, point) { blocked = role; recovery = point },
    }
    const v1 = { module: 'fixture', version: 1, steps: [
      { sql: 'CREATE TABLE fixture(id INTEGER PRIMARY KEY, event TEXT UNIQUE)' },
      { sql: "INSERT INTO fixture VALUES(1,'pending')", expect: 1 },
    ] }
    const run = (plan: typeof v1[]) => migrate(storage, 'sessions', plan, dir, gate)
    await assert.rejects(run([{ ...v1, version: 2 }]), /version/)
    const point = await run([v1])
    assert(point)
    assert.equal(await run([v1]), undefined)
    await assert.rejects(run([{ ...v1, steps: v1.steps.slice(0, 1) }]), /digest/)
    blocked = ''
    await assert.rejects(run([v1, { module: 'fixture', version: 2, steps: [
      { sql: "INSERT INTO fixture VALUES(2,'second')" }, { sql: 'INSERT INTO missing_table VALUES(3)' },
    ] }]))
    assert.equal(blocked, 'sessions')
    assert(!held)
    const query = { sql: 'SELECT id,event FROM fixture ORDER BY id' }
    assert.equal((await store.read([query])).rows[0].length, 1)
    assert(recovery)
    await restoreMigration(recovery, join(dir, 'rollback'), 'sessions')
    await run([v1, { module: 'fixture', version: 2, steps: [{ sql: "INSERT INTO fixture VALUES(2,'second')" }] }])

    let pinned = false
    const hooks: SnapshotHooks = {
      async protect() {
        pinned = true
        return async () => { pinned = false }
      },
      async inspect(role, db) {
        if (role !== 'sessions') return { watermark: '0', pending: [], files: [] }
        const result = await db.read([query])
        assert.equal(result.rows[0].length, 2)
        return { watermark: String(result.rows[0][1].id), pending: ['pending'], files: ['blob'] }
      },
      async exportFile(id, path) {
        assert(pinned && !held)
        await writeFile(path, id, { flag: 'wx' })
      },
      async reconcile(states) { assert.deepEqual(states.sessions.pending, ['pending']) },
    }
    const snap = join(dir, 'snap')
    const manifest = await backup(storage, snap, hooks, gate)
    assert.equal(manifest.databases.sessions.watermark, '2')
    assert.equal(manifest.databases.sessions.versions.length, 2)
    assert(!held && !pinned)
    const target = join(dir, 'restored')
    await restore(snap, target, hooks)
    assert.equal(await readFile(join(target, 'files', 'blob'), 'utf8'), 'blob')
    await assert.rejects(restore(snap, target, hooks), /EEXIST/)
    await assert.rejects(restore(snap, join(dir, 'diff'), {
      ...hooks, async reconcile() { throw new Error('unresolved') },
    }), /unresolved/)
    const seen: string[] = []
    await assert.rejects(simulateSwitch(live, target, async path => {
      seen.push(path)
      if (path === target) throw new Error('probe')
    }), /probe/)
    assert.deepEqual(seen, [target, live])
    await appendFile(join(snap, 'files', 'blob'), '!')
    await assert.rejects(restore(snap, join(dir, 'bad'), hooks), /checksum/)
    await assert.rejects(backup(storage, join(dir, 'failed'), {
      ...hooks, async exportFile() { throw new Error('file unavailable') },
    }), /file unavailable/)
    assert(!pinned && !held)
  } finally {
    await storage.close()
  }
}
