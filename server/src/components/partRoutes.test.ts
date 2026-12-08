import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ComponentPart, ComponentStatus } from '@cosyee/shared';
import { HttpError } from '../workspaces.js';
import type { ComponentAdapter } from './common.js';
import { ComponentUpdater, componentRoutes } from './updater.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-part-routes-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function setup() {
  const installs: string[] = [];
  const parts: ComponentPart[] = [
    { id: 'docx', name: 'Word', kind: 'skill', installed: false, version: null, latest: null, updateAvailable: false, job: null },
    {
      id: 'rtk',
      name: 'rtk',
      kind: 'tool',
      installed: true,
      version: '1.0.0',
      latest: null,
      updateAvailable: false,
      enabled: false,
      levels: [
        { id: 'lite', name: '精简' },
        { id: 'full', name: '极简' },
      ],
      level: 'lite',
      job: null,
    },
  ];
  const find = (id: string) => {
    const p = parts.find((x) => x.id === id);
    if (!p) throw new HttpError(404, '没有这个部件');
    return p;
  };
  const base = (id: ComponentAdapter['id']): ComponentAdapter => ({
    id,
    name: id,
    updatedBy: 'server',
    installable: true,
    info: async () => ({
      installed: true,
      custom: false,
      version: null,
      latest: null,
      updateAvailable: false,
      checkedAt: null,
      checkError: null,
      busy: 0,
      job: null,
    }),
    check: async () => {},
    update: async () => {},
    log: () => ({ lines: [], next: 0 }),
    dispose: () => {},
  });
  const plain = base('claude');
  const offices = base('offices');
  const info = offices.info;
  offices.info = async () => ({ ...(await info()), parts: parts.map((p) => ({ ...p })) });
  offices.parts = {
    async install(id) {
      const p = find(id);
      installs.push(id);
      p.job = { kind: 'install', state: 'running', error: null };
    },
    async setEnabled(id, enabled) {
      find(id).enabled = enabled;
    },
    async setLevel(id, level) {
      const p = find(id);
      if (!p.levels?.some((l) => l.id === level)) throw new HttpError(400, '档位不合法');
      p.level = level;
    },
  };
  const u = new ComponentUpdater({ adapters: [plain, offices], home: () => tmp });
  const call = (pathname: string, query = '', fromLocal = true, method = 'POST') =>
    componentRoutes(u, { method, pathname, query: new URLSearchParams(query), fromLocal });
  return { u, call, installs, parts };
}

const partOf = (body: unknown, id: string) => (body as ComponentStatus).parts!.find((p) => p.id === id)!;

describe('组件部件路由', () => {
  it('状态里透传 parts；没有部件的组件不带这个字段', async () => {
    const { u } = setup();
    expect((await u.status('offices')).parts?.map((p) => p.id)).toEqual(['docx', 'rtk']);
    expect(await u.status('claude')).not.toHaveProperty('parts');
  });

  it('install 与 enable 返回组件最新状态', async () => {
    const { call, installs } = setup();
    const r = await call('/api/components/offices/parts/docx/install');
    expect(r?.status).toBe(200);
    expect(r?.body).toMatchObject({ id: 'offices' });
    expect(partOf(r!.body, 'docx').job).toEqual({ kind: 'install', state: 'running', error: null });
    expect(installs).toEqual(['docx']);
    const on = await call('/api/components/offices/parts/rtk/enable', 'enabled=1');
    expect(partOf(on!.body, 'rtk').enabled).toBe(true);
    const off = await call('/api/components/offices/parts/rtk/enable', 'enabled=0');
    expect(partOf(off!.body, 'rtk').enabled).toBe(false);
    const lvl = await call('/api/components/offices/parts/rtk/level', 'level=full');
    expect(lvl?.status).toBe(200);
    expect(partOf(lvl!.body, 'rtk').level).toBe('full');
  });

  it('仅限本机', async () => {
    const { call, installs, parts } = setup();
    for (const op of ['install', 'enable', 'level']) {
      const r = await call(`/api/components/offices/parts/rtk/${op}`, op === 'level' ? 'level=full' : 'enabled=1', false);
      expect(r).toEqual({ status: 403, body: { error: '该操作仅允许本机连接' } });
    }
    expect(installs).toEqual([]);
    expect(parts[1]!.enabled).toBe(false);
    expect(parts[1]!.level).toBe('lite');
  });

  it('校验部件 id、enabled 与 level 参数', async () => {
    const { call, installs } = setup();
    for (const bad of ['-x', 'A', 'a.b', '..', '%2e%2e', 'a_b', 'x'.repeat(42)]) {
      expect((await call(`/api/components/offices/parts/${bad}/install`))?.status).toBe(400);
    }
    expect(installs).toEqual([]);
    for (const query of ['', 'enabled=2', 'enabled=true']) {
      expect((await call('/api/components/offices/parts/rtk/enable', query))?.status).toBe(400);
    }
    for (const query of ['', 'level=', 'level=BAD', 'level=-x', 'level=unknown']) {
      expect((await call('/api/components/offices/parts/rtk/level', query))?.status).toBe(400);
    }
    expect(await call('/api/components/offices/parts/rtk/level', 'level=full', true, 'GET')).toBeNull();
    expect((await call('/api/components/claude/parts/rtk/level', 'level=full'))?.status).toBe(404);
    expect((await call('/api/components/offices/parts/nope/level', 'level=full'))?.status).toBe(404);
  });

  it('未知组件、没有 parts 的组件、未知部件都是 404', async () => {
    const { call } = setup();
    expect((await call('/api/components/nope/parts/docx/install'))?.status).toBe(404);
    expect((await call('/api/components/claude/parts/docx/install'))?.status).toBe(404);
    expect((await call('/api/components/claude/parts/docx/enable', 'enabled=1'))?.status).toBe(404);
    expect(await call('/api/components/offices/parts/nope/install')).toEqual({ status: 404, body: { error: '没有这个部件' } });
    expect((await call('/api/components/offices/parts/nope/enable', 'enabled=1'))?.status).toBe(404);
  });

  it('方法或路径不对返回 null', async () => {
    const { call } = setup();
    expect(await call('/api/components/offices/parts/docx/install', '', true, 'GET')).toBeNull();
    expect(await call('/api/components/offices/parts/docx/login', '', true, 'DELETE')).toBeNull();
    expect(await call('/api/components/offices/parts/docx/remove')).toBeNull();
    expect(await call('/api/components/offices/parts/docx')).toBeNull();
  });

  it('login 路由：GET 查状态、POST 开始、POST ?cancel=1 取消；仅限本机；无 login 能力 404', async () => {
    const { call, u } = setup();
    // 没有 login 能力的部件：404
    expect((await call('/api/components/offices/parts/rtk/login', '', true, 'GET'))?.status).toBe(404);
    expect((await call('/api/components/offices/parts/rtk/login', '', true, 'POST'))?.status).toBe(404);

    // 挂上带 login 能力的 toolkit
    let state: { state: 'idle' | 'waiting' | 'failed'; url?: string; code?: string; error?: string } = { state: 'idle' };
    const toolkit: ComponentAdapter = {
      id: 'toolkit',
      name: '工具包',
      updatedBy: 'server',
      installable: true,
      info: async () => ({
        installed: true,
        custom: false,
        version: null,
        latest: null,
        updateAvailable: false,
        checkedAt: null,
        checkError: null,
        busy: 0,
        job: null,
        parts: [
          {
            id: 'context7',
            name: '文档检索',
            kind: 'tool',
            installed: true,
            version: null,
            latest: null,
            updateAvailable: false,
            enabled: true,
            login: { loggedIn: false, account: null },
            job: null,
          },
        ],
      }),
      check: async () => {},
      update: async () => {},
      log: () => ({ lines: [], next: 0 }),
      parts: {
        install: async () => {},
        setEnabled: async () => {},
        login: {
          status: async (partId) => {
            if (partId !== 'context7') throw new HttpError(404, '该部件不支持登录');
            return state;
          },
          start: async (partId) => {
            if (partId !== 'context7') throw new HttpError(404, '该部件不支持登录');
            state = { state: 'waiting', url: 'https://context7.com/oauth/device?user_code=ABCD-1234', code: 'ABCD-1234' };
            return state;
          },
          cancel: async (partId) => {
            if (partId !== 'context7') throw new HttpError(404, '该部件不支持登录');
            state = { state: 'failed', error: '已取消' };
            return state;
          },
        },
      },
    };
    const u2 = new ComponentUpdater({ adapters: [toolkit], home: () => tmp });
    const call2 = (pathname: string, query = '', fromLocal = true, method = 'POST') =>
      componentRoutes(u2, { method, pathname, query: new URLSearchParams(query), fromLocal });

    expect((await call2('/api/components/toolkit/parts/context7/login', '', true, 'GET'))).toEqual({
      status: 200,
      body: { state: 'idle' },
    });
    expect((await call2('/api/components/toolkit/parts/context7/login', '', true, 'POST'))).toEqual({
      status: 200,
      body: { state: 'waiting', url: 'https://context7.com/oauth/device?user_code=ABCD-1234', code: 'ABCD-1234' },
    });
    expect((await call2('/api/components/toolkit/parts/context7/login', 'cancel=1', true, 'POST'))).toEqual({
      status: 200,
      body: { state: 'failed', error: '已取消' },
    });
    expect((await call2('/api/components/toolkit/parts/context7/login', '', false, 'GET'))?.status).toBe(403);
    expect((await call2('/api/components/toolkit/parts/context7/login', '', false, 'POST'))?.status).toBe(403);
    expect((await call2('/api/components/toolkit/parts/other/login', '', true, 'GET'))?.status).toBe(404);
    expect((await u.status('offices')).id).toBe('offices');
  });

  it('仅组件 android 放开远程 update 与 parts/*/install，其它组件与操作仍 403', async () => {
    const events: string[] = [];
    const mk = (id: ComponentAdapter['id']): ComponentAdapter => ({
      id,
      name: id,
      updatedBy: 'server',
      installable: true,
      info: async () => ({
        installed: true,
        custom: false,
        version: null,
        latest: null,
        updateAvailable: false,
        checkedAt: null,
        checkError: null,
        busy: 0,
        job: null,
        parts: [{ id: 'scrcpy', name: 'scrcpy', kind: 'tool', installed: false, version: null, latest: null, updateAvailable: false, job: null }],
      }),
      check: async () => { events.push(`check:${id}`); },
      update: async () => { events.push(`update:${id}`); },
      log: () => ({ lines: [], next: 0 }),
      parts: {
        install: async (p) => { events.push(`install:${id}:${p}`); },
        setEnabled: async () => {},
      },
    });
    const u = new ComponentUpdater({ adapters: [mk('android'), mk('offices')], home: () => tmp });
    const call = (pathname: string, fromLocal: boolean, query = '') =>
      componentRoutes(u, { method: 'POST', pathname, query: new URLSearchParams(query), fromLocal });

    // android 远程允许 update 与 parts/*/install
    expect((await call('/api/components/android/update', false))?.status).toBe(200);
    expect((await call('/api/components/android/parts/scrcpy/install', false))?.status).toBe(200);
    expect(events).toEqual(['update:android', 'install:android:scrcpy']);

    // android 其它写操作仍拒绝远程
    expect((await call('/api/components/android/check', false))?.status).toBe(403);
    expect((await call('/api/components/android/auto', false, 'enabled=1'))?.status).toBe(403);
    expect((await call('/api/components/android/parts/scrcpy/enable', false, 'enabled=1'))?.status).toBe(403);

    // 其它组件的 update 与 parts/*/install 仍拒绝远程
    expect((await call('/api/components/offices/update', false))?.status).toBe(403);
    expect((await call('/api/components/offices/parts/scrcpy/install', false))?.status).toBe(403);
  });
});
