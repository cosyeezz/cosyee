import { expect, it, vi } from 'vitest';
import { Trash } from './trash.js';

const root = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
const locate = async () => null;

function setup() {
  const events: string[] = [];
  const store = {
    state: { deleted: { [root]: { cwd: 'test' }, [child]: { cwd: 'test' } } },
    sessionOriginOf: (id: string) => id === child ? { sessionId: root } : undefined,
    clearSessionState: (id: string) => events.push('clear:' + id),
  };
  const dots = { isRunning: vi.fn((_id: string) => false), viewed: vi.fn() };
  const guard = {
    remove: vi.fn((id: string) => { events.push('remove:' + id); }),
    release: vi.fn(() => { events.push('release'); }),
  };
  const prepare = vi.fn(async (_ids: readonly string[]) => guard);
  const trash = new Trash(store as never, dots as never, { clear: vi.fn() } as never, Date.now, undefined, prepare);
  return { trash, guard, prepare, events, dots };
}

it('refuses the entire group when its runtime owner cannot release it', async () => {
  const { trash, prepare, events } = setup();
  prepare.mockRejectedValueOnce(Error('busy'));
  await expect(trash.purge(child, locate)).rejects.toThrow('busy');
  expect(events).toEqual([]);
  await trash.purge(child, locate);
  expect(prepare).toHaveBeenCalledWith([root, child]);
  expect(events).toEqual(['remove:' + root, 'clear:' + root, 'remove:' + child, 'clear:' + child, 'release']);
});

it('checks every member again after waiting for the runtime', async () => {
  const { trash, guard, prepare, dots, events } = setup();
  prepare.mockImplementationOnce(async () => {
    dots.isRunning.mockImplementation(id => id === child);
    return guard;
  });
  await expect(trash.purge(child, locate)).rejects.toMatchObject({ status: 409 });
  expect(events).toEqual(['release']);
});

it('releases ownership if runtime removal fails before clearing metadata', async () => {
  const { trash, guard, events } = setup();
  guard.remove.mockImplementationOnce(() => { throw Error('remove failed'); });
  await expect(trash.purge(child, locate)).rejects.toThrow('remove failed');
  expect(events).toEqual(['release']);
  await trash.purge(child, locate);
  expect(guard.release).toHaveBeenCalledTimes(2);
});

it('does not leave the local purge lock behind if release throws', async () => {
  const { trash, guard } = setup();
  guard.release.mockImplementationOnce(() => { throw Error('release failed'); });
  await expect(trash.purge(child, locate)).rejects.toThrow('release failed');
  await trash.purge(child, locate);
  expect(guard.release).toHaveBeenCalledTimes(2);
});
