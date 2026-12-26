import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Manager } from './claude/manager.js';
import { DotState } from './state.js';
import { ToolProfiles } from './toolProfiles.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

// CodeBuddy 网关不支持服务端 WebSearch（只回一段伪装的 web_search 文本）：主会话要把它停用，
// 普通 Anthropic 账号和委派后端不受影响。

const SID = '44444444-4444-4444-8444-444444444444';

describe('Manager.toolFlagSettings：CodeBuddy 网关主会话停用 WebSearch', () => {
  const stores = new TestStores();
  let dir: string;
  let accountDir: string | null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-toolflags-'));
    accountDir = null;
  });
  afterEach(async () => {
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function make() {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const m = new Manager({
      dual: testDual(),
      sessionStore: testSessionStore(),
      dots,
      toolProfiles: new ToolProfiles(store.state, () => store.save()),
      accounts: {
        resolve: () => ({ id: 'acc', dir: accountDir }),
        prepare: () => {},
        bind: () => {},
      },
    } as never);
    return m as unknown as {
      denyForSession(id: string): string[];
      toolFlagSettings(id: string): Record<string, unknown>;
    };
  }

  it('普通账号：deny 里没有 WebSearch', () => {
    const m = make();
    expect(m.denyForSession(SID)).not.toContain('WebSearch');
    expect((m.toolFlagSettings(SID).permissions as { deny: string[] } | undefined)?.deny ?? []).not.toContain('WebSearch');
  });

  it('CodeBuddy 账号：追加 WebSearch，且不影响其它工具', () => {
    accountDir = path.join(dir, 'acc-wb');
    fs.mkdirSync(accountDir, { recursive: true });
    fs.writeFileSync(path.join(accountDir, 'cosyee-api.json'), JSON.stringify({ apiKey: 'k', baseUrl: 'http://127.0.0.1:7878/codebuddy', codebuddy: { accountId: 'abc123' } }));
    const m = make();
    const deny = m.denyForSession(SID);
    expect(deny).toContain('WebSearch');
    expect(new Set(deny).size).toBe(deny.length);
    expect((m.toolFlagSettings(SID).permissions as { deny: string[] }).deny).toContain('WebSearch');
  });

  it('Kiro / 普通 API 账号不加（只有 CodeBuddy 网关会假装搜索）', () => {
    accountDir = path.join(dir, 'acc-api');
    fs.mkdirSync(accountDir, { recursive: true });
    fs.writeFileSync(path.join(accountDir, 'cosyee-api.json'), JSON.stringify({ apiKey: 'k', baseUrl: 'https://api.example.com' }));
    expect(make().denyForSession(SID)).not.toContain('WebSearch');
  });
});
