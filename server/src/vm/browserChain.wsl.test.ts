// 实机验证“从产品入口打开虚拟机浏览器”整链。默认跳过；用 COSYEE_ENGINE_WSL=1 开启。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { afterAll, expect, it, vi } from 'vitest';
import { TOPOLOGY_ROUTES as routes } from '@cosyee/shared';
import { startServer, type RunningServer } from '../server.js';
import {
  registerBrowserCaller, sessionCallerOf, unregisterBrowserCaller,
} from '../browser/caller.js';
import {
  cleanupTestVm, copyCachedAssets, registeredBasePath, runningDistros, wslTestTarget,
} from './wslTestSupport.js';
import {
  connectWebSocket, createCodexAccount, jsonFetch, postJson, resetWslVmBox, setupEnv, waitFor,
  wslVmBox,
} from './wslTestHarness.js';

const box = wslVmBox;

vi.mock('./vm.js', async original => {
  const real = await original<typeof import('./vm.js')>();
  const { mockedVmHost } = await import('./wslTestHarness.js');
  return { ...real, createVmHost: mockedVmHost(real) };
});

const target = wslTestTarget();
const enabled = target !== null;
const setting = 'wsl2:0.179.0:1.11.0';
const PROXY_PORT_A = 1081;
const PROXY_PORT_B = 1082;
const GUEST_DIR = '/opt/engine/browser-chain';
const PROXY_SCRIPT = GUEST_DIR + '/synthetic-proxy.py';
const PROXY_CERT = GUEST_DIR + '/site.pem';
const PROXY_KEY = GUEST_DIR + '/site.key';
const PROXY_LOG_A = GUEST_DIR + '/proxy-alpha.log';
const PROXY_LOG_B = GUEST_DIR + '/proxy-beta.log';
const SITE_A = 'http://site-a.example';
const SITE_IP = 'http://198.51.100.10';
const SITE_ISO_ALPHA = 'http://alpha.example/iso';
const SITE_ISO_BETA = 'http://beta.example/iso';
const SITE_SHARED_ISO = 'http://isolation.example/iso-shared';
const BROWSER_PROC_RE = 'chrome|Xvfb|browser-guest|sandbox\\.py';

const CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDEzCCAfugAwIBAgIULy3PHbRTWqolyM5/rlGeBH8G34EwDQYJKoZIhvcNAQEL
BQAwGTEXMBUGA1UEAwwOY29zeWVlLXRlc3QtY2EwHhcNMjYxMjIyMTExMTQwWhcN
MzYxMjE5MTExMTQwWjAZMRcwFQYDVQQDDA5jb3N5ZWUtdGVzdC1jYTCCASIwDQYJ
KoZIhvcNAQEBBQADggEPADCCAQoCggEBANT7OnDmFwdHNaq68HfqrCAVe5XW4xGZ
XzEulLtwS0likVITTr9GbjpM08N5pDIQaQlLks1EqhxHyo2xcQZDI1UiIsYlOgCF
BA4v/TMpmaET5HQI9LBdY6Y01sg8YS0alaYBWyS5VlE/lFI0KtnnXo9K8Q1sC9uV
Qp31cOcdmeab7V9Tyuh9SWQebeswS5wGLQxP6S5dU6i1NTwAcOiFEnqYzaZkYHvt
XuVLtZCgkM/VRIsIg3+tMpd/9ttiOLM3QjY7V51fJWDDA5lzNVu0p6QMYpgVIdZA
iu1DAlYqv4H7U/Ds+acINTYq+IsataElUYCQGMJ+dls0X6subB8zZp0CAwEAAaNT
MFEwHQYDVR0OBBYEFCpEKNt1pkWrQwTCmKl8hnm0y6k6MB8GA1UdIwQYMBaAFCpE
KNt1pkWrQwTCmKl8hnm0y6k6MA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQEL
BQADggEBAHqLXy4cmmveqJpPVJdruK0a25XQFOyVH9ZeJH3qsY3/f7HPIQFbkSxJ
+Qr5ldRz0j6PszyvEKydGagOomZJxsGjdxNMHPFT25hjXMysLorblpFXUZowxsVw
A72sk0bx8wIeqxkUya62XoIKdfZB73aGXvD+jfSrgLYY5FuzfVCyGqCA5BJMQX2Z
egH0vGbZZj542zUvaQ7+ltuWtDVN0qYkBFziq3RMT3EmDiRETuLfkdQ0bM4brvTn
LVVd5pM9NHMGLVg1o3KmTsbphDrdACDva70HqxgZzajiqnzOdqb0HkmAwd5pvOC6
2YHHJUWtp0kFY4HQJPdBiFh9KKEdkFQ=
-----END CERTIFICATE-----`;

const SITE_PEM = `-----BEGIN CERTIFICATE-----
MIIDVDCCAjygAwIBAgIUeyxssGdH+asm2ht/0zr7JZf4tJMwDQYJKoZIhvcNAQEL
BQAwGTEXMBUGA1UEAwwOY29zeWVlLXRlc3QtY2EwHhcNMjYxMjIyMTExMTQwWhcN
MzYxMjE5MTExMTQwWjAdMRswGQYDVQQDDBJ3d3cuY2xvdWRmbGFyZS5jb20wggEi
MA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDolVYj6vpk/Psd3250nBNIOyJ/
IBp1K4Hw5c0LL8VHenBjJYn0YGuAEM38sUAkxDDPwt7LBJoPSdopyw4Ldx+uVL2T
snQHTOjKs113YtqGeUUPt/wr9J/JJJTKxIwNI7nxKeu343n+J6FRKGJuKLCYX3v3
ge2xO8pZp4sX7VZHlPMRnd1v+zjP6qmVz0d/x1JTEEKUX9Z3T0EjvujiT1jHp404
VVnRYriUEWqJVFQBhcrQXRdfBMXuvuiUgVudKXtblJKPCv+Gra/zMcmILAYnqRd1
IoHR/ojCKJENExoyKYtlzW/YIvjit4PsEAuSepkx59dcZOQei88T7zvReBqLAgMB
AAGjgY8wgYwwHQYDVR0RBBYwFIISd3d3LmNsb3VkZmxhcmUuY29tMAkGA1UdEwQC
MAAwCwYDVR0PBAQDAgWgMBMGA1UdJQQMMAoGCCsGAQUFBwMBMB0GA1UdDgQWBBR6
1f4yB8kRXW/nDjWcQxr9u06QOTAfBgNVHSMEGDAWgBQqRCjbdaZFq0MEwpipfIZ5
tMupOjANBgkqhkiG9w0BAQsFAAOCAQEAkL32n2zk7vg6UuJnYdJnXM47Ojowr6l9
itnaUsvLG/vH2KU+qrsaQnsUp2aoDnCEElJ1+3KLVjIfyn288aHCmdpjk6v/+d5u
XnJb3zJTxhmdzpK39HLDCxcfG0mZMX9yXREuFjNZZq/RAGt72MtGQC+2Mzomc/a4
JjfGm4oV24h47yeKBKI2Nudoyu+niW/QntgL489Z+BeX4yFYASn6l8HTICrd2f9K
CEmeUneIs7uBoYcOaYR8iKYSoEUyAT1N5ytUaEGy7QwndI0+VZixDZg/WA8DCy+x
fClp4hv6quij0TfSa72WmniR5EbmMDFZ5g0lQQP7TV+E872ElmW77Q==
-----END CERTIFICATE-----`;

const SITE_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDolVYj6vpk/Psd
3250nBNIOyJ/IBp1K4Hw5c0LL8VHenBjJYn0YGuAEM38sUAkxDDPwt7LBJoPSdop
yw4Ldx+uVL2TsnQHTOjKs113YtqGeUUPt/wr9J/JJJTKxIwNI7nxKeu343n+J6FR
KGJuKLCYX3v3ge2xO8pZp4sX7VZHlPMRnd1v+zjP6qmVz0d/x1JTEEKUX9Z3T0Ej
vujiT1jHp404VVnRYriUEWqJVFQBhcrQXRdfBMXuvuiUgVudKXtblJKPCv+Gra/z
McmILAYnqRd1IoHR/ojCKJENExoyKYtlzW/YIvjit4PsEAuSepkx59dcZOQei88T
7zvReBqLAgMBAAECggEAGO7sIBzwS46PQRbobsR4kLVo2lClECCM5Tf4G5Xlw+bi
piOqaVyYyaQuNkOuM617P2/i6x1gLU6704p6w/c47zsTDlgCy5w5bIQpUJjJV8HS
XyqtyZcyNfb0+H504R0OXEXOiOpwSTMTE8c3iMWrQM/OU1dGFZ+U7rg2V2dQaOCL
h2abwLrXeCMf2wKFJJTfztLVO7Zzk3f2rZF3DBFQ3KVJIMpykm6A1v30a9+U+Ndt
rDXOsGI6kMEAnPUlmxs1iFQqKV4Y3hKFmQXz8xXdBuiGSKse1IaXk5NTC7OY+arL
azDf1mMVpfU8+eati5OwMx0mprVb8P/aLMG4MkK1WQKBgQD+qZcQNVQMg+5TsqcL
mIgoDLdl06X9lGMheTTAExOtS++NlYdyfAF6jhj3w+3J/Ryv6ff+cOpJgQJp30qp
owoloU6h6U/JNjw56szjA7Itr7Zfw/eIoJRDLZmP5gX1FMLYFC7X8D92N8yzoTpi
ZRbub1PxH5gGS9JXyQXirk2+ZwKBgQDpzg9DBTBwb7KJenhCDr6lmoHdbN6mqnXj
x4n6pc1c7Ls5uioNx6JMVmVxbd1YHlC+8a9vKMiTX3sG8C3FjyjrRe0WNSEF5PMY
NbcCDQoioLnqhycIN+K7RLPhmLCLQKg2aRZBEKEIzk1w6tVjt6/IGYenFW9Uyq3i
cjtVwvLkPQKBgQCBlUItGTW/eJKZPFsL533BA1d/FQdt1UfsDITvB8YHdJBc9y2I
79jAx/WkfapOEeG7Ec8DRemxpVfZD6oqT7AmHcKpWNMki9hxkCzZh1PvM24VpN4c
Q7mtxVJSirWVVA8hbIO5laJ1QUeEUBIpZ08X3MZV98Gf0o0h5kR8aD1fGQKBgF/p
tV8UEOP/HmnBgPXwYItFEANK9ye+A/C2WccmH1IAl2m+EiRnAhB43NKkdEoC3bMH
KKXcQDQc1jZpbw19hhbGL9WNZAer/YGv/2xq9v5vmvU4Dm4TpwKV04k3fy0REDCJ
+aQlczpOj3xECdgHcagPuRN0+p/5KU4c+HRdLhEtAoGBAOmUT8tG8qKA/Gx74Kmu
zDLM0UO8uMkVuYHfCy1mFjJJBtW54oE84eCxt7fl5iYlj0tkjZeleOGNhjTNmqwy
qytM7JhFAEBSoOfqL3usEVIN5YuC0YQHFXyHzJ7upCz5D71I5ziwOx3YYg5hWfF2
IN9X62qcwAZe+Bl3BmYLRwJC
-----END PRIVATE KEY-----`;

const SYNTH_PROXY_PY = String.raw`
import socket, ssl, struct, sys, threading

port = int(sys.argv[1])
log_path = sys.argv[2]
tag = sys.argv[3]
seed = sys.argv[4]
cert = sys.argv[5]
key = sys.argv[6]
lock = threading.Lock()

def log(line):
    with lock:
        with open(log_path, 'a') as f:
            f.write(line + '\n')

def recvn(c, n):
    b = b''
    while len(b) < n:
        d = c.recv(n - len(b))
        if not d:
            raise OSError('eof')
        b += d
    return b

def read_head(c):
    data = b''
    while b'\r\n\r\n' not in data and len(data) < 131072:
        d = c.recv(4096)
        if not d:
            break
        data += d
    head = data.split(b'\r\n\r\n', 1)[0].decode('latin1', 'replace')
    lines = head.split('\r\n')
    first = lines[0].split(' ')
    method = first[0] if len(first) > 0 else ''
    target = first[1] if len(first) > 1 else '/'
    headers = {}
    for line in lines[1:]:
        if ':' in line:
            k, v = line.split(':', 1)
            headers[k.strip().lower()] = v.strip()
    return method, target, headers

def page(target):
    if target.startswith('/iso'):
        return f"""<!doctype html><html><body><script>
var k = 'isolation-value';
var prev = localStorage.getItem(k);
if (prev === null) localStorage.setItem(k, {seed!r});
fetch('/event?type=iso&stored=' + encodeURIComponent(prev === null ? '' : prev) + '&seeded=' + encodeURIComponent({seed!r}) + '&now=' + encodeURIComponent(localStorage.getItem(k)));
</script></body></html>"""
    return """<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
<button id="btn" style="position:fixed;left:50px;top:50px;width:300px;height:100px" onclick="fetch('/event?type=click')">click</button>
<input id="box" style="position:fixed;left:50px;top:200px;width:400px;height:60px" oninput="fetch('/event?type=input&value='+encodeURIComponent(this.value))">
<script>fetch('/event?type=load&path='+encodeURIComponent(location.pathname));</script>
</body></html>"""

def send_http(c, status, body, ctype):
    head = (
        'HTTP/1.1 ' + status + '\r\n'
        + 'Content-Type: ' + ctype + '\r\n'
        + 'Content-Length: ' + str(len(body)) + '\r\n'
        + 'Cache-Control: no-store\r\n'
        + 'Connection: close\r\n\r\n'
    ).encode()
    c.sendall(head + body)

def handle_http(c):
    method, target, headers = read_head(c)
    host = headers.get('host', '')
    log(f'{tag}|http|{host}|{method}|{target}')
    if target.startswith('/event'):
        send_http(c, '200 OK', b'{"ok":true}', 'application/json')
    elif target.endswith('/favicon.ico'):
        send_http(c, '404 Not Found', b'', 'text/plain')
    else:
        send_http(c, '200 OK', page(target).encode(), 'text/html; charset=utf-8')

def handle_tls(c, host, tport):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, key)
    tls = ctx.wrap_socket(c, server_side=True)
    try:
        method, target, headers = read_head(tls)
        log(f'{tag}|https|{host}:{tport}|{method}|{target}')
        body = b'ip=198.51.100.10\nloc=ZZ\n'
        head = (
            'HTTP/1.1 200 OK\r\n'
            'Content-Type: text/plain\r\n'
            'Content-Length: ' + str(len(body)) + '\r\n'
            'Cache-Control: no-store\r\n'
            'Connection: close\r\n\r\n'
        ).encode()
        tls.sendall(head + body)
    finally:
        try:
            tls.close()
        except Exception:
            pass

def handle(c):
    try:
        c.settimeout(20)
        ver, n = recvn(c, 2)
        if ver != 5:
            return
        recvn(c, n)
        c.sendall(b'\x05\x00')
        ver, cmd, rsv, atyp = recvn(c, 4)
        if ver != 5 or cmd != 1:
            return
        if atyp == 1:
            host = socket.inet_ntoa(recvn(c, 4))
        elif atyp == 3:
            ln = recvn(c, 1)[0]
            host = recvn(c, ln).decode()
        elif atyp == 4:
            host = socket.inet_ntop(socket.AF_INET6, recvn(c, 16))
        else:
            return
        tport = struct.unpack('!H', recvn(c, 2))[0]
        log(f'{tag}|socks|{host}:{tport}')
        c.sendall(b'\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00')
        if tport == 443:
            handle_tls(c, host, tport)
        else:
            handle_http(c)
    except Exception:
        pass
    finally:
        try:
            c.close()
        except Exception:
            pass

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(('127.0.0.1', port))
srv.listen(128)
while True:
    c, _ = srv.accept()
    threading.Thread(target=handle, args=(c,), daemon=True).start()
`;

interface World {
  root: string;
  dirs: ReturnType<typeof setupEnv>;
  stateFile: string;
  srv: RunningServer;
  base: string;
  caller: string;
  callerToken: symbol;
  vm: any;
  proxies: { a?: any; b?: any };
  profiles: { op: string; isoA: string; isoB: string; restart: string };
  accounts: { a: string; b: string };
}

const roots: string[] = [];
let shared: World | undefined;

function safeRemoveRoot(root: string) {
  if (!path.basename(root).startsWith('cosyee-')) throw new Error('拒绝清理非测试临时目录');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function wrapperPath(dirs: ReturnType<typeof setupEnv>): string {
  return path.join(dirs.home, 'claude-plugin', 'bin', 'cosyee-browser.mjs');
}

function wrapperEnv(dirs: ReturnType<typeof setupEnv>, caller: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, COSYEE_BROWSER_CALLER: caller };
  delete env.COSYEE_API_URL;
  delete env.COSYEE_AGENT_TOKEN;
  delete env.COSYEE_AGENT_API_FILE;
  return env;
}

function spawnWrapper(dirs: ReturnType<typeof setupEnv>, caller: string, args: string[], timeoutMs = 60_000) {
  expect(fs.existsSync(wrapperPath(dirs))).toBe(true);
  const child = spawn(process.execPath, [wrapperPath(dirs), ...args], {
    env: wrapperEnv(dirs, caller), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', d => { stdout += d; });
  child.stderr?.on('data', d => { stderr += d; });
  const done = new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error('浏览器包装命令超时: ' + args.join(' ')));
    }, timeoutMs);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
  });
  return { child, done };
}

async function runWrapper(dirs: ReturnType<typeof setupEnv>, caller: string, args: string[], timeoutMs = 60_000) {
  return spawnWrapper(dirs, caller, args, timeoutMs).done;
}

function wrapperJson(res: { stdout: string }): any {
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  return JSON.parse(lines[lines.length - 1]!);
}

function hostChromeCommandLines(needle: string): string[] {
  if (process.platform !== 'win32') return [];
  const shell = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const quoted = needle.replace(/'/g, "''");
  const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${quoted}') } | ForEach-Object { $_.CommandLine }`;
  const out = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true,
  });
  return out.split(/\r?\n/).filter(Boolean);
}

async function guestProcesses(vm: any): Promise<string> {
  const r = await vm.exec(['/bin/bash', '-ec',
    `ps -eo pid,args | grep -E '${BROWSER_PROC_RE}' | grep -v grep || true`]);
  expect(r.code).toBe(0);
  return r.stdout.trim();
}

async function putGuestFile(vm: any, guestPath: string, content: string, mode: string) {
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const r = await vm.exec(['/bin/bash', '-ec',
    `mkdir -p '${GUEST_DIR}' && printf '%s' '${b64}' | base64 -d > '${guestPath}' && chmod ${mode} '${guestPath}'`]);
  expect(r.code).toBe(0);
}

async function proxyLog(vm: any, tag: 'alpha' | 'beta'): Promise<string> {
  const file = tag === 'alpha' ? PROXY_LOG_A : PROXY_LOG_B;
  const r = await vm.exec(['/bin/bash', '-ec', `cat '${file}' 2>/dev/null || true`]);
  return r.stdout;
}

async function clearProxyLog(vm: any, tag: 'alpha' | 'beta') {
  const file = tag === 'alpha' ? PROXY_LOG_A : PROXY_LOG_B;
  const r = await vm.exec(['/bin/bash', '-ec', `: > '${file}'`]);
  expect(r.code).toBe(0);
}

function portOpenScript(port: number): string {
  return `import socket; s=socket.create_connection(('127.0.0.1',${port}),0.4); s.close()`;
}

async function waitPort(vm: any, port: number, open = true) {
  await waitFor(async () => {
    const r = await vm.exec(['/usr/bin/python3', '-I', '-c', portOpenScript(port)]);
    expect([0, 1]).toContain(r.code);
    return open ? r.code === 0 : r.code !== 0;
  }, 20_000, `synthetic proxy port ${port} ${open ? 'open' : 'closed'}`);
}

function spawnProxy(vm: any, tag: 'alpha' | 'beta', seed: string, port: number) {
  const logFile = tag === 'alpha' ? PROXY_LOG_A : PROXY_LOG_B;
  const proc = vm.spawn(['/usr/bin/python3', '-I', '-u', PROXY_SCRIPT, String(port), logFile,
    tag, seed, PROXY_CERT, PROXY_KEY]);
  proc.child.stdout?.resume();
  proc.child.stderr?.resume();
  return proc;
}

async function stopProxy(vm: any, proc: any, port: number) {
  await proc.stop({ graceMs: 500 });
  await waitPort(vm, port, false);
}

async function startProxies(world: World) {
  world.proxies.a = spawnProxy(world.vm, 'alpha', 'alpha', PROXY_PORT_A);
  world.proxies.b = spawnProxy(world.vm, 'beta', 'beta', PROXY_PORT_B);
  await waitPort(world.vm, PROXY_PORT_A, true);
  await waitPort(world.vm, PROXY_PORT_B, true);
}

async function prepareGuest(vm: any) {
  await putGuestFile(vm, PROXY_SCRIPT, SYNTH_PROXY_PY, '755');
  await putGuestFile(vm, PROXY_CERT, SITE_PEM + '\n', '644');
  await putGuestFile(vm, PROXY_KEY, SITE_KEY + '\n', '600');
  await putGuestFile(vm, '/usr/local/share/ca-certificates/cosyee-test-ca.crt', CA_PEM + '\n', '644');
  const update = await vm.exec(['/usr/sbin/update-ca-certificates']);
  expect(update.code, `${update.stdout}\n${update.stderr}`).toBe(0);
  await clearProxyLog(vm, 'alpha');
  await clearProxyLog(vm, 'beta');
}

async function applyTopology(base: string, changes: unknown[], version = 0) {
  const preview = await postJson(base + routes.preview, { version, changes });
  expect(preview.status).toBe(200);
  const applied = await postJson(base + routes.apply, { version, changes, token: preview.body.token });
  expect(applied.status).toBe(200);
  return applied.body;
}

async function stopProfile(world: World, id: string) {
  const r = await postJson(world.base + `/api/browser/profiles/${id}/stop`, {});
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ ok: true });
}

async function openViaWrapper(world: World, profileId: string, url: string, timeoutMs = 120_000) {
  const res = await runWrapper(world.dirs, world.caller, ['--profile', profileId, 'open', url], timeoutMs);
  expect(res.code).toBe(0);
  return { res, body: wrapperJson(res) as { targetId: string; url?: string } };
}

async function waitProxyText(world: World, tag: 'alpha' | 'beta', needle: string, ms = 30_000) {
  await waitFor(async () => (await proxyLog(world.vm, tag)).includes(needle), ms, `proxy ${tag} ${needle}`);
}

async function testNode(base: string, nodeId: string) {
  let tested = false;
  for (let attempt = 0; attempt < 4 && !tested; attempt++) {
    const r = await postJson(base + routes.test, { nodeId });
    if (r.status === 200 && r.body?.state === 'ok' && r.body?.exit?.ip === '198.51.100.10') tested = true;
    else await new Promise(resolve => setTimeout(resolve, 500));
  }
  expect(tested).toBe(true);
}

async function createSharedWorld(): Promise<World> {
  const config = target!;
  box.name = config.name;
  box.disk = config.disk;
  expect(registeredBasePath(config.name)).toBe('');
  expect(fs.existsSync(config.disk)).toBe(false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-browser-chain-'));
  roots.push(root);
  const dirs = setupEnv(root, { COSYEE_ENGINE_V2: setting });
  const stateFile = path.join(dirs.home, 'state.json');
  const srv = await startServer({ port: 0, webDist: null, stateFile });
  srv.workspaces.add(dirs.project);
  const base = `http://127.0.0.1:${srv.port}`;
  const world: World = {
    root, dirs, stateFile, srv, base, caller: '', callerToken: Symbol('caller'), vm: null,
    proxies: {}, profiles: { op: '', isoA: '', isoB: '', restart: '' }, accounts: { a: '', b: '' },
  };
  try {
    world.accounts.a = await createCodexAccount(srv, 'chain-alpha', 'sk-fake-chain-alpha');
    world.accounts.b = await createCodexAccount(srv, 'chain-beta', 'sk-fake-chain-beta');
    for (const [key, name] of [['op', 'ops'], ['isoA', 'iso-a'], ['isoB', 'iso-b'], ['restart', 'restart']] as const) {
      const r = await postJson(base + '/api/browser/profiles', { name });
      expect(r.status).toBe(200);
      world.profiles[key] = r.body.id as string;
    }
    copyCachedAssets(config.disk);
    const install = await postJson(base + routes.vm, { action: 'install' });
    expect(install.status).toBe(200);
    expect(install.body.state).toBe('running');
    world.vm = box.currentVm;
    await prepareGuest(world.vm);
    await startProxies(world);
    await applyTopology(base, [
      { op: 'node.add', id: 'node-a', uri: `socks5://127.0.0.1:${PROXY_PORT_A}` },
      { op: 'node.add', id: 'node-b', uri: `socks5://127.0.0.1:${PROXY_PORT_B}` },
      { op: 'namespace.create', id: 'ns-a', name: 'alpha-exit', nodeId: 'node-a' },
      { op: 'namespace.create', id: 'ns-b', name: 'beta-exit', nodeId: 'node-b' },
      { op: 'bind', member: { kind: 'account', type: 'codex', accountId: world.accounts.a }, namespaceId: 'ns-a' },
      { op: 'bind', member: { kind: 'account', type: 'codex', accountId: world.accounts.b }, namespaceId: 'ns-b' },
      { op: 'bind', member: { kind: 'browser', profileId: 'default' }, namespaceId: 'ns-a' },
      { op: 'bind', member: { kind: 'browser', profileId: world.profiles.op }, namespaceId: 'ns-a' },
      { op: 'bind', member: { kind: 'browser', profileId: world.profiles.isoA }, namespaceId: 'ns-a' },
      { op: 'bind', member: { kind: 'browser', profileId: world.profiles.isoB }, namespaceId: 'ns-b' },
      { op: 'bind', member: { kind: 'browser', profileId: world.profiles.restart }, namespaceId: 'ns-a' },
    ]);
    await testNode(base, 'node-a');
    await testNode(base, 'node-b');
    const sessionId = 'cosyee-browser-chain-session';
    world.caller = sessionCallerOf(sessionId);
    world.callerToken = registerBrowserCaller({
      caller: world.caller, kind: 'session', sessionId, label: '浏览器整链测试会话',
    });
    return world;
  } catch (error) {
    try { await srv.stop(); } catch { /* ignore */ }
    try { if (registeredBasePath(config.name)) cleanupTestVm(config); } catch { /* ignore */ }
    safeRemoveRoot(root);
    throw error;
  }
}

async function getSharedWorld(): Promise<World> {
  if (!shared) shared = await createSharedWorld();
  return shared;
}

async function markerStats(vm: any, paths: string[]): Promise<string> {
  const r = await vm.exec(['/bin/bash', '-ec',
    `for f in ${paths.map(p => `'${p}'`).join(' ')}; do test -e "$f" && stat -c '%n %y %s' "$f" || echo "$f missing"; done`]);
  expect(r.code).toBe(0);
  return r.stdout.trim();
}

function countOf(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

afterAll(async () => {
  if (!enabled) return;
  if (shared) {
    try { unregisterBrowserCaller(shared.caller, shared.callerToken); } catch { /* ignore */ }
    try { await shared.srv?.stop(); } catch { /* ignore */ }
    shared = undefined;
  }
  try { vi.restoreAllMocks(); vi.unstubAllEnvs(); } catch { /* ignore */ }
  try { if (target) cleanupTestVm(target); } catch { /* ignore */ }
  for (const root of roots.splice(0)) {
    try { safeRemoveRoot(root); } catch { /* ignore */ }
  }
  resetWslVmBox();
});

it.runIf(enabled)('1. 未绑定出口或虚拟机不可用时从产品入口明确拒绝且不启动本机浏览器', async () => {
  const config = target!;
  box.name = config.name;
  box.disk = config.disk;
  box.failEnsure = '';
  expect(registeredBasePath(config.name)).toBe('');
  expect(fs.existsSync(config.disk)).toBe(false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-browser-chain-reject-'));
  roots.push(root);
  const dirs = setupEnv(root, { COSYEE_ENGINE_V2: setting });
  const srv = await startServer({ port: 0, webDist: null, stateFile: path.join(dirs.home, 'state.json') });
  srv.workspaces.add(dirs.project);
  const base = `http://127.0.0.1:${srv.port}`;
  const sessionId = 'cosyee-browser-chain-reject-session';
  const caller = sessionCallerOf(sessionId);
  const token = registerBrowserCaller({ caller, kind: 'session', sessionId, label: '未绑定拒绝测试会话' });
  try {
    const status = await jsonFetch(base + '/api/browser');
    expect(status.status).toBe(200);
    expect(status.body.profiles.find((p: any) => p.id === 'default')).toMatchObject({ running: false });
    const unbound = await runWrapper(dirs, caller,
      ['--profile', 'default', 'open', `${SITE_A}/unbound`], 60_000);
    expect(unbound.code).toBe(22);
    expect(unbound.stderr).toMatch(/请先绑定账号网络|虚拟机浏览器没有可用出口/);
    expect(box.ensureCalls).toBe(0);
    expect(fs.existsSync(config.disk)).toBe(false);
    expect(registeredBasePath(config.name)).toBe('');
    expect(hostChromeCommandLines(path.join(dirs.home, 'browser'))).toEqual([]);

    await applyTopology(base, [
      { op: 'node.add', id: 'node-a', uri: `socks5://127.0.0.1:${PROXY_PORT_A}` },
      { op: 'namespace.create', id: 'ns-a', name: 'alpha-exit', nodeId: 'node-a' },
      { op: 'bind', member: { kind: 'browser', profileId: 'default' }, namespaceId: 'ns-a' },
    ]);
    box.failEnsure = '虚拟机不可用';
    const unavailable = await runWrapper(dirs, caller,
      ['--profile', 'default', 'open', `${SITE_A}/unavailable`], 60_000);
    expect(unavailable.code).toBe(22);
    expect(unavailable.stderr).toMatch(/隔离浏览器服务暂不可用|虚拟机/);
    expect(box.ensureCalls).toBe(1);
    expect(fs.existsSync(config.disk)).toBe(false);
    expect(hostChromeCommandLines(path.join(dirs.home, 'browser'))).toEqual([]);
  } finally {
    box.failEnsure = '';
    unregisterBrowserCaller(caller, token);
    try { await srv.stop(); } catch { /* ignore */ }
    safeRemoveRoot(root);
  }
}, 180_000);

it.runIf(enabled)('2. 绑定出口后经产品入口首次打开自动安装 Chrome、打开合成页面并可见进度', async () => {
  const world = await getSharedWorld();
  const vm = world.vm;
  const profile = 'default';
  const ws = connectWebSocket(`ws://127.0.0.1:${world.srv.port}/api/browser/stream?profile=${profile}&view=full`);
  try {
    const before = await vm.exec(['/bin/bash', '-ec',
      `test -e /opt/engine/browser-version && echo marker || true; test -x /opt/google/chrome/chrome && echo chrome || true`]);
    expect(before.stdout.trim()).toBe('');
    await clearProxyLog(vm, 'alpha');
    await ws.open();
    await waitFor(() => ws.frames.some(f => f?.type === 'cosyee_state' && typeof f.progress === 'string'),
      15_000, 'browser stream progress');
    const pending = spawnWrapper(world.dirs, world.caller,
      ['--profile', profile, 'open', `${SITE_A}/act`], 900_000);
    const res = await pending.done;
    expect(res.code, `stdout=${res.stdout}\nstderr=${res.stderr}`).toBe(0);
    const body = wrapperJson(res);
    expect(body.targetId).toBeTruthy();
    const progressFrames = ws.frames.filter(f => f?.type === 'cosyee_state' && typeof f.progress === 'string');
    const progressTexts = progressFrames.map(f => String(f.progress));
    expect(progressTexts.length).toBeGreaterThan(1);
    expect(new Set(progressTexts).size).toBeGreaterThan(1);
    expect(progressTexts.some(text => text.includes('正在检查账号出口并准备虚拟机浏览器'))).toBe(true);
    expect(progressTexts.some(text => text.includes('正在检查虚拟机浏览器'))).toBe(true);

    const installed = await vm.exec(['/bin/bash', '-ec',
      `test -x /opt/google/chrome/chrome && cat /opt/engine/browser-version && printf '\\n' && dpkg-query -W -f='\${Status}' google-chrome-stable`]);
    expect(installed.code).toBe(0);
    expect(installed.stdout).toMatch(/^1 \d+\.\d+\.\d+\.\d+/);
    expect(installed.stdout).toContain('install ok installed');
    await waitProxyText(world, 'alpha', `/event?type=load&path=%2Fact`);
    await waitProxyText(world, 'alpha', 'socks|site-a.example:80');
    await waitProxyText(world, 'alpha', 'http|site-a.example|GET|/act');
    const status = await jsonFetch(world.base + '/api/browser');
    expect(status.body.profiles.find((p: any) => p.id === profile)).toMatchObject({ running: true });
    expect(hostChromeCommandLines(path.join(world.dirs.home, 'browser'))).toEqual([]);
  } finally {
    ws.close();
    try { await stopProfile(world, profile); } catch { /* ignore */ }
  }
}, 1_500_000);

it.runIf(enabled)('3. 合成页面点击、输入、截图、页签操作只经绑定代理，停代理后导航失败不直连', async () => {
  const world = await getSharedWorld();
  const vm = world.vm;
  const profile = world.profiles.op;
  try {
    await clearProxyLog(vm, 'alpha');
    const opened = await openViaWrapper(world, profile, `${SITE_A}/act`);
    const first = opened.body.targetId;
    expect(first).toBeTruthy();
    await waitProxyText(world, 'alpha', 'socks|site-a.example:80');
    await waitProxyText(world, 'alpha', `/event?type=load&path=%2Fact`);
    await waitProxyText(world, 'alpha', 'http|site-a.example|GET|/act');

    const shot = path.join(world.root, 'criterion3-shot.jpg');
    const shotRes = await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'screenshot', shot], 60_000);
    expect(shotRes.code).toBe(0);
    expect(fs.existsSync(shot)).toBe(true);
    const image = fs.readFileSync(shot);
    expect(image.length).toBeGreaterThan(1000);
    expect(image[0]).toBe(0xff);
    expect(image[1]).toBe(0xd8);
    expect(image[2]).toBe(0xff);

    const click = await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'click', '150', '80'], 60_000);
    expect(click.code).toBe(0);
    await waitProxyText(world, 'alpha', '/event?type=click');

    const focus = await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'click', '150', '230'], 60_000);
    expect(focus.code).toBe(0);
    const typed = await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'keyboard', 'inserttext', 'cosyee'], 60_000);
    expect(typed.code).toBe(0);
    await waitProxyText(world, 'alpha', '/event?type=input&value=cosyee');

    const nextRes = await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'tab', 'new', `${SITE_A}/newtab`], 60_000);
    expect(nextRes.code).toBe(0);
    const second = wrapperJson(nextRes).targetId as string;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    await waitProxyText(world, 'alpha', `/event?type=load&path=%2Fnewtab`);
    const list = await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'tabs', 'list'], 60_000);
    expect(list.code).toBe(0);
    const tabs = wrapperJson(list);
    expect(tabs.tabs.map((t: any) => t.targetId)).toEqual(expect.arrayContaining([first, second]));

    const switched = await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'tab', first], 60_000);
    expect(switched.code).toBe(0);
    expect(wrapperJson(switched).targetId).toBe(first);
    const list2 = wrapperJson(await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'tabs', 'list'], 60_000));
    expect(list2.tabs.find((t: any) => t.targetId === first)?.active).toBe(true);

    const closed = await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'tab', 'close', second], 60_000);
    expect(closed.code).toBe(0);
    const list3 = wrapperJson(await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'tabs', 'list'], 60_000));
    expect(list3.tabs.map((t: any) => t.targetId)).not.toContain(second);

    await stopProxy(vm, world.proxies.a, PROXY_PORT_A);
    world.proxies.a = undefined;
    const logBefore = await proxyLog(vm, 'alpha');
    const blocked = await runWrapper(world.dirs, world.caller,
      ['--profile', profile, 'open', `${SITE_A}/off`], 60_000);
    expect(blocked.code).toBe(22);
    expect(blocked.stderr).toMatch(/隔离浏览器服务暂不可用|目标站点不可访问|页面网络不可达|没有可用出口/);
    const logAfter = await proxyLog(vm, 'alpha');
    expect(logAfter).toBe(logBefore);
    expect(logAfter).not.toContain('/off');

    world.proxies.a = spawnProxy(vm, 'alpha', 'alpha', PROXY_PORT_A);
    await waitPort(vm, PROXY_PORT_A, true);
  } finally {
    if (!world.proxies.a) {
      try {
        world.proxies.a = spawnProxy(vm, 'alpha', 'alpha', PROXY_PORT_A);
        await waitPort(vm, PROXY_PORT_A, true);
      } catch { /* ignore */ }
    }
    try { await stopProfile(world, profile); } catch { /* ignore */ }
  }
}, 600_000);

it.runIf(enabled)('4. 两个账号与两个浏览器身份绑定不同出口时存储与请求隔离', async () => {
  const world = await getSharedWorld();
  const vm = world.vm;
  const profileA = world.profiles.isoA;
  const profileB = world.profiles.isoB;
  try {
    const view = await jsonFetch(world.base + routes.view);
    expect(view.status).toBe(200);
    expect(view.body.members).toContainEqual(expect.objectContaining({
      member: { kind: 'account', type: 'codex', accountId: world.accounts.a }, namespaceId: 'ns-a',
    }));
    expect(view.body.members).toContainEqual(expect.objectContaining({
      member: { kind: 'account', type: 'codex', accountId: world.accounts.b }, namespaceId: 'ns-b',
    }));
    expect(view.body.members).toContainEqual(expect.objectContaining({
      member: { kind: 'browser', profileId: profileA }, namespaceId: 'ns-a',
    }));
    expect(view.body.members).toContainEqual(expect.objectContaining({
      member: { kind: 'browser', profileId: profileB }, namespaceId: 'ns-b',
    }));

    await clearProxyLog(vm, 'alpha');
    await clearProxyLog(vm, 'beta');
    await openViaWrapper(world, profileA, SITE_ISO_ALPHA);
    await waitProxyText(world, 'alpha', 'socks|alpha.example:80');
    await waitProxyText(world, 'alpha', 'http|alpha.example|GET|/iso');
    await waitProxyText(world, 'alpha', 'http|alpha.example|GET|/event?type=iso&stored=&seeded=alpha&now=alpha');
    await openViaWrapper(world, profileB, SITE_ISO_BETA);
    await waitProxyText(world, 'beta', 'socks|beta.example:80');
    await waitProxyText(world, 'beta', 'http|beta.example|GET|/iso');
    await waitProxyText(world, 'beta', 'http|beta.example|GET|/event?type=iso&stored=&seeded=beta&now=beta');

    await openViaWrapper(world, profileA, SITE_ISO_ALPHA);
    await waitProxyText(world, 'alpha', 'http|alpha.example|GET|/event?type=iso&stored=alpha&seeded=alpha&now=alpha');
    await openViaWrapper(world, profileB, SITE_ISO_BETA);
    await waitProxyText(world, 'beta', 'http|beta.example|GET|/event?type=iso&stored=beta&seeded=beta&now=beta');

    await openViaWrapper(world, profileA, SITE_SHARED_ISO);
    await waitProxyText(world, 'alpha', 'http|isolation.example|GET|/event?type=iso&stored=&seeded=alpha&now=alpha');
    await openViaWrapper(world, profileB, SITE_SHARED_ISO);
    await waitProxyText(world, 'beta', 'http|isolation.example|GET|/event?type=iso&stored=&seeded=beta&now=beta');
    await openViaWrapper(world, profileA, SITE_SHARED_ISO);
    await waitProxyText(world, 'alpha', 'http|isolation.example|GET|/event?type=iso&stored=alpha&seeded=alpha&now=alpha');
    await openViaWrapper(world, profileB, SITE_SHARED_ISO);
    await waitProxyText(world, 'beta', 'http|isolation.example|GET|/event?type=iso&stored=beta&seeded=beta&now=beta');

    const logA = await proxyLog(vm, 'alpha');
    const logB = await proxyLog(vm, 'beta');
    expect(logA.trim().split('\n').every(line => line.startsWith('alpha|'))).toBe(true);
    expect(logB.trim().split('\n').every(line => line.startsWith('beta|'))).toBe(true);
    expect(logA).not.toContain('beta.example');
    expect(logB).not.toContain('alpha.example');
    expect(logA).not.toContain('seeded=beta');
    expect(logA).not.toContain('stored=beta');
    expect(logB).not.toContain('seeded=alpha');
    expect(logB).not.toContain('stored=alpha');

    const alphaBefore = countOf(logA, 'http|alpha.example|GET|/event?type=iso&stored=alpha&seeded=alpha&now=alpha');
    const logBBefore = await proxyLog(vm, 'beta');
    await stopProxy(vm, world.proxies.b, PROXY_PORT_B);
    world.proxies.b = undefined;
    const blockedB = await runWrapper(world.dirs, world.caller,
      ['--profile', profileB, 'open', `${SITE_ISO_BETA}?blocked`], 60_000);
    expect(blockedB.code).toBe(22);
    expect(blockedB.stderr).toMatch(/隔离浏览器服务暂不可用|目标站点不可访问|页面网络不可达|没有可用出口/);
    expect(await proxyLog(vm, 'beta')).toBe(logBBefore);
    await openViaWrapper(world, profileA, SITE_ISO_ALPHA);
    await waitFor(async () => countOf(await proxyLog(vm, 'alpha'),
      'http|alpha.example|GET|/event?type=iso&stored=alpha&seeded=alpha&now=alpha') > alphaBefore,
    30_000, 'alpha still reaches its proxy');
    world.proxies.b = spawnProxy(vm, 'beta', 'beta', PROXY_PORT_B);
    await waitPort(vm, PROXY_PORT_B, true);
  } finally {
    if (!world.proxies.b) {
      try {
        world.proxies.b = spawnProxy(vm, 'beta', 'beta', PROXY_PORT_B);
        await waitPort(vm, PROXY_PORT_B, true);
      } catch { /* ignore */ }
    }
    try { await stopProfile(world, profileA); } catch { /* ignore */ }
    try { await stopProfile(world, profileB); } catch { /* ignore */ }
  }
}, 600_000);

it.runIf(enabled)('5. 停止浏览器与停服后无残留进程，重启服务不重装 Chrome 且可再次打开', async () => {
  const world = await getSharedWorld();
  let vm = world.vm;
  const profile = world.profiles.restart;
  const inspected = [
    '/opt/engine/browser-version', '/opt/google/chrome/chrome', '/var/log/apt/history.log',
  ];
  try {
    await clearProxyLog(vm, 'alpha');
    await openViaWrapper(world, profile, `${SITE_IP}/restart-page`);
    await waitProxyText(world, 'alpha', 'http|198.51.100.10|GET|/restart-page');
    expect(await guestProcesses(vm)).not.toBe('');

    await stopProfile(world, profile);
    await waitFor(async () => (await guestProcesses(vm)) === '', 20_000, 'browser processes cleared after profile stop');
    const netns = await vm.exec(['/bin/bash', '-ec',
      `ls /run/netns 2>/dev/null | grep -c '^browser-' || true`]);
    expect(netns.stdout.trim()).toBe('0');

    const beforeRestart = await markerStats(vm, inspected);
    const ensureBefore = box.ensureCalls;
    const execsBefore = box.execs.length;
    const progressBefore = box.progress.length;

    await world.srv.stop();
    world.srv = undefined as unknown as RunningServer;
    expect(runningDistros()).not.toContain(box.name);
    world.srv = await startServer({ port: 0, webDist: null, stateFile: world.stateFile });
    world.srv.workspaces.add(world.dirs.project);
    world.base = `http://127.0.0.1:${world.srv.port}`;
    expect(box.ensureCalls).toBe(ensureBefore);
    const view = await jsonFetch(world.base + routes.view);
    expect(['stopped', 'missing']).toContain(view.body.vm.state);
    const start = await postJson(world.base + routes.vm, { action: 'start' });
    expect(start.status).toBe(200);
    expect(start.body.state).toBe('running');
    expect(box.ensureCalls).toBe(ensureBefore + 1);
    vm = world.vm = box.currentVm;
    await startProxies(world);
    expect(await markerStats(vm, inspected)).toBe(beforeRestart);

    await clearProxyLog(vm, 'alpha');
    await openViaWrapper(world, profile, `${SITE_IP}/after-restart`);
    await waitProxyText(world, 'alpha', 'http|198.51.100.10|GET|/after-restart');
    expect(await guestProcesses(vm)).not.toBe('');
    expect(await markerStats(vm, inspected)).toBe(beforeRestart);
    const newProgress = box.progress.slice(progressBefore).filter(p => p.phase !== 'stop');
    expect(newProgress.some(p => String(p.reason ?? '').includes('下载'))).toBe(false);
    expect(newProgress.every(p => typeof p.progress !== 'number' || p.progress >= 0.5)).toBe(true);
    const newExecs = box.execs.slice(execsBefore).map(e => e.cmd.join(' '));
    expect(newExecs.some(c => /--import|tar -xJf/.test(c))).toBe(false);

    await stopProfile(world, profile);
    await waitFor(async () => (await guestProcesses(vm)) === '', 20_000, 'browser processes cleared after restart stop');
  } finally {
    try { await stopProfile(world, profile); } catch { /* ignore */ }
  }
}, 900_000);

it.runIf(enabled)('6. 同一入口明确拒绝 CDP、文件上传、登录保活与焦点敏感输入且不回退本机', async () => {
  const config = target!;
  box.name = config.name;
  box.disk = config.disk;
  const ensureBefore = box.ensureCalls;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-browser-chain-unsupported-'));
  roots.push(root);
  const dirs = setupEnv(root, { COSYEE_ENGINE_V2: setting });
  const srv = await startServer({ port: 0, webDist: null, stateFile: path.join(dirs.home, 'state.json') });
  srv.workspaces.add(dirs.project);
  const base = `http://127.0.0.1:${srv.port}`;
  const sessionId = 'cosyee-browser-chain-unsupported-session';
  const caller = sessionCallerOf(sessionId);
  const token = registerBrowserCaller({ caller, kind: 'session', sessionId, label: '不支持能力测试会话' });
  const agentHeaders = { 'x-cosyee-agent-token': srv.agentToken };
  try {
    for (const args of [
      ['--profile', 'default', 'who', `${SITE_A}/`],
      ['--profile', 'default', 'sites'],
      ['--profile', 'default', 'upload', '/tmp/not-a-file'],
      ['--profile', 'default', 'connect', 'ws://127.0.0.1:1'],
      ['--profile', 'default', 'tabs', 'view', 'not-a-tab', 'text'],
    ]) {
      const r = await runWrapper(dirs, caller, args, 30_000);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('虚拟机浏览器仅支持');
    }

    const cdp = await jsonFetch(base + `/api/browser/agent/cdp?profile=default&caller=${caller}`, { headers: agentHeaders });
    expect(cdp.status).toBe(422);
    expect(cdp.body.error).toContain('虚拟机浏览器暂不支持此操作');
    const agentTabs = await jsonFetch(base + `/api/browser/agent/tabs?profile=default&caller=${caller}`, { headers: agentHeaders });
    expect(agentTabs.status).toBe(422);
    expect(agentTabs.body.error).toContain('虚拟机浏览器暂不支持此操作');
    for (const action of ['upload', 'cdp', 'focus-text']) {
      const r = await jsonFetch(base + '/api/browser/agent/vm', {
        method: 'POST', headers: { ...agentHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ profile: 'default', caller, action, url: `${SITE_A}/` }),
      });
      expect(r.status).toBe(422);
      expect(r.body.error).toContain('虚拟机浏览器暂不支持此操作');
    }

    const upload = await jsonFetch(base + '/api/browser/file', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'default', name: 'synthetic.txt' }),
    });
    expect(upload.status).toBe(422);
    expect(upload.body.error).toContain('虚拟机浏览器暂不支持此操作');
    for (const [method, route, body] of [
      ['GET', '/api/browser/keep-login', undefined],
      ['POST', '/api/browser/keep-login', {}],
      ['PUT', '/api/browser/keep-login/groups', { groups: [] }],
      ['POST', '/api/browser/focus-text', { text: 'synthetic-secret' }],
      ['GET', '/api/browser/history', undefined],
    ] as const) {
      const init: RequestInit = { method };
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      const r = await jsonFetch(base + route, init);
      expect(r.status).toBe(422);
      expect(r.body.error).toContain('虚拟机浏览器暂不支持此操作');
    }

    expect(box.ensureCalls).toBe(ensureBefore);
    expect(hostChromeCommandLines(path.join(dirs.home, 'browser'))).toEqual([]);
    const status = await jsonFetch(base + '/api/browser');
    expect(status.body.profiles.find((p: any) => p.id === 'default')).toMatchObject({ running: false });
  } finally {
    unregisterBrowserCaller(caller, token);
    try { await srv.stop(); } catch { /* ignore */ }
    safeRemoveRoot(root);
  }
}, 180_000);
