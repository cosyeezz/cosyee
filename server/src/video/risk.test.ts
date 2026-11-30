import { describe, expect, it } from 'vitest';
import { classifyYtdlpError, detectRisk } from './risk.js';

describe('detectRisk', () => {
  it('识别 URL 验证码与 HTTP 状态码风控', () => {
    expect(detectRisk({ url: 'https://www.xiaohongshu.com/website-login/captcha?redirect=/' })).toBeTruthy();
    expect(detectRisk({ url: 'https://www.douyin.com/verify/sec_sdk' })).toBeTruthy();
    expect(detectRisk({ status: 403 })).toBeTruthy();
    expect(detectRisk({ status: 412 })).toBeTruthy();
    expect(detectRisk({ status: 429 })).toBeTruthy();
    expect(detectRisk({ status: 461 })).toBeTruthy();
    expect(detectRisk({ status: 200, body: '{"code":0}' })).toBeNull();
  });

  it('URL 只看域名和路径，查询参数里的 verify 不算风控', () => {
    const detail = 'https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=7712756720251318257&verifyFp=verify_mabc123&fp=verify_mabc123';
    expect(detectRisk({ platform: 'douyin', status: 200, url: detail, body: '{"status_code":0}' })).toBeNull();
    expect(detectRisk({ url: 'https://www.xiaohongshu.com/explore/abc?xsec_source=captcha' })).toBeNull();
    expect(detectRisk({ url: 'https://verify.zijieapi.com/captcha/get?x=1' })).toBeTruthy();
    expect(detectRisk({ url: '/verify/sec_sdk?x=1' })).toBeTruthy();
  });

  it('识别小红书、抖音、YouTube、B站的风控正文与 stderr', () => {
    expect(detectRisk({ platform: 'xiaohongshu', body: '{"code":300017,"msg":"安全限制"}' })).toBeTruthy();
    expect(detectRisk({ platform: 'xiaohongshu', body: '当前访问频繁，请稍后再试' })).toBeTruthy();
    expect(detectRisk({ platform: 'douyin', body: '<title>验证码中间页</title>' })).toBeTruthy();
    expect(detectRisk({ platform: 'douyin', body: '{"status_code":2154}' })).toBeTruthy();
    expect(detectRisk({ platform: 'bilibili', body: '{"code":-352,"message":"风控校验失败"}' })).toBeTruthy();
    expect(detectRisk({ platform: 'bilibili', body: '{"code":-412}' })).toBeTruthy();
    expect(detectRisk({ platform: 'bilibili', body: '{"code":-799}' })).toBeTruthy();
    expect(detectRisk({ stderr: "ERROR: [youtube] Sign in to confirm you're not a bot." })).toBeTruthy();
    expect(detectRisk({ stderr: 'ERROR: [youtube] Sign in to confirm you\u2019re not a bot.' })).toBeTruthy();
    // Windows \u63a7\u5236\u53f0\u7f16\u7801\u628a\u6487\u53f7\u53d8\u6210\u4e71\u7801
    expect(detectRisk({ stderr: 'ERROR: [youtube] Sign in to confirm you\ufffd\ufffdre not a bot.' })).toBeTruthy();
    expect(detectRisk({ stderr: 'ERROR: HTTP Error 429: Too Many Requests' })).toBeTruthy();
  });

  it('CDN 分片下载阶段的 403 不算风控', () => {
    const fragmentErr = 'ERROR: unable to download video data: HTTP Error 403: Forbidden';
    expect(detectRisk({ stderr: fragmentErr, platform: 'youtube' })).toBeNull();
    expect(classifyYtdlpError(fragmentErr, 'youtube')?.code).toBe('NETWORK');

    const frag2 = '[download] Got error: HTTP Error 403: Forbidden. Retrying fragment 3 (1/3)...';
    expect(detectRisk({ stderr: frag2, platform: 'youtube' })).toBeNull();
    expect(classifyYtdlpError(frag2, 'youtube')?.code).toBe('NETWORK');
  });
});

describe('classifyYtdlpError', () => {
  it('按类别返回对应的 VideoErrorCode', () => {
    expect(classifyYtdlpError('ERROR: Join this channel to get access to members-only content')?.code)
      .toBe('PAID_CONTENT');
    expect(classifyYtdlpError('ERROR: Sign in to confirm your age. This video may be inappropriate')?.code)
      .toBe('AUTH_REQUIRED');
    expect(classifyYtdlpError('ERROR: Video unavailable. This video is private')?.code)
      .toBe('UNAVAILABLE');
    expect(classifyYtdlpError('ERROR: This video is not available in your country')?.code)
      .toBe('UNAVAILABLE');
    expect(classifyYtdlpError("ERROR: Sign in to confirm you're not a bot")?.code)
      .toBe('SECURITY_BLOCK');
    expect(classifyYtdlpError('ERROR: Unable to download webpage: HTTP Error 503: Service Unavailable')?.code)
      .toBe('NETWORK');
    expect(classifyYtdlpError('some unrecognized warning')).toBeNull();
  });
});
