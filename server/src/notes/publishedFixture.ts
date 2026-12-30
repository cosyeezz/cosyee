import { expect, vi } from 'vitest';
import type { NotesStoreOptions } from './store.js';

// 只模拟底层原子能力。编号、文件、发布事务与私有凭据一律由实际提交生成。
export async function publishedFixture(state: string, sessionId: string, title: string, text: string, options?: NotesStoreOptions) {
  vi.resetModules();
  vi.doMock('./files.js', async () => ({
    ...await vi.importActual<typeof import('./files.js')>('./files.js'), ATOMIC_DETAIL_PUBLICATION: true,
  }));
  try {
    const { NotesStore } = await import('./store.js');
    const writer = new NotesStore(state, options);
    expect(writer.append(sessionId, title).ok).toBe(true);
    const request = { sessionId, turnId: 'seed-turn', bindingId: 'seed-binding', generation: 1,
      contextRef: 'seed-point', requestId: 'seed-request', attemptId: 'seed-attempt' };
    const s = writer.snapshot(request, [], () => true);
    expect(writer.commitCandidate(s, { lines: [{ text: title, refs: [{ temp: 'seed' }] }],
      details: [{ temp: 'seed', text }], gaps: [] }, () => true)).toMatchObject({ status: 'committed', assigned: [{ id: '1' }] });
  } finally {
    vi.doUnmock('./files.js');
    vi.resetModules();
  }
}
