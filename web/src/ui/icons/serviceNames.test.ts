import { describe, expect, it } from 'vitest';
import { mailboxHost, serviceFor, serviceTitle, siteHost } from './serviceNames';

describe('隐私站点标记', () => {
  it.each([
    ['https://chatgpt.com/', 'chatgpt'], ['chat.openai.com', 'chatgpt'], ['accounts.claude.ai', 'claude'],
    ['https://GitHub.com:443/login', 'github'], ['git-scm.com', 'git'], ['gitlab.com', 'gitlab'],
    ['outlook.live.com', 'outlook'], ['mail.google.com', 'gmail'], ['gemini.google.com', 'gemini'],
    ['accounts.google.com', 'google'], ['login.microsoftonline.com', 'microsoft'],
    ['console.aliyun.com', 'aliyun'], ['hub.docker.com', 'docker'], ['weixin.qq.com', 'wechat'],
    ['linux.do', 'linuxdo'], ['creator.xiaohongshu.com', 'xhs'], ['passport.weibo.com', 'weibo'],
    ['creator.douyin.com', 'douyin'], ['www.zhihu.com', 'zhihu'], ['www.instagram.com', 'instagram'],
  ])('解析主机 %s', (host, expected) => {
    expect(serviceFor(host)).toBe(expected);
  });
  it('不从路径、同名伪域名、账号或用户信息猜服务', () => {
    for (const host of ['mygithub.com', 'github.com.example.org', 'https://example.org/gitlab.com',
      'https://github.com@example.org', 'https://example.org@github.com', 'mailto:user@openai.com']) {
      expect(serviceFor(host, 'GitHub')).toBeUndefined();
    }
    expect(serviceFor(undefined, 'someone@gmail.com')).toBeUndefined();
    expect(siteHost('javascript:alert(1)')).toBe('');
  });
  it('按签发方识别，保留用户自定义的站点名称', () => {
    expect(serviceFor(undefined, 'Git')).toBe('git');
    expect(serviceFor(undefined, 'Claude (Work)')).toBe('claude');
    expect(serviceFor(undefined, 'ChatGPT - 工作')).toBe('chatgpt');
    expect(serviceFor(undefined, 'GitLab 个人')).toBe('gitlab');
    expect(serviceFor(undefined, 'GitHub Enterprise')).toBe('github');
    expect(serviceFor(mailboxHost('name@QQ.com'))).toBe('qqmail');
    expect(serviceTitle('openai.com')).toBe('ChatGPT');
    expect(serviceTitle('google')).toBe('Google');
    expect(serviceTitle('gitlab.com', '工作仓库')).toBe('工作仓库');
  });
});
