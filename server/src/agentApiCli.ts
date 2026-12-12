// 内置 skill 零依赖 CLI 共用的本机代理 API 寻址与 401/403 令牌刷新重试逻辑：
//   - 脚本内置 agent-api.json 路径，sh 入口另导出 COSYEE_AGENT_API_FILE（由服务端按真实的 cosyeeHome() 算出），避免子代理改写 HOME 后找不到 agent-api.json
//   - CLI 优先读 COSYEE_API_URL / COSYEE_AGENT_TOKEN，缺失时回退读 COSYEE_AGENT_API_FILE → 内置路径 → COSYEE_HOME → os.homedir() → USERPROFILE
//   - 当请求用的是环境变量令牌且返回 401/403（常驻进程跨重启携带旧令牌）时，重读 agent-api.json 并用不同的地址/令牌重试一次
import path from 'node:path';
import { cosyeeHome } from './paths.js';

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** 当前服务端实际写入的 agent-api.json 绝对路径 */
export function defaultAgentApiFile(): string {
  return path.join(cosyeeHome(), 'agent-api.json');
}

/** 包装脚本中导出 COSYEE_AGENT_API_FILE 的一行（为空时返回空串） */
export function agentApiFileExportLine(agentApiFile?: string | null): string {
  return agentApiFile ? `export COSYEE_AGENT_API_FILE=${shq(agentApiFile)}\n` : '';
}

/** 供零依赖 .mjs CLI 嵌入的公共 JS 源码（依赖调用方已 import fs / os / path） */
export function agentApiCliHelperSource(agentApiFile?: string | null): string {
  return String.raw`if (Number(process.versions.node.split('.')[0]) < 18) {
  console.error('需要 Node.js 18 或更高版本');
  process.exit(2);
}
const BAKED_AGENT_API_FILE = ${JSON.stringify(agentApiFile ?? '')};
if (!process.env.COSYEE_AGENT_API_FILE?.trim() && BAKED_AGENT_API_FILE) {
  process.env.COSYEE_AGENT_API_FILE = BAKED_AGENT_API_FILE;
}
function readAgentApiFile() {
  const candidates = [];
  const explicit = (process.env.COSYEE_AGENT_API_FILE || '').trim();
  if (explicit) candidates.push(explicit);
  if (BAKED_AGENT_API_FILE && BAKED_AGENT_API_FILE !== explicit) candidates.push(BAKED_AGENT_API_FILE);
  const dataHome = (process.env.COSYEE_HOME || '').trim();
  if (dataHome) candidates.push(path.join(dataHome, 'agent-api.json'));
  const home = process.env.HOME || os.homedir();
  if (home) candidates.push(path.join(home, '.cosyee', 'agent-api.json'));
  const up = (process.env.USERPROFILE || '').trim();
  if (up && up !== home) candidates.push(path.join(up, '.cosyee', 'agent-api.json'));
  let url = '';
  let token = '';
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const data = JSON.parse(raw);
      if (!url && typeof data?.url === 'string') url = data.url.trim().replace(/\/+$/, '');
      if (!token && typeof data?.token === 'string') token = data.token.trim();
      if (url && token) break;
    } catch {
      // 文件不存在或损坏，尝试下一个位置
    }
  }
  return { apiUrl: url, token };
}

function loadAgentApi() {
  const envUrl = (process.env.COSYEE_API_URL || '').trim().replace(/\/+$/, '');
  const envTok = (process.env.COSYEE_AGENT_TOKEN || '').trim();
  let apiUrl = envUrl;
  let token = envTok;
  if (!apiUrl || !token) {
    const file = readAgentApiFile();
    if (!apiUrl) apiUrl = file.apiUrl;
    if (!token) token = file.token;
  }
  return { apiUrl, token, tokenFromEnv: Boolean(envTok) };
}

function resolveRetryAgentApi(cur) {
  if (!cur || !cur.tokenFromEnv) return null;
  const fresh = readAgentApiFile();
  if (!fresh.apiUrl || !fresh.token) return null;
  if (fresh.apiUrl === cur.apiUrl && fresh.token === cur.token) return null;
  return { apiUrl: fresh.apiUrl, token: fresh.token, tokenFromEnv: false };
}

async function fetchAgentApi(api, pathname, makeInit) {
  let res = await fetch(api.apiUrl + pathname, makeInit(api.token));
  if (res.status === 401 || res.status === 403) {
    const retry = resolveRetryAgentApi(api);
    if (retry) {
      await res.body?.cancel?.().catch(() => {});
      api.apiUrl = retry.apiUrl;
      api.token = retry.token;
      api.tokenFromEnv = false;
      res = await fetch(api.apiUrl + pathname, makeInit(api.token));
    }
  }
  return res;
}`;
}
