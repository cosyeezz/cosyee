// 认出「回答其实是报错」：有的后端把额度用完 / 限流 / 登录失效的提示当成一次正常结束的回答返回。
// 只在这次 prompt 没调用过任何工具时用。宁可漏判也不误判，三个条件都满足才算：
// 回答很短（不是报告）、开头就是报错的写法（只是正文里提到不算）、内容匹配已知的额度 / 限流 / 鉴权 / 模型报错
import { agyModelNotReady } from './parse/agy.js';
import { GENERIC_QUOTA_RE, parseQuotaError } from './quota.js';

const MAX_LENGTH = 600;
const MAX_LINES = 4;

/** 名词短语开头的提示后面必须紧跟结束或标点，免得「额度不足时会…」「Invalid API key handling …」这类正常回答中招 */
const END = String.raw`(?=\s*(?:$|[.。:：!！,，;；·∙•|(（\[{\-—…]))`;

const MODEL_ERR_RE = new RegExp(
  String.raw`^(?:unknown model(?: key)?(?:\s+(?:["'][\w./:-]{1,80}["']|(?=[\w./-]{0,79}\d)[\w./-]{1,80}))?|model[_ ]not[_ ]found|unsupported model|plan model not specified)${END}`,
  'i',
);

const ERROR_START_RE = new RegExp(
  '^(?:' +
    [
      String.raw`api error\b`,
      String.raw`(?:request |provider |upstream |stream )?error\s*[:(]`,
      String.raw`(?:request failed|failed to authenticate)\b`,
      // 只有状态码（或加上标准短语）本身就是开头一句才算：「429 tests pass」「429 Too Many Requests is what …」不算
      String.raw`(?:http\s*)?(?:401|402|403|429)(?:\s+(?:unauthori[sz]ed|payment required|insufficient balance|forbidden|too many requests))?${END}`,
      String.raw`\{\s*"(?:type"\s*:\s*"error"|error")`,
      String.raw`you(?:['’]ve| have)? (?:hit|reached|exceeded|used up) (?:your|the)\b`,
      String.raw`claude(?: ai)? usage limit reached${END}`,
      String.raw`(?:5-hour|five-hour|session|weekly|opus|sonnet)\b[^\n]{0,24}\blimit reached${END}`,
      String.raw`(?:individual|third-party) quota reached${END}`,
      String.raw`(?:usage ?limit (?:reached|exceeded)|usageLimitExceeded|insufficient[_ ]quota|quota (?:has been )?(?:exceeded|exhausted|reached))${END}`,
      // 余额 / 点数不足：标准写法后面常接「to access …」「in your account」，单列出来；「Insufficient balance handling …」不算
      String.raw`(?:your )?credit balance is too low(?: to (?:access|use|make)\b|${END})`,
      String.raw`insufficient (?:account )?(?:balance|credits?|funds)(?: (?:in|on|for) (?:your|the|this) account\b| to (?:complete|process|make|use)\b|${END})`,
      String.raw`(?:rate[_ ]?limit(?: (?:reached|exceeded)|_error|_exceeded| ?error)|too many requests)${END}`,
      String.raw`(?:unauthori[sz]ed|not logged in|authentication(?:_error| (?:failed|error|fails))|(?:invalid (?:x-)?api[-_ ]?key|incorrect api key)(?: provided)?)${END}`,
      String.raw`(?:your )?(?:api key|(?:access|oauth|auth|authentication) token) (?:is |has )?(?:expired|invalid|been revoked|revoked)${END}`,
      String.raw`please (?:run /login|(?:log|sign) ?in (?:again|to continue))`,
      // Antigravity 账号要人工验证时整条回答只有「⚠ Verification Required」
      String.raw`(?:account |identity )?verification required${END}`,
      String.raw`(?:错误|请求失败|调用失败)\s*[:：]`,
      String.raw`(?:认证失败|鉴权失败|未登录|请先登录|登录(?:状态|凭据)?已(?:过期|失效)|(?:账户|账号)?余额不足)${END}`,
      String.raw`(?:[^\n。，]{0,40}账号[^\n。，]{0,40}?)?(?:额度|配额)(?:已用完|已用尽|不足)${END}`,
    ].join('|') +
    ')',
  'i',
);

const RATE_LIMIT_RE = /\b429\b|too many requests|rate[_ ]?limit(?: ?(?:reached|exceeded|error)|_error|_exceeded|ed)/i;

const AUTH_RE =
  /\b(?:401|403)\b[^\n]{0,200}?(?:unauthori[sz]ed|forbidden|authentication|invalid|expired)|^(?:http\s*)?401\b|unauthori[sz]ed|authentication[_ ](?:error|failed|fails)|failed to authenticate|invalid (?:x-)?api[-_ ]?key|incorrect api key|(?:api key|(?:access|oauth|auth|authentication) token) (?:is |has )?(?:expired|invalid|been revoked|revoked)|not logged in|verification required|please (?:run \/login|(?:log|sign) ?in)|认证失败|鉴权失败|未登录|请先登录|登录(?:状态|凭据)?已(?:过期|失效)/i;

/** 回答看起来就是一条额度 / 限流 / 鉴权 / 模型报错 */
export function isErrorReply(backend: string, reply: string, model: string | null, now: number): boolean {
  const text = reply.trim();
  if (!text || text.length >= MAX_LENGTH || text.includes('```')) return false;
  if (text.split('\n').filter((l) => l.trim()).length > MAX_LINES) return false;
  // 去掉开头的警示符号与加粗标记再看开头
  const head = text.replace(/^(?:⚠️?|❌|✖|\*\*)\s*/u, '');
  // 日志后附有解释时不能绕过 agy 的整句判定。
  if (/^failed to construct executor:/i.test(head)) return agyModelNotReady(head);
  if (MODEL_ERR_RE.test(head)) {
    return head.split('\n').slice(1).every(line => !line.trim() || MODEL_ERR_RE.test(line.trim()));
  }
  if (!ERROR_START_RE.test(head)) return false;
  // 各后端专用的额度格式认不出时，标准的额度提示（quota exceeded / insufficient_quota 等）也算
  return parseQuotaError(backend, head, model, now) !== null || GENERIC_QUOTA_RE.test(head) || RATE_LIMIT_RE.test(head) || AUTH_RE.test(head);
}
