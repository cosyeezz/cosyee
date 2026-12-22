// 给 Claude 的内置浏览器 skill：Cosyee 生成一个本地插件（claude --plugin-dir），里面是
//   .claude-plugin/plugin.json        插件名 cosyee → skill 全名 cosyee:browser
//   skills/browser/SKILL.md           内置浏览器的能力和用法（中文，写死本机的绝对路径）
//   bin/cosyee-browser.mjs            Node 入口，带上和面板一致的启动参数跑 agent-browser
//   bin/cosyee-browser                旧会话与 PATH 缺 node 时使用的 sh 入口
// 官方 agent-browser skill 只作为软引用：包装脚本设好 AGENT_BROWSER_SKILLS_DIR，模型按需
// `cosyee-browser skills get core` 读官方文档（skill-data 由 BrowserInstall 下载）；官方 skill 本身默认关掉。
// 每次启动 claude 进程时调用，内容没变不重写。包装脚本是 POSIX sh（Windows 上 Claude 的 Bash 工具是 Git Bash）。
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { browserCliSource } from './cli.js';
import { agentCommand } from '../agentCommand.js';
import { agentApiFileExportLine, defaultAgentApiFile } from '../agentApiCli.js';
import { browserEnvelopeScript } from '../cliEnvelope.js';
import type { BrowserInstall } from './install.js';
import { fillTemplate, readSkillAsset, renderSkillDir, writeIfChanged } from '../skillAssets.js';

export const PLUGIN_NAME = 'cosyee';
export const SKILL_NAME = 'browser';

export interface BrowserPluginOptions {
  vmMode?: boolean;
  /** 插件目录，如 <数据目录>/claude-plugin */
  pluginDir: string;
  /** 浏览器数据目录（profile、身份列表、UA），如 <数据目录>/browser */
  dataDir: string;
  install: BrowserInstall;
  platform?: NodeJS.Platform;
  /** 仅源码模式：追加到 SKILL.md 末尾的自我优化复盘段落 */
  evolveFooter?: string;
  /** 固定给 agent-browser 的 HOME / USERPROFILE（默认取服务进程 os.homedir()） */
  agentHome?: string;
  /** agent-api.json 绝对路径覆盖（默认取 cosyeeHome()/agent-api.json，传 null 不写入） */
  agentApiFile?: string | null;
  /** Node / Electron 可执行文件路径（信封助手用），默认 process.execPath */
  nodePath?: string;
  /** 当前是否运行在 Electron 下（需要 ELECTRON_RUN_AS_NODE=1） */
  isElectron?: boolean;
}

/**
 * Chrome 154 起默认「始终使用安全连接」：http 地址先升级成 https，升级失败就弹警告页，无界面浏览器里直接报
 * net::ERR_BLOCKED_BY_CLIENT，只开 http 的内网站点打不开。HttpsUpgrades 关自动升级，HttpsFirstBalancedModeAutoEnable 关警告页。
 * 这条 --disable-features 排在 agent-browser 自带的 --disable-features=Translate 后面、会覆盖它，所以要把 Translate 带上。
 * 有界面登录窗口（window.ts）也共用这一条。
 */
export const CHROME_DISABLE_FEATURES = '--disable-features=Translate,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable';

/** 有界面 Chrome 的禁用特性：在通用禁用特性基础上关闭窗口遮挡降频，保证透明后台窗口持续渲染 */
export const CHROME_HEADED_DISABLE_FEATURES = `${CHROME_DISABLE_FEATURES},CalculateNativeWinOcclusion`;

/** 无界面浏览器虚拟屏幕尺寸（含底部 40px 任务栏工作区），保证 ≥ 面板常见窗口尺寸，避免 screen 800×600 小于窗口 */
export const CHROME_SCREEN_INFO = '--screen-info={2560x1440 workAreaBottom=40}';

const WIN_ZH_LCID: Record<string, string> = {
  '0804': 'zh-CN',
  '0404': 'zh-TW',
  '0c04': 'zh-HK',
  '1004': 'zh-SG',
  '1404': 'zh-MO',
};

let cachedWinLocale: { at: number; value: string | null } | null = null;
const WIN_LOCALE_CACHE_MS = 5 * 60_000;

/** Windows 下部分中文用户使用英文界面 + 中文系统区域（Intl 返回 en-US）：读一次系统区域 LCID 兜底（带缓存，避免每次同步 spawn reg.exe） */
function readWindowsSystemLocale(): string | null {
  const now = Date.now();
  if (cachedWinLocale && now - cachedWinLocale.at < WIN_LOCALE_CACHE_MS) {
    return cachedWinLocale.value;
  }
  let value: string | null = null;
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\Language', '/v', 'Default'],
      { encoding: 'utf8', timeout: 2_000, windowsHide: true },
    );
    const m = /\bDefault\s+REG_SZ\s+([0-9a-fA-F]{4})\b/.exec(out);
    value = m ? (WIN_ZH_LCID[m[1]!.toLowerCase()] ?? null) : null;
  } catch {
    value = null;
  }
  cachedWinLocale = { at: now, value };
  return value;
}

function normalizeLocale(raw: string): string | null {
  const cleaned = raw.trim().split('.')[0]?.split('@')[0]?.replace(/_/g, '-') ?? '';
  if (!cleaned || /^(?:c|posix)$/i.test(cleaned)) return null;
  if (/^zh(?:-(?:hans|cn|sg))?$/i.test(cleaned) || /^zh-hans-/i.test(cleaned)) return 'zh-CN';
  if (/^zh-(?:hant-)?tw$/i.test(cleaned)) return 'zh-TW';
  if (/^zh-(?:hant-)?hk$/i.test(cleaned)) return 'zh-HK';
  if (/^zh-hant$/i.test(cleaned)) return 'zh-TW';
  const parts = cleaned.split('-').filter(Boolean);
  if (parts.length >= 2 && /^[a-z]{2,3}$/i.test(parts[0]!) && /^[a-z]{2}$/i.test(parts[1]!)) {
    return `${parts[0]!.toLowerCase()}-${parts[1]!.toUpperCase()}`;
  }
  if (/^[a-z]{2,3}$/i.test(parts[0] ?? '')) return parts[0]!.toLowerCase();
  return null;
}

/** 从系统区域推导 Chrome 的 --lang 与 --accept-lang */
export function resolveBrowserLang(opts?: {
  locale?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  winLocale?: () => string | null;
}): { lang: string; acceptLang: string } {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const envRaw = env.LC_ALL || env.LC_MESSAGES || env.LANG || '';
  const intlRaw = opts?.locale ?? Intl.DateTimeFormat().resolvedOptions().locale;
  let lang = normalizeLocale(envRaw) ?? normalizeLocale(intlRaw) ?? 'en-US';
  if (!lang.startsWith('zh') && platform === 'win32' && opts?.locale === undefined) {
    const winZh = (opts?.winLocale ?? readWindowsSystemLocale)();
    if (winZh) lang = winZh;
  }
  const base = lang.split('-')[0]!;
  const acceptLang = base !== lang ? `${lang},${base}` : lang;
  return { lang, acceptLang };
}

/**
 * 构造有界面 Chrome 的公共启动参数（数组形式，供服务端直接 spawn 真实 Chrome 使用）。
 * 不带 --enable-automation / --user-agent / --screen-info / --hide-scrollbars / --disable-blink-features=AutomationControlled。
 */
export function buildHeadedChromeArgs(opts?: { lang?: string; acceptLang?: string }): string[] {
  const { lang, acceptLang } = opts?.lang && opts?.acceptLang
    ? { lang: opts.lang, acceptLang: opts.acceptLang }
    : resolveBrowserLang();
  return [
    CHROME_HEADED_DISABLE_FEATURES,
    `--lang=${lang}`,
    `--accept-lang=${acceptLang}`,
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--deny-permission-prompts',
    '--hide-crash-restore-bubble',
    '--mute-audio',
    '--restore-last-session',
  ];
}

/** 构造无界面兜底模式下传给 agent-browser --args 的 Chrome 启动参数（逗号分隔，各值内逗号由 agent-browser 保留） */
export function buildChromeArgs(opts?: { lang?: string; acceptLang?: string }): string {
  const { lang, acceptLang } = opts?.lang && opts?.acceptLang
    ? { lang: opts.lang, acceptLang: opts.acceptLang }
    : resolveBrowserLang();
  return [
    CHROME_DISABLE_FEATURES,
    '--disable-blink-features=AutomationControlled',
    `--lang=${lang}`,
    `--accept-lang=${acceptLang}`,
    CHROME_SCREEN_INFO,
  ].join(',');
}

/**
 * 仅用于无界面兜底模式传给 Chrome 的启动参数（agent-browser --args）。
 * 包含反自动化特征（关 navigator.webdriver）、系统语言（navigator.languages / Accept-Language）与虚拟屏幕尺寸。
 */
export const CHROME_ARGS = buildChromeArgs();

/**
 * 仅用于无界面兜底模式：拼上固定 UA 后的完整 --args 字符串。
 * 有界面 Chrome 使用真实 UA 与窗口尺寸，不传 --user-agent 和 --screen-info。
 */
export function chromeArgs(ua?: string | null): string {
  return ua ? `${CHROME_ARGS},--user-agent=${ua}` : CHROME_ARGS;
}

/** sh 单引号转义 */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** 写进脚本 / 文档里的路径：Windows 上换成正斜杠（Git Bash 认） */
const posixPath = (p: string, platform: NodeJS.Platform): string => (platform === 'win32' ? p.replace(/\\/g, '/') : p);

export interface WrapperPaths {
  vmMode?: boolean;
  /** 实际运行的 agent-browser（没装为 null：脚本提示去面板里安装） */
  bin: string | null;
  dataDir: string;
  skillsDir: string;
  /** 固定给 agent-browser 的 HOME / USERPROFILE，使守护进程状态目录统一在服务真实 home 下 */
  agentHome?: string;
  /** agent-api.json 绝对路径（未传或 null 时不导出） */
  agentApiFile?: string | null;
  /** 信封助手（cosyee-browser-envelope.mjs）：冷却拦截、执行日志、经验库与 stderr 信封行；不传则不接入 */
  envelope?: { nodeBin: string; script: string; isElectron: boolean };
}

/** 包装脚本里的信封钩子：命令的 stdout 原样透传，信封字段只写 stderr 单行（`[envelope] ` + JSON） */
function envelopeHookSh(e: WrapperPaths['envelope']): string {
  if (!e) return '';
  return `ENV_NODE=${shq(e.nodeBin)}
ENV_JS=${shq(e.script)}
_envn() { ${e.isElectron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}"$ENV_NODE" "$ENV_JS" "$@"; }
# 信封：冷却期内直接返回 COOLDOWN（不执行）；其余命令照常执行，stdout 逐字不变，结束后在 stderr 补一行提示（有需要时）
if [ -z "\${COSYEE_ENV_INNER:-}" ] && [ -f "$ENV_JS" ]; then
  _ECMD=\${1:-}
  case "$_ECMD" in --profile) _ECMD=\${3:-} ;; --profile=*) _ECMD=\${2:-} ;; esac
  case "$_ECMD" in
    notes|note) [ "$_ECMD" = "\${1:-}" ] || { echo "notes / note 不带 --profile" >&2; exit 2; }; _envn "$@"; exit $? ;;
    ''|-h|--help|profiles|who|sites|tabs|skills|close|quit|exit|install|upgrade) ;;
    *)
      _ET0=$(_envn pre -- "$@"); _ER=$?
      [ "$_ER" -eq 6 ] && exit 6
      _EERR=$(mktemp 2>/dev/null || printf '%s' "\${TMPDIR:-/tmp}/cosyee-browser-env-$$.err")
      COSYEE_ENV_INNER=1 sh "$0" "$@" 2>"$_EERR"; _ERC=$?
      cat "$_EERR" >&2
      _envn post --rc "$_ERC" --t0 "$_ET0" --err "$_EERR" -- "$@"
      rm -f "$_EERR"
      exit "$_ERC" ;;
  esac
fi
`;
}

/**
 * 拟人输入的操作序列生成器（POSIX awk，在 LC_ALL=C 下按字节处理），输出 agent-browser batch 的 JSON（字符串数组的数组）。
 * 环境变量：PLAN_MODE（click | prep | press | keys | keys-clear | hover | scroll）、PLAN_SEL（选择器、按键名或滚动方向）、PLAN_TEXT、PLAN_JS、PLAN_SEED。
 * - 点击：hover（--input-mode human 走曲线轨迹）→ 停顿 → 按下 → 按住 55–140ms → 抬起；agent-browser 自己的 click 按下抬起只隔约 1ms
 * - 悬停：hover → 停顿 80–250ms
 * - 滚动：分段 mouse wheel，每段 60–140px 随机，间隔 20–70ms，结尾减速
 * - 键入：可打印 ASCII 逐键 keydown / keyup（按住 35–110ms，键间 45–260ms，偶尔停顿）；agent-browser 的 fill / type 只发 insertText，
 *   没有 keydown / keyup，fill 清空时还会派发一个 isTrusted=false 的 input 事件
 * - 非 ASCII（中文等）按 2–4 个字一组 insertText，前面停顿，像输入法选词上屏；超过 240 字节整段 insertText（像粘贴）
 * 程序里不能出现单引号（嵌在 sh 单引号里）和模板插值。
 */
const HUMAN_AWK = String.raw`
function q(s,  o,i,c){o="";for(i=1;i<=length(s);i++){c=substr(s,i,1);if(c=="\\")o=o "\\\\";else if(c=="\"")o=o "\\\"";else if(c=="\n")o=o "\\n";else if(c=="\t")o=o "\\t";else if(!index(CT,c))o=o c}return "\"" o "\""}
function add(s){if(N)OUT=OUT ",";OUT=OUT "[" s "]";N++}
function r(a,b){return int(a+rand()*(b-a+1))}
function w(a,b){add(q("wait") "," q(r(a,b)))}
function key(k){add(q("keydown") "," q("--") "," q(k));w(35,110);add(q("keyup") "," q("--") "," q(k))}
function gap(c){if(c==" ")w(80,260);else w(45,170);if(rand()<0.07)w(250,700)}
function ins(t){add(q("keyboard") "," q("inserttext") "," q("--") "," q(t))}
function click(s){add(q("hover") "," q(s));w(40,160);add(q("mouse") "," q("down"));w(55,140);add(q("mouse") "," q("up"))}
BEGIN{
  srand();sd=srand();srand(sd+ENVIRON["PLAN_SEED"])
  for(i=32;i<127;i++)PR=PR sprintf("%c",i)
  for(i=1;i<32;i++)CT=CT sprintf("%c",i)
  for(i=128;i<192;i++)CB=CB sprintf("%c",i)
  m=ENVIRON["PLAN_MODE"];sel=ENVIRON["PLAN_SEL"];t=ENVIRON["PLAN_TEXT"]
  if(m=="click")click(sel)
  else if(m=="prep"){click(sel);w(120,320);add(q("eval") "," q(ENVIRON["PLAN_JS"]))}
  else if(m=="press")key(sel)
  else if(m=="hover"){add(q("hover") "," q(sel));w(80,250)}
  else if(m=="scroll"){
    rem=int(t)
    while(rem>0){
      if(rem<=140)st=rem
      else if(rem<200)st=r(60,rem-60)
      else st=r(60,140)
      if(st<1)st=1;if(st>rem)st=rem
      rem-=st
      if(sel=="down")add(q("mouse") "," q("wheel") "," q(st))
      else if(sel=="up")add(q("mouse") "," q("wheel") "," q(-st))
      else if(sel=="right")add(q("mouse") "," q("wheel") "," q(0) "," q(st))
      else if(sel=="left")add(q("mouse") "," q("wheel") "," q(0) "," q(-st))
      if(rem>0){
        if(rem<=140)w(45,70)
        else if(rem<=280)w(35,60)
        else w(20,45)
      }
    }
  }
  else{
    if(m=="keys-clear"){key("Backspace");w(120,300)}
    L=length(t)
    if(L>240){w(200,500);ins(t)}
    else for(i=1;i<=L;){
      c=substr(t,i,1)
      if(c=="\n"){key("Enter");gap("");i++}
      else if(c=="\t"){key("Tab");gap("");i++}
      else if(index(PR,c)){key(c);gap(c);i++}
      else if(index(CT,c))i++
      else{
        j=i;n=0;lim=r(2,4)
        while(j<=L){d=substr(t,j,1);if(index(PR,d)||index(CT,d))break;if(!index(CB,d)){if(n==lim)break;n++}j++}
        w(250,750);ins(substr(t,i,j-i));w(60,200);i=j
      }
    }
  }
  print "[" OUT "]"
}`;

/** fill 预备：确认焦点落在可编辑元素上并全选已有内容；返回 cosyee-ok:1（原来有内容）/ cosyee-ok:0。不能含单引号 */
const HUMAN_FILL_JS =
  '(()=>{const e=document.activeElement;if(!e)return"no";const t=/^(INPUT|TEXTAREA)$/.test(e.tagName);if(!t&&!e.isContentEditable)return"no";let n=0;' +
  'if(t){n=e.value.length;try{e.select()}catch(_){return"no"}}else{n=(e.textContent||"").length;const r=document.createRange();r.selectNodeContents(e);const s=getSelection();s.removeAllRanges();s.addRange(r)}' +
  'return"cosyee-ok:"+(n>0?1:0)})()';

/** type 预备：确认焦点落在可编辑元素上，光标移到末尾（保持「追加」语义） */
const HUMAN_TYPE_JS =
  '(()=>{const e=document.activeElement;if(!e)return"no";const t=/^(INPUT|TEXTAREA)$/.test(e.tagName);if(!t&&!e.isContentEditable)return"no";' +
  'if(t){try{const n=e.value.length;e.setSelectionRange(n,n)}catch(_){}}else{const r=document.createRange();r.selectNodeContents(e);r.collapse(false);const s=getSelection();s.removeAllRanges();s.addRange(r)}' +
  'return"cosyee-ok:0"})()';

/**
 * 包装脚本末尾：click / fill / type / press 的简单形式改成拟人操作序列（一次 batch 执行），其余命令原样 exec。
 * 只认命令在第一位、不带额外选项的写法；拟人路径的预备步骤失败时退回原命令（原命令给出原生报错）。COSYEE_BROWSER_INPUT=fast 关闭。
 */
const HUMAN_INPUT_SH = String.raw`
# 拟人输入：click / fill / type / press 的简单形式改成带鼠标轨迹、按下停顿、逐键敲击和随机间隔的操作序列（一次 batch 执行），
# 页面看到的事件节奏接近真人。带额外选项的写法、预备步骤失败时退回原命令。COSYEE_BROWSER_INPUT=fast 关闭
_AWK='${HUMAN_AWK}'
_JS_FILL='${HUMAN_FILL_JS}'
_JS_TYPE='${HUMAN_TYPE_JS}'
_plan() { PLAN_MODE=$1 PLAN_SEL=$2 PLAN_TEXT=$3 PLAN_JS=$4 PLAN_SEED=$$ LC_ALL=C awk "$_AWK" </dev/null; }
_batch() { _plan "$@" | _ab --json batch --bail 2>&1; }
_okn() { printf '%s' "$1" | grep -o '"success":true' | wc -l | tr -d ' '; }
_failed() { printf '%s' "$1" | grep -q '"success":false'; }
_err() {
  E=$(printf '%s' "$1" | sed -n 's/.*"error":"\([^"]*\)".*/\1/p' | head -n 1)
  [ -n "$E" ] || E=$(printf '%s' "$1" | head -c 400)
  echo "✗ $E" >&2
}
# 点击序列 hover / wait / down / wait / up（fill / type 预备再加 wait / eval）：完成数 3–4 说明按下了还没抬起，补一个抬起
_unpress() { [ "$1" -ge 3 ] && [ "$1" -lt 5 ] && _ab mouse up >/dev/null 2>&1; return 0; }
_simple() { case "$1" in ''|-*) return 1 ;; esac; return 0; }

if [ "$COSYEE_BROWSER_INPUT" != fast ]; then
  case "$1" in
    click|fill|type|press|scroll|hover)
      _HN=$#; _HI=0; _HEND=0
      while [ "$_HI" -lt "$_HN" ]; do
        _HA=$1; shift; _HI=$((_HI + 1))
        if [ "$_HEND" = 0 ] && [ "$_HA" = -- ]; then
          _HEND=1
          set -- "$@" "$_HA"
        elif [ "$_HEND" = 0 ] && [ "$_HA" = --human ]; then
          :
        else
          set -- "$@" "$_HA"
        fi
      done ;;
  esac
  case "$1" in
    click)
      if [ $# -eq 2 ] && _simple "$2"; then
        OUT=$(_batch click "$2"); N=$(_okn "$OUT")
        if [ "$N" -ge 5 ] && ! _failed "$OUT"; then echo "✓ Done"; exit 0; fi
        _unpress "$N"
        # 还没按下就失败（找不到元素、被遮挡等）：交给原生 click 报错
        [ "$N" -lt 3 ] && _ab --exec click "$2"
        _err "$OUT"; exit 1
      fi ;;
    fill|type)
      _SEL=$2; _TEXT=; _OK=0
      if [ $# -eq 3 ]; then _TEXT=$3; _OK=1; elif [ $# -eq 4 ] && [ "$3" = -- ]; then _TEXT=$4; _OK=1; fi
      if [ "$_OK" = 1 ] && _simple "$_SEL"; then
        if [ "$1" = fill ]; then _JS=$_JS_FILL; else _JS=$_JS_TYPE; fi
        OUT=$(_batch prep "$_SEL" '' "$_JS"); N=$(_okn "$OUT")
        if [ "$N" -lt 7 ] || _failed "$OUT" || ! printf '%s' "$OUT" | grep -q '"result":"cosyee-ok:'; then
          _unpress "$N"
          _ab --exec "$@"
        fi
        _MODE=keys
        printf '%s' "$OUT" | grep -q '"result":"cosyee-ok:1"' && _MODE=keys-clear
        if [ -n "$_TEXT" ] || [ "$_MODE" = keys-clear ]; then
          OUT=$(_batch "$_MODE" '' "$_TEXT")
          if _failed "$OUT" || [ "$(_okn "$OUT")" = 0 ]; then _err "$OUT"; exit 1; fi
        fi
        echo "✓ Done"; exit 0
      fi ;;
    press)
      _K=; [ $# -eq 2 ] && _simple "$2" && _K=$2
      [ $# -eq 3 ] && [ "$2" = -- ] && _K=$3
      case "$_K" in ''|*+*) ;; *)
        OUT=$(_batch press "$_K"); N=$(_okn "$OUT")
        if [ "$N" -ge 3 ] && ! _failed "$OUT"; then echo "✓ Done"; exit 0; fi
        [ "$N" -ge 1 ] && _ab keyup -- "$_K" >/dev/null 2>&1
        [ "$N" -lt 1 ] && _ab --exec press -- "$_K"
        _err "$OUT"; exit 1 ;;
      esac ;;
    hover)
      if [ $# -eq 2 ] && _simple "$2"; then
        OUT=$(_batch hover "$2"); N=$(_okn "$OUT")
        if [ "$N" -ge 2 ] && ! _failed "$OUT"; then echo "✓ Done"; exit 0; fi
        [ "$N" -eq 0 ] && _ab --exec hover "$2"
        _err "$OUT"; exit 1
      fi ;;
    scroll)
      _DIR=$2; [ -n "$_DIR" ] || _DIR=down
      _PX=$3; [ -n "$_PX" ] || _PX=300
      if [ $# -le 3 ]; then
        case "$_DIR" in
          down|up|left|right)
            case "$_PX" in
              ''|*[!0-9]*|0*) ;;
              *)
                OUT=$(_batch scroll "$_DIR" "$_PX"); N=$(_okn "$OUT")
                if [ "$N" -gt 0 ] && ! _failed "$OUT"; then echo "✓ Done"; exit 0; fi
                [ "$N" -eq 0 ] && _ab --exec "$@"
                _err "$OUT"; exit 1 ;;
            esac ;;
        esac
      fi ;;
  esac
fi
_ab --exec "$@"
`;

/** 包装脚本。启动参数必须和 BrowserSession.launchArgs 一致，否则 agent-browser 会重启浏览器、面板断开 */
export function wrapperScript(p: WrapperPaths): string {
  if (p.vmMode) {
    const node = p.envelope?.nodeBin ?? 'node';
    return `#!/bin/sh\n${p.envelope?.isElectron ? 'export ELECTRON_RUN_AS_NODE=1\n' : ''}exec ${shq(node)} "$0.mjs" "$@"\n`;
  }
  const apiFileLine = agentApiFileExportLine(p.agentApiFile);
  const abHome = p.agentHome ?? posixPath(os.homedir(), process.platform);
  return `#!/bin/sh
# 自动生成，每次启动会话时覆盖，不要手改。
# 用内置浏览器（和浏览器面板里显示的是同一个 Chrome）执行 agent-browser 命令。
#   cosyee-browser [--profile <身份 id>] <agent-browser 命令…>   不写 --profile = 默认身份
#   cosyee-browser profiles                                     列出身份（id 和名称）
#   cosyee-browser who <url> [--account x]                      查找已登录身份
#   cosyee-browser [--profile <身份 id>] sites                  查看社交平台登录态与风控冷却
#   cosyee-browser sites block <平台> <原因…>                   标记平台触发风控（进入冷却）
#   cosyee-browser [--profile <身份 id>] tabs list|give|take|view  查看、移交或只读查看标签页
#   cosyee-browser [--profile <身份 id>] handoff "<步骤1>" ["<步骤2>"...]   交给用户处理
#   cosyee-browser skills get core [--ref commands | --full]    官方 agent-browser 文档
BIN=${p.bin ? shq(p.bin) : "''"}
DATA=${shq(p.dataDir)}
SKILLS=${shq(p.skillsDir)}
AB_HOME=${shq(abHome)}
${apiFileLine}
if [ -z "$BIN" ] || [ ! -x "$BIN" ]; then
  echo "内置浏览器还没有安装：请用户在浏览器面板（Mac ⇧⌘P / Windows Ctrl+Shift+P）里点「安装」。" >&2
  exit 3
fi
[ -f "$SKILLS/core/SKILL.md" ] && export AGENT_BROWSER_SKILLS_DIR="$SKILLS"
unset AGENT_BROWSER_NAMESPACE AGENT_BROWSER_SESSION

_read_api_file() {
  _API_FILE=
  _FILE_URL=
  _FILE_TOK=
  if [ -n "\${COSYEE_AGENT_API_FILE:-}" ] && [ -f "$COSYEE_AGENT_API_FILE" ]; then
    _API_FILE="$COSYEE_AGENT_API_FILE"
  elif [ -n "\${COSYEE_HOME:-}" ] && [ -f "$COSYEE_HOME/agent-api.json" ]; then
    _API_FILE="$COSYEE_HOME/agent-api.json"
  elif [ -n "\${HOME:-}" ] && [ -f "$HOME/.cosyee/agent-api.json" ]; then
    _API_FILE="$HOME/.cosyee/agent-api.json"
  elif [ -n "\${USERPROFILE:-}" ] && [ -f "$USERPROFILE/.cosyee/agent-api.json" ]; then
    _API_FILE="$USERPROFILE/.cosyee/agent-api.json"
  fi
  if [ -n "$_API_FILE" ] && command -v node >/dev/null 2>&1; then
    _API_INFO=$(node -e 'try{const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write((typeof d.url==="string"?d.url.trim():"")+"\\n"+(typeof d.token==="string"?d.token.trim():"")+"\\n")}catch{}' "$_API_FILE" 2>/dev/null)
    if [ -n "$_API_INFO" ]; then
      _FILE_URL=$(printf '%s\\n' "$_API_INFO" | sed -n '1p')
      _FILE_TOK=$(printf '%s\\n' "$_API_INFO" | sed -n '2p')
    fi
  fi
}

_json_esc() { { printf '%s' "$1" | tr '\\r\\n\\t' '   '; printf '\\n'; } | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g'; }
_api() {
  _API_PATH=$1; shift
  if [ -z "\${COSYEE_API_URL:-}" ] || [ -z "\${COSYEE_AGENT_TOKEN:-}" ]; then
    _read_api_file
    [ -z "\${COSYEE_API_URL:-}" ] && [ -n "$_FILE_URL" ] && COSYEE_API_URL=$_FILE_URL
    [ -z "\${COSYEE_AGENT_TOKEN:-}" ] && [ -n "$_FILE_TOK" ] && COSYEE_AGENT_TOKEN=$_FILE_TOK
  fi
  if [ -z "\${COSYEE_API_URL:-}" ] || [ -z "\${COSYEE_AGENT_TOKEN:-}" ]; then
    echo "未找到本机服务（agent-api.json），也未设置 COSYEE_API_URL / COSYEE_AGENT_TOKEN。" >&2; exit 2
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "找不到 curl 命令，无法连接本机服务。" >&2; exit 2
  fi
  API_BASE=\${COSYEE_API_URL%/}
  _API_BODY=$(mktemp 2>/dev/null || printf '%s' "\${TMPDIR:-/tmp}/cosyee-browser-$$.out")
  _HTTP_CODE=$(curl -sS --max-time 60 -o "$_API_BODY" -w '%{http_code}' -H "x-cosyee-agent-token: $COSYEE_AGENT_TOKEN" "$@" "$API_BASE$_API_PATH")
  _CURL_RC=$?
  if [ "$_HINT" != 1 ] && [ "$_CURL_RC" -eq 0 ] && { [ "$_HTTP_CODE" = 401 ] || [ "$_HTTP_CODE" = 403 ]; }; then
    _read_api_file
    _FILE_BASE=\${_FILE_URL%/}
    if [ -n "$_FILE_BASE" ] && [ -n "$_FILE_TOK" ] && { [ "$_FILE_BASE" != "$API_BASE" ] || [ "$_FILE_TOK" != "$COSYEE_AGENT_TOKEN" ]; }; then
      API_BASE=$_FILE_BASE
      COSYEE_AGENT_TOKEN=$_FILE_TOK
      _HTTP_CODE=$(curl -sS --max-time 60 -o "$_API_BODY" -w '%{http_code}' -H "x-cosyee-agent-token: $COSYEE_AGENT_TOKEN" "$@" "$API_BASE$_API_PATH")
      _CURL_RC=$?
    fi
  fi
}

${envelopeHookSh(p.envelope)}PROFILE=default
_HINT=0
_OPEN_URL=
case "$1" in
  open) _OPEN_URL=$2 ;;
  tab) [ "$2" = new ] && _OPEN_URL=$3 ;;
esac
case "$1" in
  --profile) [ $# -ge 2 ] || { echo "--profile 后面要写身份 id" >&2; exit 2; }; PROFILE=$2; shift 2 ;;
  --profile=*) PROFILE=\${1#--profile=}; shift ;;
esac

case "$1" in
  '') sed -n '2,10p' "$0" | sed 's/^# \\{0,1\\}//'; exit 2 ;;
  profiles)
    if [ -f "$DATA/profiles.json" ]; then cat "$DATA/profiles.json"
    else echo '{ "profiles": [ { "id": "default", "name": "默认" } ] }'; fi
    exit 0 ;;
  who|sites)
    _CMD=$1
    shift
    if [ "$_CMD" = who ]; then
      if [ -z "$1" ] || ! { [ $# -eq 1 ] || { [ $# -eq 3 ] && [ "$2" = --account ] && [ -n "$3" ]; }; }; then
        echo "用法：cosyee-browser who <url> [--account x]" >&2; exit 2
      fi
      if [ $# -eq 3 ]; then set -- "$1" --data-urlencode "account=$3"; fi
      _URL=$1; shift
      _api /api/browser/agent/profiles/resolve -G --data-urlencode "url=$_URL" "$@" --data-urlencode format=text
    elif [ "$1" = block ]; then
      shift
      PLAT=$1
      [ -n "$PLAT" ] || { echo "用法：cosyee-browser sites block <平台> <原因…>" >&2; exit 2; }
      shift
      REASON=$*
      [ -n "$REASON" ] || { echo "请提供触发风控的原因：cosyee-browser sites block <平台> <原因…>" >&2; exit 2; }
      ESC_PLAT=$( { printf '%s' "$PLAT" | tr '\\r\\n\\t' '   '; printf '\\n'; } | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g' )
      ESC_REASON=$( { printf '%s' "$REASON" | tr '\\r\\n\\t' '   '; printf '\\n'; } | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g' )
      _REQ_BODY=$(mktemp 2>/dev/null || printf '%s' "\${TMPDIR:-/tmp}/cosyee-browser-req-$$.in")
      printf '{"platform":"%s","reason":"%s"}' "$ESC_PLAT" "$ESC_REASON" > "$_REQ_BODY"
      _api /api/browser/agent/sites/block -X POST -H 'content-type: application/json' --data-binary "@$_REQ_BODY"
      rm -f "$_REQ_BODY"
    elif [ $# -eq 0 ]; then
      _api /api/browser/agent/sites -G --data-urlencode "profile=$PROFILE"
    else
      echo "用法：cosyee-browser [--profile <身份 id>] sites | cosyee-browser sites block <平台> <原因…>" >&2; exit 2
    fi
    if [ "$_CURL_RC" -ne 0 ]; then
      rm -f "$_API_BODY"
      exit "$_CURL_RC"
    fi
    case "$_HTTP_CODE" in
      2??) cat "$_API_BODY"; rm -f "$_API_BODY"; exit 0 ;;
      *) cat "$_API_BODY" >&2; rm -f "$_API_BODY"; exit 22 ;;
    esac ;;
  tabs)
    shift
    _TCALLER=$(printf '%s' "\${COSYEE_BROWSER_CALLER:-}" | tr -cd 'A-Za-z0-9_-' | cut -c1-24)
    [ -n "$_TCALLER" ] || _TCALLER=main
    _TPROF=$(_json_esc "$PROFILE")
    _TCALLER_ESC=$(_json_esc "$_TCALLER")
    case "$1" in
      list)
        shift
        _TFMT=text
        if [ "$1" = --json ]; then _TFMT=json; shift; fi
        if [ $# -ne 0 ]; then
          echo "用法：cosyee-browser [--profile <身份 id>] tabs list [--json]" >&2; exit 2
        fi
        _api /api/browser/agent/tabs -G --data-urlencode "profile=$PROFILE" --data-urlencode "caller=$_TCALLER" --data-urlencode "format=$_TFMT"
        ;;
      give)
        shift
        _TID=$1; _TTO=$2
        if [ -z "$_TID" ] || [ -z "$_TTO" ] || [ $# -ne 2 ]; then
          echo "用法：cosyee-browser [--profile <身份 id>] tabs give <targetId> <目标(主会话id|委派id|parent|user)>" >&2; exit 2
        fi
        _TID_ESC=$(_json_esc "$_TID")
        _TTO_ESC=$(_json_esc "$_TTO")
        _REQ_BODY=$(mktemp 2>/dev/null || printf '%s' "\${TMPDIR:-/tmp}/cosyee-browser-req-$$.in")
        printf '{"profile":"%s","caller":"%s","targetId":"%s","to":"%s"}' "$_TPROF" "$_TCALLER_ESC" "$_TID_ESC" "$_TTO_ESC" > "$_REQ_BODY"
        _api /api/browser/agent/tabs/give -X POST -H 'content-type: application/json' --data-binary "@$_REQ_BODY"
        rm -f "$_REQ_BODY"
        ;;
      take)
        shift
        _TID=$1
        if [ -z "$_TID" ] || [ $# -ne 1 ]; then
          echo "用法：cosyee-browser [--profile <身份 id>] tabs take <targetId>" >&2; exit 2
        fi
        _TID_ESC=$(_json_esc "$_TID")
        _REQ_BODY=$(mktemp 2>/dev/null || printf '%s' "\${TMPDIR:-/tmp}/cosyee-browser-req-$$.in")
        printf '{"profile":"%s","caller":"%s","targetId":"%s"}' "$_TPROF" "$_TCALLER_ESC" "$_TID_ESC" > "$_REQ_BODY"
        _api /api/browser/agent/tabs/take -X POST -H 'content-type: application/json' --data-binary "@$_REQ_BODY"
        rm -f "$_REQ_BODY"
        ;;
      view)
        shift
        _TID=$1
        [ -n "$_TID" ] || { echo "用法：cosyee-browser [--profile <身份 id>] tabs view <targetId> [text|snapshot|screenshot] [路径]" >&2; exit 2; }
        shift
        _TMODE=\${1:-text}
        case "$_TMODE" in text|snapshot|screenshot) ;; *) echo "view 模式必须是 text、snapshot 或 screenshot" >&2; exit 2 ;; esac
        [ $# -gt 0 ] && shift
        _TPATH=\${1:-}
        if [ $# -gt 1 ]; then
          echo "用法：cosyee-browser [--profile <身份 id>] tabs view <targetId> [text|snapshot|screenshot] [路径]" >&2; exit 2
        fi
        if [ -n "$_TPATH" ]; then
          if [ "$_TMODE" != screenshot ]; then
            echo "只有 screenshot 支持输出路径" >&2; exit 2
          fi
          if command -v cygpath >/dev/null 2>&1; then
            _TPATH=$(cygpath -am -- "$_TPATH") || exit 2
          else
            case "$_TPATH" in /*) ;; *) _TPATH="$(pwd -P)/$_TPATH" ;; esac
          fi
        fi
        _TID_ESC=$(_json_esc "$_TID")
        _TMODE_ESC=$(_json_esc "$_TMODE")
        _REQ_BODY=$(mktemp 2>/dev/null || printf '%s' "\${TMPDIR:-/tmp}/cosyee-browser-req-$$.in")
        if [ -n "$_TPATH" ]; then
          _TPATH_ESC=$(_json_esc "$_TPATH")
          printf '{"profile":"%s","caller":"%s","targetId":"%s","mode":"%s","path":"%s"}' "$_TPROF" "$_TCALLER_ESC" "$_TID_ESC" "$_TMODE_ESC" "$_TPATH_ESC" > "$_REQ_BODY"
        else
          printf '{"profile":"%s","caller":"%s","targetId":"%s","mode":"%s"}' "$_TPROF" "$_TCALLER_ESC" "$_TID_ESC" "$_TMODE_ESC" > "$_REQ_BODY"
        fi
        _api /api/browser/agent/tabs/view -X POST -H 'content-type: application/json' --data-binary "@$_REQ_BODY"
        rm -f "$_REQ_BODY"
        ;;
      *)
        echo "用法：cosyee-browser [--profile <身份 id>] tabs <list|give|take|view> …" >&2; exit 2
        ;;
    esac
    if [ "$_CURL_RC" -ne 0 ]; then
      rm -f "$_API_BODY"
      exit "$_CURL_RC"
    fi
    case "$_HTTP_CODE" in
      2??) cat "$_API_BODY"; rm -f "$_API_BODY"; exit 0 ;;
      *) cat "$_API_BODY" >&2; rm -f "$_API_BODY"; exit 22 ;;
    esac ;;
  skills) HOME="$AB_HOME" USERPROFILE="$AB_HOME" exec "$BIN" "$@" ;;
  close|quit|exit)
    echo "不要关闭内置浏览器：用户正在浏览器面板里看着它。用完留着即可（空闲 1 小时自动退出）。" >&2; exit 2 ;;
  install|upgrade)
    echo "内置浏览器的安装和更新由本应用管理，请让用户在应用里操作。" >&2; exit 2 ;;
esac

# 启动参数由本脚本固定：命令里再带这些会让浏览器重启、面板断开，或者开到别的浏览器上
for a in "$@"; do
  case "$a" in
    --session|--session=*|--namespace|--namespace=*|--profile|--profile=*|--user-agent|--user-agent=*|--idle-timeout|--idle-timeout=*|--cdp|--cdp=*|--auto-connect|--headed|--executable-path|--executable-path=*|--restore|--restore=*|--args|--args=*)
      echo "不要带 \${a}：会话、身份和启动参数由 cosyee-browser 固定（换身份用开头的 --profile <id>）。" >&2; exit 2 ;;
  esac
done

if [ "$PROFILE" = default ]; then
  SESSION=cosyee
elif printf '%s' "$PROFILE" | grep -Eq '^[0-9a-f]{8}$' && grep -q "\\"$PROFILE\\"" "$DATA/profiles.json" 2>/dev/null; then
  SESSION="cosyee-$PROFILE"
else
  echo "没有这个身份：\${PROFILE}（cosyee-browser profiles 列出可用的；新身份只能由用户在面板里建）" >&2; exit 2
fi

CALLER=$(printf '%s' "\${COSYEE_BROWSER_CALLER:-}" | tr -cd 'A-Za-z0-9_-' | cut -c1-24)
if [ "$1" = handoff ]; then
  shift
  [ -n "$CALLER" ] && [ $# -gt 0 ] || { echo "请在主会话提供要用户做的具体步骤" >&2; exit 2; }
  _REQ_BODY=$(mktemp) || exit 2
  {
    printf '{"profile":"%s","caller":"%s","steps":[' "$PROFILE" "$CALLER"
    sep=
    for step in "$@"; do
      printf '%s"%s"' "$sep" "$(_json_esc "$step")"
      sep=,
    done
    printf ']}'
  } > "$_REQ_BODY"
  _api /api/browser/handoff -X POST -H 'content-type: application/json' --data-binary "@$_REQ_BODY"
  rm -f "$_REQ_BODY"
  if [ "$_HTTP_CODE" = 200 ]; then
    rm -f "$_API_BODY"
    echo "已交给用户处理，请结束本轮回复，等待用户点「继续」"
    exit 0
  fi
  cat "$_API_BODY" >&2
  rm -f "$_API_BODY"
  [ "$_HTTP_CODE" = 409 ] && exit 7
  exit 22
fi
if [ -n "$_OPEN_URL" ]; then
  (
    _HINT=1
    _api /api/browser/agent/profiles/resolve --max-time 0.4 -G --data-urlencode "url=$_OPEN_URL" --data-urlencode format=text --data-urlencode hint=1
    if [ "$_CURL_RC" = 0 ] && [ "$_HTTP_CODE" = 200 ]; then grep '^\\[profile\\] ' "$_API_BODY"; fi
    rm -f "$_API_BODY"
  ) >&2 2>/dev/null
fi
_api /api/browser/agent/cdp -G --data-urlencode "profile=$PROFILE" --data-urlencode "caller=$CALLER"
if [ "$_CURL_RC" -ne 0 ]; then
  rm -f "$_API_BODY"
  echo "连接本机服务失败，拿不到内置浏览器的调试地址。" >&2
  exit 5
fi
if [ "$_HTTP_CODE" = 409 ]; then
  [ -s "$_API_BODY" ] && printf '%s\\n' "$(cat "$_API_BODY")" >&2
  rm -f "$_API_BODY"
  exit 7
fi
if [ "$_HTTP_CODE" != 200 ]; then
  [ -s "$_API_BODY" ] && printf '%s\\n' "$(cat "$_API_BODY")" >&2
  rm -f "$_API_BODY"
  echo "拿不到内置浏览器的调试地址（HTTP $_HTTP_CODE）。" >&2
  exit 5
fi
CDP=$(tr -d ' \\r\\n' < "$_API_BODY")
rm -f "$_API_BODY"
case "$CDP" in
  ws://127.0.0.1:*|ws://localhost:*) ;;
  *) echo "拿不到内置浏览器的调试地址（返回值异常）。" >&2; exit 5 ;;
esac

if [ -n "$CALLER" ]; then
  CSESSION="$SESSION-c-$CALLER"
  # 登记子会话，面板据此把它开的标签页显示成「子代理」标签（委派结束时服务端清理）
  (umask 077; mkdir -p "$DATA/callers" && : > "$DATA/callers/$CSESSION") 2>/dev/null
  _ab() {
    _X=; [ "$1" = --exec ] && { _X=exec; shift; }
    HOME="$AB_HOME" USERPROFILE="$AB_HOME" $_X "$BIN" --namespace cosyee --session "$CSESSION" --cdp "$CDP" --pin-tab --idle-timeout 1h --input-mode human "$@"
  }
else
  _ab() {
    _X=; [ "$1" = --exec ] && { _X=exec; shift; }
    HOME="$AB_HOME" USERPROFILE="$AB_HOME" $_X "$BIN" --namespace cosyee --session "$SESSION" --cdp "$CDP" --idle-timeout 1h --input-mode human "$@"
  }
fi

${HUMAN_INPUT_SH}`;
}

function browserSkillVars(wrapper: string, platform: NodeJS.Platform): Record<string, string> {
  return {
    SKILL_NAME,
    W: agentCommand({ mjs: wrapper + '.mjs', fallback: shq(wrapper) }),
    KEY: platform === 'darwin' ? '⇧⌘P' : 'Ctrl+Shift+P',
  };
}

/** SKILL.md：内置浏览器的能力、元素引用的写法、身份与登录、常见场景；细节软引用官方文档 */
export function skillMarkdown(wrapper: string, platform: NodeJS.Platform): string {
  return fillTemplate(readSkillAsset('browser'), browserSkillVars(wrapper, platform));
}

/** 生成（或刷新）插件，返回插件目录；给 claude --plugin-dir 用 */
export function ensureBrowserPlugin(o: BrowserPluginOptions): string {
  const platform = o.platform ?? process.platform;
  const wrapper = path.join(o.pluginDir, 'bin', 'cosyee-browser');
  const bin = o.install.binPath();
  const rawApiFile = o.agentApiFile !== undefined ? o.agentApiFile : defaultAgentApiFile();
  const agentApiFile = rawApiFile ? posixPath(rawApiFile, platform) : null;
  const agentHome = posixPath(o.agentHome ?? os.homedir(), platform);
  const envelopeScript = path.join(o.pluginDir, 'bin', 'cosyee-browser-envelope.mjs');
  const paths: WrapperPaths = {
    ...(o.vmMode && { vmMode: true }),
    bin: bin ? posixPath(bin, platform) : null,
    dataDir: posixPath(o.dataDir, platform),
    skillsDir: posixPath(o.install.skillsDir(), platform),
    agentHome,
    agentApiFile,
    envelope: {
      nodeBin: posixPath(o.nodePath ?? process.execPath, platform),
      script: posixPath(envelopeScript, platform),
      isElectron: o.isElectron ?? Boolean(process.versions.electron),
    },
  };
  writeIfChanged(envelopeScript, browserEnvelopeScript(agentApiFile), 0o644);
  writeIfChanged(wrapper + '.mjs', browserCliSource(paths, HUMAN_FILL_JS, HUMAN_TYPE_JS), 0o644);
  writeIfChanged(wrapper, wrapperScript(paths), 0o755);
  writeIfChanged(
    path.join(o.pluginDir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: PLUGIN_NAME, description: '内置浏览器', version: '1.0.0' }, null, 2) + '\n',
    0o644,
  );
  renderSkillDir({
    dir: 'browser',
    target: path.join(o.pluginDir, 'skills', SKILL_NAME),
    vars: browserSkillVars(posixPath(wrapper, platform), platform),
    footer: o.evolveFooter,
  });
  return o.pluginDir;
}
