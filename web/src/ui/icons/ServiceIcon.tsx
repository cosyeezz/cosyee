import { BrandIcon } from './BrandIcon';
import { Icon, type IconName } from './Icon';
import { serviceFor, type Service } from './serviceNames';
import gitlab from './brand/gitlab.svg';
import outlook from './brand/outlook.svg';
import figma from './brand/figma.svg';
import git from './brand/git.svg';
import google from './brand/google.svg';
import gmail from './brand/gmail.svg';
import microsoft from './brand/microsoft.svg';
import gemini from './brand/gemini.svg';
import npm from './brand/npm.svg';
import bilibili from './brand/bilibili.svg';
import amazon from './brand/amazon.svg';
import steam from './brand/steam.svg';
import youtube from './brand/youtube.svg';
import telegram from './brand/telegram.svg';
import discord from './brand/discord.svg';
import cloudflare from './brand/cloudflare.svg';
import aliyun from './brand/aliyun.svg';
import qqmail from './brand/qqmail.svg';
import wechat from './brand/wechat.svg';
import gitee from './brand/gitee.svg';
import docker from './brand/docker.svg';
import stripe from './brand/stripe.svg';
import linuxdo from './brand/linuxdo.svg';
import zhihu from './brand/zhihu.svg';
import xhs from './brand/xhs.svg';
import douyin from './brand/douyin.svg';
import weibo from './brand/weibo.svg';
import facebook from './brand/facebook.svg';
import linkedin from './brand/linkedin.svg';
import instagram from './brand/instagram.svg';

const images: Record<Exclude<Service, keyof typeof brands | keyof typeof mono>, string> = {
  gitlab, outlook, figma, git, google, gmail, microsoft, gemini, npm, bilibili, amazon, steam,
  youtube, telegram, discord, cloudflare, aliyun, qqmail, wechat, gitee, docker, stripe,
  linuxdo, zhihu, xhs, douyin, weibo, facebook, linkedin, instagram,
};
const brands = {
  chatgpt: 'codex', claude: 'claude', deepseek: 'dsh', codebuddy: 'codebuddy',
  antigravity: 'agy', kiro: 'kiro',
} as const;

const mono = {
  github: <path d="M12 .6a11.7 11.7 0 0 0-3.7 22.8c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.5-1.3-1.3-1.7-1.3-1.7-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.4 1 .1-.8.4-1.3.8-1.6-2.6-.3-5.4-1.3-5.4-5.8 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.2-3.2 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.7 1.7.3 2.9.2 3.2.8.8 1.2 1.9 1.2 3.2 0 4.5-2.8 5.5-5.4 5.8.5.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6A11.7 11.7 0 0 0 12 .6Z" />,
  apple: <path d="M17.4 1c.1 1.5-.5 2.9-1.5 4-1 1.1-2.4 1.8-3.8 1.7-.2-1.6.6-3.1 1.5-4A5.7 5.7 0 0 1 17.4 1Zm3.4 8.1c-3.4 2.1-3.2 6.6.5 8.2-1.3 3-3.2 6.1-5.3 5.9-1.5-.1-2.2-1-4-1s-2.7 1.1-4.1 1c-2.1-.2-5.5-5.9-5.5-10 0-4.3 2.8-6.5 5.6-6.5 1.6 0 3.1 1.1 4.1 1.1s2.8-1.3 4.6-1.2c1.7 0 3.2.9 4.1 2.5Z" />,
  x: <path fillRule="evenodd" d="M2 2h6.5l4.9 6.6L19.2 2h2.5l-7.1 8.1L22.8 22h-6.5l-5.4-7.5L4.3 22H1.8l7.9-9L2 2Zm3.5 1.8 11.8 16.5h2.1L7.5 3.8Z" />,
  vercel: <path d="M12 2 24 22H0Z" />,
};

interface Props {
  host?: string;
  issuer?: string;
  fallback?: IconName;
  size?: number;
  tile?: boolean;
}

export function ServiceIcon({ host, issuer, size = 20, tile, fallback = 'globe' }: Props) {
  const key = serviceFor(host, issuer);
  return <span className={tile ? 'vh-service vh-service--tile' : 'vh-service'} data-service={key ?? fallback} aria-hidden="true">
    {!key ? <Icon name={fallback} size={size} />
      : key in brands ? <BrandIcon kind={brands[key as keyof typeof brands]} size={size} />
      : key in mono ? <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor">{mono[key as keyof typeof mono]}</svg>
      : <img src={images[key as keyof typeof images]} width={size} height={size} draggable={false} alt="" />}
  </span>;
}
