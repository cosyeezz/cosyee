import type { ScriptStep } from '../../conformance/fixture.js';
import { runEngineConformance } from '../../conformance/suite.js';
import { createHostTestRegistry } from '../../runtime/testing.js';
import { cosyeeTools, FakeCli } from './fake.js';
import type { Family } from './rpc.js';

function conforming(type: Family) {
  return () => {
    const f = new FakeCli(type);
    const registry = createHostTestRegistry([f.adapter], {
      machine: 'local', workRoot: f.root, spawn: f.ctx.spawn,
      skills: [{ id: 'demo', name: 'demo', source: 'project', mode: 'on', dir: f.root }],
      mcp: [{ name: 'demo', transport: 'stdio', command: 'fixture-mcp' }],
      cosyeeTools,
    });
    let unregister = registry.registrations.get(f.adapter.type)!;
    return {
      registry, type: f.adapter.type, machine: 'local', cwd: f.root,
      unavailableAccount: { machine: 'local', type: f.adapter.type, accountId: 'bad' },
      script(steps: ScriptStep[]) { f.scripts.push(steps); },
      release(id: string) { f.gate(id).release(); },
      lastRequest: () => f.requests.at(-1) ?? null,
      setEgress: registry.setEgress,
      holdClose() {
        let entered!: () => void;
        const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        f.beforeStop = async () => { entered(); await wait; };
        return { entered: enteredPromise, release: async () => { release(); } };
      },
      disposeEngine: () => unregister(),
      registerEngine() { unregister = registry.register(f.adapter); },
      async dispose() {
        try { await registry.dispose(); }
        finally { f.cleanup(); }
      },
    };
  };
}

runEngineConformance('Pi', conforming('pi'));
runEngineConformance('CodeBuddy', conforming('codebuddy'));
runEngineConformance('dsh', conforming('dsh'));
runEngineConformance('Kiro CLI', conforming('kirocli'));
