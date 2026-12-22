import { expect, it, vi } from 'vitest';
import { runTurn } from '../consumers/turn.js';

function fixture() {
  const signal = new AbortController();
  const seen: string[] = [];
  let resolveSend!: (result: { state: string }) => void;
  const pending = new Promise<{ state: string }>(resolve => { resolveSend = resolve; });
  const state = { turn: { turnId: 'first', messageIds: ['x'] },
    lastTurn: null as null | { messageIds: string[]; outcome: string } };
  const session = { events: vi.fn(async function* (): AsyncGenerator<unknown> {}), send: vi.fn(() => pending), state: () => state,
    unqueue: vi.fn(async () => false), interrupt: vi.fn(async (_o: { turnId: string }) => true) };
  const done = runTurn({ session, info: {} } as unknown as Parameters<typeof runTurn>[0],
    { messageId: 'x', content: [{ type: 'text', text: 'ping' }] },
    { signal: signal.signal, onStopEvidence: v => seen.push(v) });
  const stop = async () => {
    signal.abort();
    expect(session.unqueue).toHaveBeenCalledWith('x');
    expect(seen).toEqual(['pending']);
    resolveSend({ state: 'accepted' });
    await expect(done).rejects.toMatchObject({ name: 'AbortError' });
    expect(session.send).toHaveBeenCalledOnce();
    expect(session.unqueue).toHaveBeenCalledOnce();
  };
  return { state, session, seen, stop };
}
it.each([['ok','completed'],['interrupted','interrupted'],['error','failed']])(
  'reports %s for a late terminal without cancelling a later turn',async (outcome, evidence) => {
    const { state, session, seen, stop } = fixture();
    state.turn = { turnId: 'next', messageIds: ['y'] };
    state.lastTurn = { messageIds: ['x'], outcome };
    await stop();
    expect(seen).toEqual(['pending', evidence]);
    expect(session.interrupt).not.toHaveBeenCalled();
  });
it('does not infer an interruption from acceptance of the control request',async () => {
  const { session, seen, stop } = fixture();
  await stop();
  expect(session.interrupt).toHaveBeenCalledWith({ turnId: 'first' });
  expect(seen).toEqual(['pending', 'unknown']);
});
it('does not send a second control after withdrawal',async () => {
  const { session, seen, stop } = fixture();
  session.unqueue.mockResolvedValue(true);
  await stop();
  expect(session.interrupt).not.toHaveBeenCalled();
  expect(seen).toEqual(['pending','withdrawn']);
});
it('keeps missing evidence unknown on transport loss',async () => {
  const { session, seen, stop } = fixture();
  session.unqueue.mockRejectedValue(new Error('closed'));
  await stop();
  expect(seen).toEqual(['pending','unknown']);
});

it('waits for the matching end after the control response', async () => {
  const { session, seen, stop } = fixture();
  session.events.mockImplementation(async function* () {
    yield { kind: 'snapshot', data: { state: { turn: { turnId: 'first', messageIds: ['x'] } } } };
    yield { kind: 'turn.end', turnId: 'other', data: { outcome: 'ok' } };
    yield { kind: 'turn.end', turnId: 'first', data: { outcome: 'interrupted' } };
  });
  await stop();
  expect(seen).toEqual(['pending', 'interrupted']);
  expect(session.interrupt).toHaveBeenCalledOnce();
});
