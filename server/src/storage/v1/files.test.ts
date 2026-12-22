import assert from 'node:assert/strict'
import { readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { FileStore, VersionedCache } from './files.ts'

import {it} from './storage.fixture.ts'
it('files and cache',async({root})=>test(root))
async function test(root: string) {
  let yielded = 0
  let now = 10
  let referenced = true
  let offline = false
  const options = {
    background:{async yieldBackgroundIO(){yielded++}},
    clock: () => now, graceMs: 50, chunkBytes: 2, maxBytes: 6, pageSize: 1,
    references: {
      global: async () => false,
      sessions: async () => referenced,
      usage: async () => { if (offline) throw new Error('offline'); return false },
      extension: async () => false,
    },
  }
  const dir = join(root, 'files')
  await assert.rejects(FileStore.open(root, { references: {} }), /registry/)
  const store = await FileStore.open(root, options)
  let first: string
  try {
    await assert.rejects(FileStore.open(root, options), /EEXIST/)
    await assert.rejects(store.read('../bad', () => {}), /invalid/)
    await assert.rejects(store.put([Buffer.alloc(7)]), /limit/)
    await assert.rejects(store.put([Buffer.from('abc')], '0'.repeat(64)), /checksum/)
    await assert.rejects(store.put((async function* () {
      yield Buffer.from('a')
      throw new Error('interrupted')
    })()), /interrupted/)
    assert.deepEqual(store.list().items, [])
    const a = await store.put([Buffer.from('a'), Buffer.from('bc')])
    first = a.id
    assert.match(first, /^[a-f0-9]{32}$/)
    assert.equal(a.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    const chunks: Buffer[] = []
    await store.read(first, chunk => { chunks.push(chunk) })
    assert.equal(Buffer.concat(chunks).toString(), 'abc')
    assert.ok(chunks.every(chunk => chunk.length <= 2))
    await store.read(first, async () => {
      await assert.rejects(store.collect(), /overloaded/)
    })
    const backup = await store.protect(first)
    await store.release(first, a.token)
    await store.release(first, a.token)
    const b = await store.put([Buffer.from('other')])
    const page = store.list(undefined, 100)
    assert.equal(page.items.length, 1)
    assert.deepEqual([page.items[0]!.id, store.list(page.next).items[0]!.id], [first, b.id].sort())
    referenced = false
    await store.collect()
    now += 60
    await store.collect()
    assert.equal((await store.read(first, () => {})).bytes, 3)
    await store.release(first, backup)
    referenced = true
    await store.collect()
    now += 60
    referenced = false
    await store.collect()
  } finally { await store.close() }

  // Simulate interruption between durable manifest and final rename.
  assert.ok(yielded > 0)
  const blob = join(dir, `${first}.blob`)
  await rename(blob, join(dir, `${first}.part`))
  const reopened = await FileStore.open(root, options)
  try {
    assert.equal((await readFile(blob)).toString(), 'abc')
    now += 60
    offline = true
    const attempt = await reopened.collect()
    assert.equal(attempt.removed, 0)
    assert.equal(attempt.unavailable, 1)
    offline = false
    assert.equal((await reopened.collect()).removed, 0)
    now += 50
    assert.equal((await reopened.collect()).removed, 1)
    await assert.rejects(reopened.read(first, () => {}), /missing/)
    assert.ok(!(await readdir(dir)).some(name => name.startsWith(first)))
    const remaining = reopened.list().items[0]!
    await writeFile(join(dir, `${remaining.id}.blob`), 'wrong')
    await assert.rejects(reopened.read(remaining.id, () => {}), /checksum/)
  } finally { await reopened.close() }
  await assert.rejects(FileStore.open(root, options), /checksum/)

  const cache = new VersionedCache({ maxEntries: 2, maxBytes: 5, idleMs: 5, clock: () => now })
  cache.set('a', 1, 'k', Buffer.from('abc'))
  assert.equal(cache.get('a', 2, 'k'), undefined)
  assert.equal(cache.get('b', 1, 'k'), undefined)
  cache.set('b', 1, 'k', Buffer.from('12'))
  cache.get('a', 1, 'k')![0] = 0
  cache.set('c', 1, 'k', Buffer.from('x'))
  assert.equal(cache.get('b', 1, 'k'), undefined)
  assert.equal(cache.get('a', 1, 'k')!.toString(), 'abc')
  cache.committed('a')
  assert.equal(cache.get('a', 1, 'k'), undefined)
  now += 5
  cache.trim()
  assert.equal(cache.bytes, 0)
  cache.set('a', 1, 'k', Buffer.from('123456'))
  assert.equal(cache.size, 0)
  cache.set('a', 1, 'k', Buffer.from('abc'))
  cache.set('a', 1, 'x', Buffer.from('abc'))
  assert.equal(cache.bytes, 3)
  cache.trim(true)
  assert.equal(cache.size, 0)
}
