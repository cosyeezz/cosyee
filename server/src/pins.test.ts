import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Pins } from './pins.js';
import { SessionStore } from './session/store.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

const stores = new TestStores();
const tmpDirs: string[] = [];

function makeStore(): StateStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pins-test-'));
  tmpDirs.push(dir);
  return stores.track(new StateStore(path.join(dir, 'state.json')));
}

afterEach(async () => {
  await stores.close();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Pins peer session skipping', () => {
  it('skips auto-pinning for peer sessions in onStatus, autoPin, and kind, while keeping manual pins', () => {
    const store = makeStore();
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(tmpDirs[tmpDirs.length - 1]!, 'session-engines.json') });
    sessionStore.setPeer('peer-sess-1', { machine: 'mac-mini', sessionId: 'src-1', title: '远端任务' });
    // Simulate historical autoPinned entry already persisted before upgrade
    store.state.autoPinned['peer-sess-1'] = { cwd: '/collab', at: Date.now() };
    store.save();

    const pins = new Pins(store, {
      isPeer: (id) => !!store.getSessionPeer(id),
    });

    // Historical autoPinned entry immediately ignored for peer session
    expect(pins.kind('peer-sess-1')).toBeNull();
    expect(pins.list().some((e) => e.id === 'peer-sess-1')).toBe(false);

    // onStatus and autoPin skip peer sessions
    expect(pins.onStatus('peer-sess-1', '/collab', true)).toBe(false);
    expect(pins.autoPin('peer-sess-1', '/collab')).toBe(false);
    expect(pins.kind('peer-sess-1')).toBeNull();

    // Normal sessions still auto-pin as expected
    expect(pins.onStatus('local-sess-1', '/work', true)).toBe(true);
    expect(pins.kind('local-sess-1')).toBe('auto');

    // Manual pin on peer session still works
    pins.pin('peer-sess-1', '/collab');
    expect(pins.kind('peer-sess-1')).toBe('manual');
    expect(pins.list().some((e) => e.id === 'peer-sess-1' && e.kind === 'manual')).toBe(true);

    pins.dispose();
  });
});
