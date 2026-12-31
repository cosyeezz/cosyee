import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { startServer, type RunningServer } from '../../server.js';
import type { Json } from '../shared/jsonLines.js';
import { install, type Engine } from './cli.js';

const reachable = (file: string) => new Promise<boolean>((resolve, reject) => {
  const socket = net.connect(file);
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') resolve(false);
    else reject(err);
  });
});

export function acceptance(parent: Engine, child: Engine) {
  describe(`direct ${parent} → ${child}`, () => {
    let root: string, cwd: string, server: RunningServer | undefined, socket: WebSocket | undefined;
    let frames: Json[], account: string, worker: string, sid: string;
    function rows(): Json[] {
      return fs.readdirSync(root).filter(f => /^\d+\.jsonl$/.test(f)).flatMap(f =>
        fs.readFileSync(path.join(root, f), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)));
    }
    const seen = (kind: string, tag: string) => rows().filter(r => r.kind === kind && r.tag === 'ACCEPT:' + tag);
    async function api(url: string, body?: unknown, method = 'POST') {
      const headers = { 'content-type': 'application/json', 'x-cosyee-ui-client': 'direct-acceptance-test' };
      const response = await fetch(`http://127.0.0.1:${server!.port}/api/${url}`, body === undefined ? { headers } : {
        method, headers, body: JSON.stringify(body) });
      const data = await response.json() as Json;
      expect(response.ok, url + ': ' + JSON.stringify(data)).toBe(true);
      return data;
    }
    async function login(engine: Engine) {
      const url = 'manage/logins';
      const { flowId } = await api(url, { kind: engine, route: { place: 'host' }, method: 'apiKey',
        ...(engine === 'pi' && { provider: 'openai' }), apiKey: 'synthetic-' + randomUUID() });
      let state: Json = {};
      await vi.waitFor(async () => {
        if (!['done', 'failed'].includes(state.status)) state = await api(url + '/' + flowId);
        expect(['done','failed']).toContain(state.status);
      }, 10000);
      expect(state.status, JSON.stringify(state)).toBe('done');
      return state.accountId as string;
    }
    async function start() {
      server = await startServer({ port: 0, webDist: null, stateFile: path.join(root, 'state.json') });
      socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      socket.on('message', data => frames.push(JSON.parse(String(data))));
      await once(socket, 'open');
    }
    async function stop() {
      socket?.close(); socket = undefined;
      await server?.stop(); server = undefined;
    }
    beforeEach(async () => {
      frames = []; sid = randomUUID();
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-direct-'));
      cwd = path.join(root, 'ws'); fs.mkdirSync(cwd);
      vi.stubEnv('COSYEE_HOME', path.join(root, 'home'));
      vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude'));
      vi.stubEnv('COSYEE_CLAUDE', path.join(root, 'absent'));
      vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'unrelated-pi'));
      vi.stubEnv('OPENAI_API_KEY', 'synthetic-unrelated');
      vi.stubEnv('COSYEE_CODEX', install(root, 'codex'));
      vi.stubEnv('COSYEE_PI', install(root, 'pi'));
      await start();
      await api('workspaces/open', { path: cwd });
      account = await login(parent);
      worker = parent === child ? account : await login(child);
      await api('tool-profile', {
        apply: 'live', patch: { subagents: { delegate: { default: { backend: child, group: child, model: null, effort: null } } } },
      });
    }, 25000);
    afterEach(async () => {
      try { await stop(); }
      finally {
        vi.unstubAllEnvs();
        await vi.waitFor(async () => {
          for (const { pid, alive } of rows().filter(r => r.kind === 'start')) {
            try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') continue; throw e; }
            // 进程号还在可能是被别的进程复用，管道连得上才是合成 CLI 本身。
            if (await reachable(alive)) throw Error('合成 CLI 未退出：' + pid);
          }
        }, 3000);
      }
    }, 12000);
    const ws = (data: Json) => socket!.send(JSON.stringify(data));
    async function send(tag: string, isNew = false, sessionId = sid, owner = account, extra = '') {
      const patch = { model: parent === 'pi' ? 'openai/gpt-5' : 'gpt-5', effort: 'low', permissionMode: 'auto' };
      if (!isNew) {
        const receipt = await api(`sessions/${sessionId}/config`, patch, 'PATCH');
        for (const key of Object.keys(patch)) expect(receipt.fields[key]?.ok).toBe(true);
      }
      const from = frames.length;
      ws({ t: 'send', sessionId, cwd, id: randomUUID(), text: 'ACCEPT:' + tag + extra, isNew, account: isNew ? owner : undefined,
        ...(isNew && { config: { engine: parent, ...patch } }) });
      return () => frames.slice(from).filter(f => f.sessionId === sessionId || f.t === 'error' && !f.sessionId);
    }
    async function wait(check: () => boolean, label: string) {
      try { await vi.waitUntil(check, { timeout: 12000, interval: 50 }); }
      catch {
        const events = frames.filter(f => ['status','error','stop','delegates'].includes(f.t)).slice(-8);
        throw Error(label + ' ' + JSON.stringify(events).slice(-1800) + ' ' + JSON.stringify(rows().map(r =>
          [r.kind, r.tag, r.error, r.body?.slice(0, 180)])).slice(-900));
      }
    }
    async function terminal(events: () => Json[], tag: string, answer?: string) {
      // 新会话先收到空闲快照；委派进度也含答案，必须等主轮运行后的空闲。
      await wait(() => {
        const messages = events();
        const running = messages.findIndex(f => f.t === 'status' && f.status === 'running');
        return running >= 0 && messages.slice(running).some(f => f.t === 'status' && f.status === 'idle');
      }, tag);
      if (answer) expect(events().some(f => f.t === 'event' && JSON.stringify(f.e).includes(answer)),
        tag + ': ' + JSON.stringify(seen('tool', tag).map(r => r.body))).toBe(true);
      expect(seen('request', tag)).toMatchObject([{ engine: parent }]);
      expect(events().filter(f => f.t === 'error' || f.t === 'status' && f.error)).toEqual([]);
    }
    async function dispatch(token: string, fresh = false, session = sid, owner = account, selected?: string) {
      const tag = 'dispatch-' + token;
      const events = await send(tag, fresh, session, owner, selected ? ' owner=' + selected : '');
      await terminal(events, tag, 'accepted');
      expect(seen('tool', tag)).toMatchObject([{ engine: parent, error: false }]);
      const receipt = JSON.parse(seen('tool', tag)[0].body);
      expect(receipt).toMatchObject({ status: 'accepted', session_id: expect.stringMatching(/^dlg_/), task_id: expect.stringMatching(/^task_/) });
      expect(seen('tool', tag)[0].body).not.toContain('answer-' + token);
      await wait(() => events().some(f => f.jobs?.some((j: Json) => j.conversationId === receipt.session_id && j.state === 'done')),
        '等待子任务独立终态 ' + token);
      expect(seen('request', 'child-' + token)).toMatchObject([{ engine: child }]);
      const job = events().flatMap(f => f.jobs ?? []).find(j => j.state === 'done' && j.description === token);
      expect(job).toMatchObject({ conversationId: expect.any(String), tail: expect.stringContaining('answer-' + token) });
      return job;
    }
    if (parent === 'codex' && child === 'codex') it('运行中新登录的 Codex 账号可直接委派', async () => {
      const added = await login(child);
      await dispatch('added', true, sid, account, added);
      expect(path.basename(seen('request', 'child-added')[0].home)).toBe(added);
      const removed = await login(child);
      await api(`manage/accounts/codex/${removed}/remove`, {});
      await terminal(await send('dispatch-removed', false, sid, account, ' owner=' + removed), 'dispatch-removed');
      expect(seen('tool', 'dispatch-removed')).toMatchObject([{ error: true }]);
      expect(seen('request', 'child-removed')).toEqual([]);
    }, 24000);
    it('首发与委派回传', async () => {
      await terminal(await send('hello-one', true), 'hello-one', 'answer-one');
      await dispatch('first');
    }, 26000);
    it('重启再派且旧结果不复投', async () => {
      await dispatch('before', true);
      await stop(); await start();
      await dispatch('after');
      expect(seen('request', 'dispatch-after')[0].threadId).toBe(seen('request', 'dispatch-before')[0].threadId);
      expect(seen('tool', 'dispatch-before')).toHaveLength(1);
      expect(seen('request', 'child-before')).toHaveLength(1);
      expect(rows().filter(r => r.kind === 'request' && r.text.includes('answer-before'))).toEqual([]);
    }, 35000);
    it('取消主轮和委派后续发', async () => {
      const events = await send('busy-stop', true);
      await wait(() => seen('request', 'hold-stop').length === 1, '子代理未运行');
      await wait(() => events().some(f => f.jobs?.some((j: Json) => j.state === 'running')), '界面未收到委派');
      const job = events().flatMap(f => f.jobs ?? []).find(j => j.state === 'running');
      expect(job).toBeDefined();
      ws({ t: 'delegate.stop', sessionId: sid, toolUseId: job.toolUseId, taskId: job.taskId });
      await wait(() => events().some(f => f.jobs?.some((j: Json) => j.toolUseId === job.toolUseId && j.state === 'stopped' && j.stopEvidence === 'interrupted')) &&
        seen('cancel', 'hold-stop').length === 1, '委派未取消');
      await terminal(events, 'busy-stop');
      // 受理轮与子任务终态独立，另起挂起轮次验证主轮中断。
      const held = await send('hold-main');
      await wait(() => seen('request', 'hold-main').length === 1 && held().some(f => f.status === 'running'), '主轮未运行');
      ws({ t: 'interrupt', sessionId: sid });
      await terminal(held, 'hold-main');
      expect(seen('cancel', 'hold-main')).toHaveLength(1);
      await terminal(await send('hello-resend'), 'hello-resend', 'answer-resend');
    }, 27000);
    it('回执前退出不复投', async () => {
      const events = await send('crash-once', true);
      await wait(() => seen('request', 'crash-once').length > 0 && events().some(f => f.t === 'stop' && f.info?.reason) &&
        events().some(f => f.t === 'status' && f.status === 'exited'), '未报告失败或未知');
      await stop(); await start();
      const from = frames.length;
      ws({ t: 'subscribe', sessionId: sid, cwd });
      // 冷订阅无运行实例时不发 replay，持久化的 stop 随状态快照发回。
      await wait(() => frames.slice(from).some(f => f.t === 'stop' && f.sessionId === sid && f.info?.reason), '未恢复失败状态');
      await stop();
      expect(seen('request', 'crash-once')).toMatchObject([{ engine: parent }]);
      expect(events().filter(f => f.e?.type === 'result' && f.e.subtype === 'success')).toEqual([]);
    }, 22000);
    it('双会话隔离', async () => {
      const peer = randomUUID(), other = await login(parent);
      const second = parent === child ? other : await login(child);
      const pair = await Promise.allSettled([dispatch('left', true, sid, account, worker), dispatch('right', true, peer, other, second)]);
      const [a, b] = pair.map(result => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      });
      expect(a.conversationId).not.toBe(b.conversationId);
      for (const [token, foreign, owner, session, job] of [['left','right',account,sid,b], ['right','left',other,peer,a]] as const) {
        const request = seen('request', 'dispatch-' + token)[0];
        expect(path.basename(request.home ?? request.agent)).toBe(owner);
        const delegated = seen('request', 'child-' + token)[0];
        expect(path.basename(delegated.home ?? delegated.agent)).toBe(token === 'left' ? worker : second);
        for (const r of [request, delegated]) {
          expect.soft(r.leaked).toBe(false);
          expect.soft(r.engine === 'pi' ? r.home : r.agent, r.tag).toBeUndefined();
          expect(r.text).not.toContain(foreign);
        }
        expect(seen('tool', 'dispatch-' + token)[0].body).not.toContain(job.conversationId);
        expect(JSON.stringify(frames.filter(f => f.sessionId === session))).not.toContain('answer-' + foreign);
        expect(JSON.stringify(frames.filter(f => f.sessionId === session))).not.toContain(job.conversationId);
      }
      // 用正在执行的委派和真实 result_id 做反向检查，不能用无效编号代替越权请求。
      const started = await send('background-live');
      await terminal(started, 'background-live', 'accepted');
      const receipt = JSON.parse(seen('tool', 'background-live')[0].body);
      await wait(() => seen('request', 'hold-live').length === 1 && started().some(f =>
        f.jobs?.some((j: Json) => j.description === 'live' && j.tail.includes('partial-owner-only'))), '后台委派未输出');
      const live = started().flatMap(f => f.jobs ?? []).find(j => j.description === 'live');
      const operate = async (tag: string, session: string, target: string, expected: string, error: boolean) => {
        const events = await send(tag, false, session, account, ' target=' + target + (tag.startsWith('inspect-') ? ' task=' + receipt.task_id : ''));
        await terminal(events, tag);
        const result = seen('tool', tag);
        expect.soft(result).toMatchObject([{ error, body: expect.stringContaining(expected) }]);
        if (error) expect.soft(JSON.stringify(events())).not.toContain('partial-owner-only');
        return result[0].body as string;
      };
      expect(live.conversationId).toBe(receipt.session_id);
      await operate('inspect-peer', peer, live.conversationId, '不匹配', true);
      const stopped = await operate('inspect-own', sid, live.conversationId, 'cancel_requested', false);
      expect(JSON.parse(stopped)).toMatchObject({ rollback: false, task_id: receipt.task_id });
      const notice = () => rows().find(r => r.kind === 'request' && r.text.includes('task_id: ' + receipt.task_id) && r.text.includes('result_id: res_'));
      await wait(() => !!notice(), '取消后未收到对应任务的独立终态通知');
      const resultId = notice()!.text.match(/result_id: (res_[\da-f]+)/)?.[1];
      expect(resultId).toBeTruthy();
      await operate('read-own', sid, resultId!, 'partial-owner-only', false);
      await operate('read-peer', peer, resultId!, 'Unknown result_id', true);
      await wait(() => started().some(f => f.jobs?.some((j: Json) => j.conversationId === live.conversationId &&
        j.state === 'stopped' && j.stopEvidence === 'interrupted')), '后台委派未停止');
    }, 35000);
  });
}
