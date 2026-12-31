import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import { createLocalHubSession } from './localSession.js';

function check(session: ReturnType<typeof createLocalHubSession>, headers: Record<string, string>, method = 'GET', url = '/api/hub') {
  const setHeader = vi.fn();
  const ok = session({ method, url, headers: { host: 'localhost:12345', ...headers },
    socket: { remoteAddress: '::ffff:127.0.0.1' } } as IncomingMessage, { setHeader } as unknown as ServerResponse, 12345);
  return { ok, issued: setHeader.mock.calls[0]?.[1] as string | undefined };
}

const ui = { 'sec-fetch-site': 'same-origin' };

it('只在精确的同源 GET 签发，不接受反代、裸请求或其他端口', () => {
  const session = createLocalHubSession();
  for (const headers of [{}, { 'sec-fetch-site': 'same-site' }, { ...ui, origin: 'https://evil.example' },
    { ...ui, host: 'localhost:12346' }, { ...ui, host: 'evil.example:12345' }, ...[
      'forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'via', 'tailscale-user-login',
    ].map(name => ({ ...ui, [name]: '' }))] as Record<string, string>[]) {
    expect(check(session, headers)).toEqual({ ok: false, issued: undefined });
  }
  expect(check(session, ui, 'GET', '/api/hub/')).toEqual({ ok: false, issued: undefined });
});

it('限路径会话重启失效，拒绝重复、伪造凭据', () => {
  const session = createLocalHubSession();
  const { issued } = check(session, ui);
  expect(issued).toMatch(/^cosyee_hub_12345=[\w-]{43}; Path=\/api\/hub; HttpOnly; SameSite=Strict$/);
  const cookie = issued!.split(';')[0]!;
  const write = { cookie, origin: 'http://localhost:12345' };
  expect(check(session, { ...ui, cookie })).toEqual({ ok: true, issued: undefined });
  expect(check(session, write, 'POST', '/api/hub/send').ok).toBe(true);
  expect(check(createLocalHubSession(), write, 'POST', '/api/hub/send').ok).toBe(false);
  for (const bad of [`${cookie}; ${cookie}`, `${cookie}x`, `other=${cookie}`]) {
    expect(check(session, { ...write, cookie: bad }, 'POST', '/api/hub/send').ok).toBe(false);
  }
});
