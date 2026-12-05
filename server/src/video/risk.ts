// 风控信号识别与 yt-dlp 错误分类（命中风控不重试，直接进入冷却）。

import type { VideoErrorCode } from '@cosyee/shared';
import type { Platform } from './source.js';

export interface RiskInput {
  status?: number;
  body?: string;
  url?: string;
  stderr?: string;
  platform?: Platform;
}

const RISK_URL_RE = /(?:captcha|verify|sec_sdk|baxia|punish|geetest|arkoselabs|challenge)/i;
const RISK_BODY_CAPTCHA_RE = /(?:<title>[^<]*(?:验证码|安全验证|人机验证)|验证码中间页|请完成安全验证|滑动验证|滑块验证|g-recaptcha|h-captcha|cf-turnstile|baxia-dialog|captcha-verify|verify_center|ttwid_verify)/i;
/** 撇号在 Windows 控制台编码下可能变成乱码，只要求中间有 0–4 个非空白字符 */
const YT_BOT_RE = /Sign in to confirm you\S{0,4}re not a bot/i;
const XHS_RISK_RE = /(?:"code"\s*:\s*-?(?:300017|300031)\b|\b(?:300017|300031)\b|安全限制|访问频繁|您的访问存在异常)/;
const DOUYIN_RISK_RE = /(?:验证码中间页|"status_code"\s*:\s*(?:2151|2154|2483|10000)\b|"status_msg"\s*:\s*"[^"]*(?:验证|频繁|异常|限制))/;
const BILI_RISK_RE = /(?:"code"\s*:\s*(?:-352|-412|-799)\b|风控校验失败|请求过于频繁)/;

/** 供 CLI 信封的本地风控分类复用同一批正则（见 cliEnvelope.ts） */
export const RISK_PATTERNS = {
  captchaBody: RISK_BODY_CAPTCHA_RE,
  ytBot: YT_BOT_RE,
  xhs: XHS_RISK_RE,
  douyin: DOUYIN_RISK_RE,
  bili: BILI_RISK_RE,
} as const;

/**
 * URL 只看域名和路径：抖音正常接口的查询参数里就带 `verifyFp=verify_xxx`，
 * 对整条 URL 匹配会把普通请求误判成验证码页
 */
function riskyUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return RISK_URL_RE.test(u.hostname + u.pathname);
  } catch {
    return RISK_URL_RE.test(url.split(/[?#]/)[0]!);
  }
}

/** 判断 yt-dlp stderr 中的 403 是否发生在 CDN 分片/媒体数据下载阶段（不算平台风控） */
function isCdnFragment403(stderr: string): boolean {
  if (!/403/.test(stderr)) return false;
  return /(?:unable to download video data|fragment\s+\d+|retrying fragment|got error:\s*http error 403)/i.test(stderr);
}

/** 识别风控信号；命中返回简短中文原因，未命中返回 null */
export function detectRisk(input: RiskInput): string | null {
  const { status, body, url, stderr, platform } = input;

  if (url && riskyUrl(url)) {
    return '触发验证码或安全验证页面';
  }

  if (status === 429) return 'HTTP 429 请求过于频繁';
  if (status === 412) return 'HTTP 412 触发平台风控拦截';
  if (status === 461) return 'HTTP 461 触发安全限制';
  if (status === 403) return 'HTTP 403 访问被平台拒绝';

  if (stderr) {
    if (YT_BOT_RE.test(stderr)) {
      return 'YouTube 要求验证非机器人';
    }
    if (/HTTP Error 429|Too Many Requests/i.test(stderr)) {
      return '触发平台请求频率限制（HTTP 429）';
    }
    if (/HTTP Error 412/i.test(stderr)) {
      return '触发平台风控拦截（HTTP 412）';
    }
    if (/HTTP Error 403/i.test(stderr) && !isCdnFragment403(stderr)) {
      return '平台拒绝访问（HTTP 403）';
    }
  }

  if (body) {
    if (YT_BOT_RE.test(body)) {
      return 'YouTube 要求验证非机器人';
    }
    if (RISK_BODY_CAPTCHA_RE.test(body)) {
      return '页面要求验证码或滑块验证';
    }
    if ((platform === 'xiaohongshu' || !platform) && XHS_RISK_RE.test(body)) {
      return '小红书触发安全限制或访问频繁';
    }
    if ((platform === 'douyin' || !platform) && DOUYIN_RISK_RE.test(body)) {
      return '抖音触发风控验证';
    }
    if ((platform === 'bilibili' || !platform) && BILI_RISK_RE.test(body)) {
      return 'B站接口触发风控校验';
    }
  }

  return null;
}

export interface ClassifiedError {
  code: VideoErrorCode;
  message: string;
  hint?: string;
}

/** 将 yt-dlp 的 stderr 分类为结构化错误码 */
export function classifyYtdlpError(stderr: string, platform?: Platform): ClassifiedError | null {
  if (!stderr || !stderr.trim()) return null;

  // CDN 分片下载阶段 403 归为网络错误，不触发风控冷却
  if (isCdnFragment403(stderr)) {
    return {
      code: 'NETWORK',
      message: '媒体分片下载失败（CDN 返回 403），请稍后重试',
    };
  }

  const risk = detectRisk({ stderr, platform });
  if (risk) {
    return {
      code: 'SECURITY_BLOCK',
      message: risk,
      hint: '请在内置浏览器手动打开该站点确认正常后再试',
    };
  }

  if (/(?:members[- ]only|join this channel|available to this channel['’]s members|paywall|requires payment|premium|付费|大会员|充电专属)/i.test(stderr)) {
    return {
      code: 'PAID_CONTENT',
      message: '该视频为付费或会员专享内容，不支持绕过',
    };
  }

  if (/(?:sign in to confirm your age|login required|only available for registered users|use --cookies|cookies-from-browser|authentication required|需要登录|请先登录)/i.test(stderr)) {
    return {
      code: 'AUTH_REQUIRED',
      message: '该视频需要登录后才能访问',
      hint: '请在内置浏览器打开对应站点登录账号后再试',
    };
  }

  if (/(?:video unavailable|private video|this video is private|has been removed|been deleted|not available in your country|geo[- ]?restricted|copyright|blocked it|HTTP Error 404|does not exist|视频不存在|已删除|私密)/i.test(stderr)) {
    return {
      code: 'UNAVAILABLE',
      message: '视频不存在、已删除、设为私密或受地区限制',
    };
  }

  if (/(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|timed out|connection reset|connection refused|unable to download webpage|remotedisconnected|proxyerror|ssl:|HTTP Error 5\d\d|giving up after \d+ retries)/i.test(stderr)) {
    return {
      code: 'NETWORK',
      message: '网络连接异常，请检查网络或代理设置',
    };
  }

  return null;
}
