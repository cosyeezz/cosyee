import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { createKit } from '../engine/host/oneshotTestKit.js';
import { createHandler, type HttpDeps } from '../http.js';
import { createEngineTextFactory } from '../translate/engineText.js';
import { StateStore } from '../workspaces.js';
import { TestStores } from '../../test-setup/state-stores.js';
import { createClaudeOneShot, type ClaudeOneShotDeps } from './triggerEval.js';

const stores = new TestStores();
const temps: string[] = [];
function mkTmp(prefix = 'cosyee-skillopt-run-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  await stores.close();
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('触发评估 createClaudeOneShot 与 effort 透传', () => {
  function fakeDeps(dir: string, candidatesFor: (group: string) => string[]) {
    const kit = createKit([{ type: 'claude', accounts: [{ id: 'main01' }, { id: 'other1' }, { id: 'target01' }, { id: 'api01' }] }]);
    onTestFinished(() => kit.dispose());
    for (const id of ['main01', 'other1', 'target01', 'api01']) {
      kit.plan('claude', id, (ctx) => {
        ctx.assistant('{"skill":null}');
        ctx.ok('{"skill":null}');
      });
    }
    const candidates: ClaudeOneShotDeps['candidates'] = (r) => candidatesFor(r.group);
    const factory = createEngineTextFactory({
      registry: () => kit.registry,
      cwd: dir,
      candidates,
      cliInstalled: () => true,
      executionGeneration: () => 1,
      accountKind: () => undefined,
    });
    return { kit, deps: { candidates, factory } satisfies ClaudeOneShotDeps };
  }

  it('按 claude → api → kiro 自动选号，使用指定模型且默认不传 effort；claude 无号时落到 api', async () => {
    const dir = mkTmp();
    const { kit, deps } = fakeDeps(dir, (group) => (group === 'api' ? ['other1', 'target01'] : []));

    const oneShot = createClaudeOneShot(deps, 'haiku');
    const out = await oneShot('sys', 'user', new AbortController().signal);
    expect(out).toBe('{"skill":null}');
    expect(kit.starts).toHaveLength(1);
    expect(kit.starts[0]!.accountId).toBe('other1');
    expect(kit.starts[0]!.model).toBe('haiku');
    expect(kit.starts[0]!.spec.effort).toBeUndefined();
    expect(kit.starts[0]!.spec.systemPrompt).toBe('sys');
  });

  it('claude 组有账号时优先用 claude 组，不碰 api 组', async () => {
    const dir = mkTmp();
    const { kit, deps } = fakeDeps(dir, (group) => (group === 'claude' ? ['main01'] : ['api01']));

    const oneShot = createClaudeOneShot(deps);
    await oneShot('sys', 'user', new AbortController().signal);
    expect(kit.starts.map(s => s.accountId)).toEqual(['main01']);
  });

  it('全部组都没有可用账号时报错', async () => {
    const dir = mkTmp();
    const { deps } = fakeDeps(dir, () => []);
    const oneShot = createClaudeOneShot(deps, 'haiku');
    await expect(oneShot('sys', 'user', new AbortController().signal)).rejects.toThrow(/没有可用的 Claude/);
  });
});

describe('HTTP /api/evolve/skill-opt/start 与 /session', () => {
  async function startServer(opts: {
    validateTarget: (id: string) => { ok: true; dir: string | null } | { ok: false; code: 400 | 404 | 410; error: string };
  }) {
    const dir = mkTmp();
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const deliveredCalls: Record<string, unknown>[] = [];
    const boundProfiles: unknown[] = [];
    const getCalls: string[] = [];

    let port = 0;
    const deps = {
      port: () => port,
      version: 'test',
      webDist: null,
      authToken: 'test-tok',
      store,
      sessions: {
        findCwd: async () => workDir,
        get: async (id: string, cwd: string) => {
          getCalls.push(id);
          return { id, cwd, title: '阶段会话', lastActiveAt: 1, dot: 'idle', pinned: false, config: null, hidden: true };
        },
      },
      manager: {
        bindSessionToolProfile: (sid: string, patch: unknown) => {
          boundProfiles.push({ sid, patch });
          return { id: 'p-test', profile: {} };
        },
        deliverSessionMessage: async (p: Record<string, unknown>) => {
          deliveredCalls.push(p);
          return 'ok' as const;
        },
      },
      accounts: {
        validateTarget: opts.validateTarget,
      },
      evolve: {
        skillOpt: {
          checkCanStart: () => null,
          workDirOf: () => workDir,
          markStarted: (target: string, stage: string, sessionId: string) => ({
            target,
            stages: { [stage]: { status: 'run', sessionId } },
            history: [],
            hash: 'h',
            view: {},
            locks: {},
          }),
        },
      },
    } as unknown as HttpDeps;

    const handler = createHandler(deps);
    const server = http.createServer((req, res) => { void handler(req, res); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const reqJson = async (method: string, urlPath: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: {
          'x-cosyee-token': 'test-tok',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    return {
      store,
      workDir,
      deliveredCalls,
      boundProfiles,
      getCalls,
      reqJson,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it('start 新建阶段会话、标记隐藏会话并返回 sessionCwd，不绑定运行配置', async () => {
    const srv = await startServer({ validateTarget: () => ({ ok: true, dir: null }) });
    try {
      const st = await srv.reqJson('POST', '/api/evolve/skill-opt/start', {
        target: 'skill:cosyee:hello',
        stage: 'effect',
      });
      expect(st.status).toBe(200);
      expect(st.body.ok).toBe(true);
      expect(typeof st.body.sessionId).toBe('string');
      expect(st.body.sessionCwd).toBe(srv.workDir);
      expect(srv.deliveredCalls).toHaveLength(1);
      expect(srv.deliveredCalls[0]).toMatchObject({
        toId: st.body.sessionId,
        mode: 'next',
        source: 'system',
        createCwd: srv.workDir,
      });
      expect(srv.deliveredCalls[0]!.handoff).toBeUndefined();
      expect(srv.boundProfiles).toHaveLength(0);
      expect(srv.store.getSkillOptSession(String(st.body.sessionId))).toMatchObject({ target: 'skill:cosyee:hello', stage: 'effect' });

      // 阶段会话定位：返回 cwd + 摘要
      const loc = await srv.reqJson('GET', `/api/evolve/skill-opt/session?session=${String(st.body.sessionId)}`);
      expect(loc.status).toBe(200);
      expect(loc.body).toMatchObject({ sessionId: st.body.sessionId, cwd: srv.workDir });
      expect((loc.body.summary as Record<string, unknown>).hidden).toBe(true);

      // 非阶段会话返回 404
      const miss = await srv.reqJson('GET', '/api/evolve/skill-opt/session?session=nope');
      expect(miss.status).toBe(404);
    } finally {
      await srv.close();
    }
  });

  it('config 路由已删除', async () => {
    const srv = await startServer({ validateTarget: () => ({ ok: true, dir: null }) });
    try {
      const g = await srv.reqJson('GET', '/api/evolve/skill-opt/config');
      expect(g.status).toBe(404);
      const p = await srv.reqJson('POST', '/api/evolve/skill-opt/config', { config: null });
      expect(p.status).toBe(404);
    } finally {
      await srv.close();
    }
  });
});
