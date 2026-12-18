import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import type { GuestInstall } from '../contract.js';
import type { AdapterOptions } from './acp/adapter.js';
import { createCodeBuddyAdapter } from './codebuddy/index.js';
import { createDshAdapter } from './dsh/index.js';
import { createPiAdapter } from './pi/index.js';
import { createKiroCliAdapter } from './kirocli/index.js';
import { createClaudeAdapter } from './claude/index.js';
import { createCodexAdapter } from './codex/index.js';
import { createAgyAdapter } from './agy/index.js';

const install: GuestInstall = { kind: 'npm', package: 'fixture', bin: 'fixture', version: '1' };

it('所有适配器的 login 能力声明与实际实现一致', async () => {
  const base: AdapterOptions = { machine: 'local', accounts: async () => [], install: async () => install };
  const hosts = {
    machine: 'local',
    accounts: { list: () => ({ list: [] }), accountFor: () => null },
  };
  const claude = createClaudeAdapter({
    machine: 'local',
    baseHome: path.join(tmpdir(), 'cosyee-capability-fixture'),
    accounts: {
      listAsync: async () => ({ list: [] }),
      activeId: () => 'default',
      subagentClaudeId: () => 'default',
      dirFor: () => null,
      sessionAccountState: id => ({ id, missing: false }),
    },
    version: async () => '1.0.0',
  });
  const codex = createCodexAdapter({ ...hosts, cli: { command: 'fixture-codex' } });
  const agy = createAgyAdapter({ ...hosts, cli: { command: 'fixture-agy' } });
  const pi = createPiAdapter(base);
  const codebuddy = createCodeBuddyAdapter(base);
  const dsh = createDshAdapter(base);
  const kirocli = createKiroCliAdapter({
    ...base, instances: { forAccount: async () => { throw new Error('unused'); } },
  });

  for (const adapter of [claude, codex, agy, pi, codebuddy, dsh, kirocli]) {
    const declared = adapter.capabilities.some(c => c.id === 'login');
    const implemented = typeof adapter.login === 'function';
    expect(declared, `${adapter.type} 声明与实现不一致`).toBe(implemented);
  }
  expect([claude, codex, agy].every(a => a.capabilities.some(c => c.id === 'login'))).toBe(true);
  expect([pi, codebuddy, dsh, kirocli].every(a => !a.capabilities.some(c => c.id === 'login'))).toBe(true);
  expect(claude.login).toBeTypeOf('function');
  expect(codex.login).toBeTypeOf('function');
  expect(agy.login).toBeTypeOf('function');
  expect(pi.login).toBeUndefined();
  expect(codebuddy.login).toBeUndefined();
  expect(dsh.login).toBeUndefined();
  expect(kirocli.login).toBeUndefined();
});
