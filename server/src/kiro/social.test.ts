import crypto from 'node:crypto';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { kiroLoginError } from '../accountProbeOutput.js';
import { KIRO_SOCIAL_ERRORS, type SocialAuth, type SocialAuthOptions, startSocialAuth } from './social.js';

const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const opened: SocialAuth[] = [];
const blockers: net.Server[] = [];

async function start(o: Partial<SocialAuthOptions> = {}) {
  const auth = await startSocialAuth({
    provider: 'google', signal: new AbortController().signal, ports: [0], now: () => NOW,
    fetch: async () => { throw new Error('unexpected fetch'); }, ...o,
  });
  opened.push(auth);
  const page = new URL(auth.url);
  const base = page.searchParams.get('redirect_uri')!;
  const state = page.searchParams.get('state')!;
  const link = (query: Record<string, string>, path = '/oauth/callback') =>
    `${base}${path}?${new URLSearchParams({ state, ...query })}`;
  return { auth, page, base, link };
}

/** 占住一个端口，返回端口号 */
async function occupy(): Promise<number> {
  const s = net.createServer();
  blockers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  return (s.address() as AddressInfo).port;
}

afterEach(async () => {
  for (const a of opened.splice(0)) a.close();
  await Promise.all(blockers.splice(0).map(s => new Promise(r => s.close(r))));
});

describe('Kiro 官方登录页授权', () => {
  it('登录页参数与 PKCE：回调地址不带路径，verifier 只在换令牌时发出', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const { auth, page, base, link } = await start({
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init! });
        return Response.json({ accessToken: 'at', refreshToken: 'rt', expiresIn: 3600, profileArn: 'arn' });
      },
    });
    expect(page.origin + page.pathname).toBe('https://app.kiro.dev/signin');
    expect([...page.searchParams.keys()]).toEqual(['state', 'code_challenge', 'code_challenge_method', 'redirect_uri', 'redirect_from']);
    expect(page.searchParams.get('code_challenge_method')).toBe('S256');
    expect(page.searchParams.get('redirect_from')).toBe('KiroIDE');
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    expect((await fetch(link({ code: 'c1', login_option: 'google' }))).status).toBe(200);
    const token = await auth.exchange(await auth.callback);
    expect(token).toEqual({ accessToken: 'at', refreshToken: 'rt', profileArn: 'arn', expiresAt: '2026-12-01T01:00:00.000Z' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://prod.us-east-1.auth.desktop.kiro.dev/oauth/token');
    expect(calls[0]!.init).toMatchObject({ method: 'POST', redirect: 'error' });
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toEqual({
      code: 'c1', code_verifier: expect.any(String), redirect_uri: `${base}/oauth/callback?login_option=google`,
    });
    expect(crypto.createHash('sha256').update(body.code_verifier).digest('base64url')).toBe(page.searchParams.get('code_challenge'));
    expect(auth.url).not.toContain(body.code_verifier);
  });

  it('两种回调路径都认；没给 login_option 时按所选方式且回调地址不加参数', async () => {
    const { auth, base, link } = await start({ provider: 'github' });
    auth.submit(link({ code: 'c' }, '/signin/callback'));
    expect(await auth.callback).toEqual({ provider: 'github', code: 'c', redirectUri: `${base}/signin/callback` });
  });

  it('端口被占用时顺延，全部占用时给出提示', async () => {
    const busy = await occupy();
    const { base } = await start({ ports: [busy, 0] });
    expect(base).not.toBe(`http://127.0.0.1:${busy}`);
    await expect(start({ ports: [busy, await occupy()] })).rejects.toThrow('登录回调端口都被占用');
  });

  it('state 不符、路径不对或粘贴了无关链接都不影响本次登录', async () => {
    const { auth, base, link } = await start();
    expect((await fetch(link({ code: 'x', state: 'bad' }))).status).toBe(400);
    expect((await fetch(`${base}/favicon.ico`)).status).toBe(404);
    expect((await fetch(link({ code: 'x' }), { method: 'POST' })).status).toBe(404);
    for (const bad of [undefined, '', 'code', 'https://app.kiro.dev/signin', link({ code: 'x' }).replace('127.0.0.1', 'evil.test'),
      link({ code: 'x' }, '/other'), 'x'.repeat(9000)]) {
      expect(() => auth.submit(bad)).toThrow('回调链接不合法');
    }
    expect(() => auth.submit(link({ code: 'x', state: 'bad' }))).toThrow('不属于本次登录');
    expect(() => auth.submit(link({ code: 'x' }).replace(/:\d+\//, ':1/'))).toThrow('不属于本次登录');
    auth.submit(`  ${link({ code: 'ok' }).replace('127.0.0.1', 'localhost')}\n`);
    expect(await auth.callback).toMatchObject({ code: 'ok', redirectUri: `${base}/oauth/callback` });
  });

  it('只接受先到的一次回调', async () => {
    const { auth, link } = await start();
    auth.submit(link({ code: 'first' }));
    expect(() => auth.submit(link({ code: 'second' }))).toThrow('已收到授权');
    expect((await fetch(link({ code: 'third' }))).status).toBe(400);
    expect((await auth.callback).code).toBe('first');
  });

  it.each([
    [{ error: 'access_denied', error_description: '<script>x</script>' }, '授权未完成或被拒绝'],
    [{}, '授权未完成或被拒绝'],
    [{ login_option: 'awsidc', issuer_url: 'https://x.awsapps.com/start' }, '选择了其他登录方式'],
  ])('没有授权码的回调 %j 使登录失败，页面不回显外部内容', async (query, error) => {
    const { auth, link } = await start();
    const res = await fetch(link(query));
    expect(res.status).toBe(400);
    expect(await res.text()).not.toMatch(/script|access_denied|awsapps/);
    await expect(auth.callback).rejects.toThrow(error);
  });

  it('换令牌失败只给固定文案，不带出响应、授权码或底层错误', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const { auth, link } = await start({ fetch: fetchFn });
    auth.submit(link({ code: 'code_secret' }));
    const grant = await auth.callback;
    fetchFn.mockRejectedValueOnce(new Error('connect code_secret'));
    await expect(auth.exchange(grant)).rejects.toThrow(/^无法连接 Kiro 登录服务，请检查网络后重试$/);
    fetchFn.mockResolvedValueOnce(new Response('code_secret', { status: 400 }));
    const http = await auth.exchange(grant).catch((e: Error) => e.message);
    expect(http).toBe('换取 Kiro 登录令牌失败（HTTP 400）');
    expect(kiroLoginError(http)).toBe(http);
    for (const body of ['not json', 'null', '{"accessToken":"a"}', '{"refreshToken":"r"}']) {
      fetchFn.mockResolvedValueOnce(new Response(body));
      await expect(auth.exchange(grant)).rejects.toThrow(/^Kiro 登录响应缺少必要字段$/);
    }
  });

  it('取消后拒绝等待并释放端口', async () => {
    const ac = new AbortController();
    const { auth, base, link } = await start({ signal: ac.signal });
    ac.abort(new Error('已取消'));
    await expect(auth.callback).rejects.toThrow('已取消');
    await expect(fetch(link({ code: 'c' }))).rejects.toThrow();
    const again = await start({ ports: [Number(new URL(base).port)] });
    expect(again.base).toBe(base);
    await expect(start({ signal: ac.signal })).rejects.toThrow('已取消');
  });

  it('所有文案都能原样显示在界面上', () => {
    for (const text of KIRO_SOCIAL_ERRORS) expect(kiroLoginError(text)).toBe(text);
  });
});
