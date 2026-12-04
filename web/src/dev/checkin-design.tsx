// 签到与工具箱设计稿开发页（?dev=checkin-design）
// 供对比挑选：工具箱图标、签到图标、工具箱下拉切换方式、会话置顶图标、签到浮层三种布局、控件中性色风格（S-A / S-B）。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../ui/icons/Icon';
import '../ui/layout/AppShell.css';

type ControlStyle = 'sa' | 'sb';

/* ───── 公共 SVG 图标封装（统一 16×16 画布、1.4 线宽、圆头圆角） ───── */
function SvgIcon({
  size = 16,
  className,
  children,
}: {
  size?: number;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: 'none', display: 'block' }}
    >
      {children}
    </svg>
  );
}

/* ───── 区块 1：工具箱图标路径 ───── */
function ToolboxIcon({ variant, size = 16 }: { variant: 'T1' | 'T2' | 'T3'; size?: number }) {
  if (variant === 'T1') {
    // T1 工具箱：微调 y 从 5.5→5.2、宽 11.6，使整体纵横光学重心与地球/两步验证对齐
    return (
      <SvgIcon size={size}>
        <rect x="2.2" y="5.2" width="11.6" height="8" rx="1.6" />
        <path d="M6 5.2V3.8a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.4" />
        <path d="M2.2 8.6h4.4M9.4 8.6h4.4" />
        <rect x="6.6" y="7.6" width="2.8" height="2" rx=".6" />
      </SvgIcon>
    );
  }
  if (variant === 'T2') {
    // T2 应用格：3 个圆角小格 + 右下加号，2.5–13.5 居中
    return (
      <SvgIcon size={size}>
        <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.3" />
        <rect x="9" y="2.5" width="4.5" height="4.5" rx="1.3" />
        <rect x="2.5" y="9" width="4.5" height="4.5" rx="1.3" />
        <path d="M11.25 9.2v4.1M9.2 11.25h4.1" />
      </SvgIcon>
    );
  }
  // T3 收纳盒：微调整体上移 0.4px（y 3.6–13.1），避免重心偏沉
  return (
    <SvgIcon size={size}>
      <path d="M2.5 9.1 4 3.6h8l1.5 5.5v2.5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z" />
      <path d="M2.5 9.1h3l.8 1.5h3.4l.8-1.5h3" />
    </SvgIcon>
  );
}

/* ───── 区块 2：签到图标路径 ───── */
function CheckinIcon({ variant, size = 16 }: { variant: 'C1' | 'C2' | 'C3'; size?: number }) {
  if (variant === 'C1') {
    // C1 日历打勾：顶部挂环缩短为 y 2.1–4.6，避免扎进横线太深
    return (
      <SvgIcon size={size}>
        <rect x="2.5" y="3.5" width="11" height="10" rx="1.8" />
        <path d="M5.5 2.1v2.5M10.5 2.1v2.5M2.5 7h11" />
        <path d="M5.8 10.2l1.5 1.5 2.9-3" />
      </SvgIcon>
    );
  }
  if (variant === 'C2') {
    // C2 火焰（连续签到）：外焰饱满微偏左回勾 + 内焰独立水滴，留足负空间防 16px 糊团
    return (
      <SvgIcon size={size}>
        <path d="M8.5 2.1c.2 2.2 2.2 3.3 3.2 5 .8 1.4.8 3.2-.2 4.6-1 1.4-2.4 2-3.7 2-2.4 0-4.3-1.8-4.3-4.3 0-1.6.7-3 1.7-4 .2 1 .8 1.6 1.5 1.7-.3-1.9.4-3.8 1.8-5z" />
        <path d="M8.1 8.6c.9.8 1.3 1.5 1.3 2.2a1.45 1.45 0 0 1-2.9 0c0-.7.6-1.4 1.6-2.2z" />
      </SvgIcon>
    );
  }
  // C3 积分币：硬币 + 右上星芒
  return (
    <SvgIcon size={size}>
      <circle cx="7" cy="9" r="4.5" />
      <path d="M7 7.2v3.6" />
      <path d="M12.5 1.8v3.4M10.8 3.5h3.4" />
    </SvgIcon>
  );
}

/* ───── 区块 3：移到顶栏 / 收进工具箱图标 ───── */
function MoveToTopbarIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M3 3h10M8 13V6M5 9l3-3 3 3" />
    </SvgIcon>
  );
}

function MoveToToolboxIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M8 2v7M5 6l3 3 3-3" />
      <path d="M2.5 10v2a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5v-2" />
    </SvgIcon>
  );
}

/* ───── 区块 4a：会话置顶新图标 ───── */
function PinCandidateIcon({
  variant,
  pinned,
  size = 16,
}: {
  variant: 'S1' | 'S2' | 'S3';
  pinned: boolean;
  size?: number;
}) {
  if (variant === 'S1') {
    return (
      <SvgIcon size={size}>
        <path d="M3.5 2.5h9M8 13.5v-8M4.8 8.7 8 5.5l3.2 3.2" />
      </SvgIcon>
    );
  }
  if (variant === 'S2') {
    return (
      <SvgIcon size={size}>
        <path d="M4.5 2.5h7v11L8 11l-3.5 2.5z" fill={pinned ? 'currentColor' : 'none'} />
      </SvgIcon>
    );
  }
  return (
    <SvgIcon size={size}>
      <path
        d="M8 2.3l1.75 3.55 3.9.57-2.82 2.75.67 3.88L8 11.22l-3.5 1.83.67-3.88-2.82-2.75 3.9-.57z"
        fill={pinned ? 'currentColor' : 'none'}
      />
    </SvgIcon>
  );
}

/* ───── 签到面板内用小火焰 & 描边动画对勾 ───── */
function StreakFlame({ size = 13, active }: { size?: number; active: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{
        flex: 'none',
        color: active ? 'var(--text-2)' : 'var(--text-3)',
        opacity: active ? 1 : 0.5,
      }}
    >
      <path d="M8.5 2.1c.2 2.2 2.2 3.3 3.2 5 .8 1.4.8 3.2-.2 4.6-1 1.4-2.4 2-3.7 2-2.4 0-4.3-1.8-4.3-4.3 0-1.6.7-3 1.7-4 .2 1 .8 1.6 1.5 1.7-.3-1.9.4-3.8 1.8-5z" />
      <path d="M8.1 8.6c.9.8 1.3 1.5 1.3 2.2a1.45 1.45 0 0 1-2.9 0c0-.7.6-1.4 1.6-2.2z" />
    </svg>
  );
}

function AnimatedCheck({
  size = 12,
  animate,
  className,
}: {
  size?: number;
  animate?: boolean;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`${animate ? 'cd-check-draw ' : ''}${className ?? ''}`.trim() || undefined}
      style={{ flex: 'none', display: 'block' }}
    >
      <path d="M3.2 8.4l3.1 3.1 6.5-6.8" />
    </svg>
  );
}

/* ───── 控件风格切换条（S-A 单色反白 vs S-B 描边幽灵） ───── */
function ControlStyleBar({
  value,
  onChange,
}: {
  value: ControlStyle;
  onChange: (next: ControlStyle) => void;
}) {
  return (
    <div className="cd-style-bar" role="group" aria-label="控件风格切换">
      <span className="cd-style-bar__lbl">控件风格</span>
      <div className="cd-seg">
        <button
          type="button"
          className={`cd-seg__btn${value === 'sa' ? ' is-on' : ''}`}
          aria-pressed={value === 'sa'}
          onClick={() => onChange('sa')}
        >
          S-A 单色反白
        </button>
        <button
          type="button"
          className={`cd-seg__btn${value === 'sb' ? ' is-on' : ''}`}
          aria-pressed={value === 'sb'}
          onClick={() => onChange('sb')}
        >
          S-B 描边幽灵
        </button>
      </div>
    </div>
  );
}

/* ───── 迷你开关（26×15，无光晕无阴影，跟随 data-style="sa|sb"） ───── */
function MiniSwitch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`cd-switch${checked ? ' is-on' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
    >
      <span className="cd-switch__thumb" />
    </button>
  );
}

/* ───── Mock 数据与类型 ───── */
type CheckinStatus = 'signed' | 'unsigned' | 'loading' | 'failed';

interface MockAccount {
  id: string;
  name: string;
  initial: string;
  status: CheckinStatus;
  streak: number;
  weekProgress: boolean[]; // 一~日，今天=周二(索引 1)
  totalPoints: number;
  todayPoints: number;
  auto: boolean;
  nextAuto?: string;
  justSigned?: boolean;
}

const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日'];
const TODAY_INDEX = 1; // 周二

function createInitialAccounts(): MockAccount[] {
  return [
    {
      id: 'shinian',
      name: '拾年',
      initial: '拾',
      status: 'signed',
      streak: 9,
      weekProgress: [true, true, false, false, false, false, false],
      totalPoints: 900,
      todayPoints: 100,
      auto: true,
    },
    {
      id: 'sky',
      name: 'Sky',
      initial: 'S',
      status: 'signed',
      streak: 18,
      weekProgress: [true, true, false, false, false, false, false],
      totalPoints: 1800,
      todayPoints: 100,
      auto: true,
    },
    {
      id: 'cangsong',
      name: '苍松翠柏',
      initial: '苍',
      status: 'signed',
      streak: 1,
      weekProgress: [false, true, false, false, false, false, false],
      totalPoints: 100,
      todayPoints: 100,
      auto: false,
    },
    {
      id: 'huanle',
      name: '欢乐',
      initial: '欢',
      status: 'unsigned',
      streak: 0,
      weekProgress: [false, false, false, false, false, false, false],
      totalPoints: 0,
      todayPoints: 0,
      auto: true,
      nextAuto: '14:32',
    },
  ];
}

/* ───── 签到状态操作控件（四态复用，跟随 data-style="sa|sb"） ───── */
function AccountAction({
  acc,
  onSign,
}: {
  acc: MockAccount;
  onSign: (id: string) => void;
}) {
  if (acc.status === 'signed') {
    return (
      <span className="cd-status-signed">
        <AnimatedCheck size={12} animate={acc.justSigned} className="cd-status-signed__ic" />
        <span>已签到</span>
      </span>
    );
  }
  if (acc.status === 'loading') {
    return (
      <button type="button" className="cd-btn-sign is-loading" disabled aria-label="签到中">
        <span className="cd-spinner" aria-hidden="true" />
      </button>
    );
  }
  if (acc.status === 'failed') {
    return (
      <button
        type="button"
        className="cd-btn-retry"
        onClick={() => onSign(acc.id)}
      >
        失败 · 重试
      </button>
    );
  }
  return (
    <button
      type="button"
      className="cd-btn-sign"
      onClick={() => onSign(acc.id)}
    >
      签到
    </button>
  );
}

/* ───── 区块 4b：三种签到浮层布局 ───── */
function CheckinLayoutL1({
  accounts,
  onSign,
  onToggleAuto,
}: {
  accounts: MockAccount[];
  onSign: (id: string) => void;
  onToggleAuto: (id: string, next: boolean) => void;
}) {
  const signedCount = accounts.filter((a) => a.status === 'signed').length;
  const todayTotal = accounts.reduce((sum, a) => sum + a.todayPoints, 0);
  const nextAutoAcc = accounts.find((a) => a.status !== 'signed' && a.auto && a.nextAuto);

  return (
    <div className="cd-pop cd-checkin-pop">
      <div className="cd-pop__head">
        <div className="cd-pop__title-group">
          <div className="cd-pop__title">每日签到</div>
          <div className="cd-pop__sub">Buddy 加油站 · 第 10 季 · 截至 12/31</div>
        </div>
        <div className="cd-summary-pill">
          <span className="cd-num">今日 {signedCount}/{accounts.length}</span>
          <span className="cd-summary-pill__sep">·</span>
          <span className="cd-summary-pill__pts cd-num">+{todayTotal}</span>
        </div>
      </div>

      <div className="cd-l1-body">
        {accounts.map((acc) => (
          <div key={acc.id} className={`cd-l1-card${acc.status === 'unsigned' ? ' is-pending' : ''}`}>
            <div className="cd-l1-row1">
              <span className="cd-av">{acc.initial}</span>
              <span className="cd-l1-name">{acc.name}</span>
              <div className="cd-l1-controls">
                <label className="cd-auto-inline" title="自动签到">
                  <span>自动</span>
                  <MiniSwitch
                    checked={acc.auto}
                    onChange={(next) => onToggleAuto(acc.id, next)}
                    label={`${acc.name}自动签到`}
                  />
                </label>
                <div className="cd-l1-act">
                  <AccountAction acc={acc} onSign={onSign} />
                </div>
              </div>
            </div>

            <div className="cd-l1-row2">
              <span className="cd-streak">
                <StreakFlame size={12} active={acc.streak > 0} />
                <span className="cd-num">连续 {acc.streak} 天</span>
              </span>
              <div className="cd-week-dots" aria-label="本周签到进度">
                {acc.weekProgress.map((done, i) => {
                  const isToday = i === TODAY_INDEX;
                  const isFuture = i > TODAY_INDEX;
                  return (
                    <span key={WEEK_LABELS[i]} className="cd-wdot-col">
                      <span className={`cd-wdot-lbl${isToday ? ' is-today' : ''}`}>{WEEK_LABELS[i]}</span>
                      <span
                        className={`cd-wdot${done ? ' is-done' : ''}${isToday ? ' is-today' : ''}${isFuture ? ' is-future' : ''}`}
                        title={`周${WEEK_LABELS[i]}${done ? '（已签）' : isToday ? '（今天）' : ''}`}
                      />
                    </span>
                  );
                })}
              </div>
              <span className="cd-total-pts cd-num">累计 {acc.totalPoints}</span>
            </div>
          </div>
        ))}
      </div>

      <div className="cd-pop__foot">
        <span className="cd-pop__foot-main cd-num">
          {nextAutoAcc ? `下一次自动签到：${nextAutoAcc.name} ${nextAutoAcc.nextAuto}` : '今日账号已全部完成签到'}
        </span>
        <span className="cd-pop__foot-sub">账号间隔 10–15 分钟</span>
      </div>
    </div>
  );
}

function CheckinLayoutL2({
  accounts,
  onSign,
  onToggleAuto,
}: {
  accounts: MockAccount[];
  onSign: (id: string) => void;
  onToggleAuto: (id: string, next: boolean) => void;
}) {
  const signedCount = accounts.filter((a) => a.status === 'signed').length;
  const todayTotal = accounts.reduce((sum, a) => sum + a.todayPoints, 0);
  const nextAutoAcc = accounts.find((a) => a.status !== 'signed' && a.auto && a.nextAuto);
  const r = 19;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - signedCount / accounts.length);

  return (
    <div className="cd-pop cd-checkin-pop">
      <div className="cd-l2-head">
        <div className="cd-l2-ring" aria-label={`今日进度 ${signedCount}/${accounts.length}`}>
          <svg width="46" height="46" viewBox="0 0 46 46">
            <circle cx="23" cy="23" r={r} className="cd-l2-ring__track" />
            <circle
              cx="23"
              cy="23"
              r={r}
              className="cd-l2-ring__arc"
              strokeDasharray={circ}
              strokeDashoffset={dashOffset}
            />
          </svg>
          <span className="cd-l2-ring__txt cd-num">
            {signedCount}/{accounts.length}
          </span>
        </div>
        <div className="cd-l2-head-info">
          <div className="cd-l2-head-title cd-num">今日已领 {todayTotal} 积分</div>
          <div className="cd-pop__sub">Buddy 加油站 · 第 10 季 · 截至 12/31</div>
        </div>
      </div>

      <div className="cd-l2-list">
        {accounts.map((acc) => (
          <div key={acc.id} className="cd-l2-row">
            <span className="cd-av is-sm">{acc.initial}</span>
            <span className="cd-l2-name">{acc.name}</span>
            <span className="cd-l2-streak cd-num" title={`连续 ${acc.streak} 天`}>
              <StreakFlame size={12} active={acc.streak > 0} />
              <span>{acc.streak}</span>
            </span>
            <div className="cd-l2-sqdots" aria-label="本周进度">
              {acc.weekProgress.map((done, i) => (
                <span
                  key={WEEK_LABELS[i]}
                  className={`cd-sqdot${done ? ' is-done' : ''}${i === TODAY_INDEX ? ' is-today' : ''}${i > TODAY_INDEX ? ' is-future' : ''}`}
                />
              ))}
            </div>
            <MiniSwitch
              checked={acc.auto}
              onChange={(next) => onToggleAuto(acc.id, next)}
              label={`${acc.name}自动签到`}
            />
            <div className="cd-l2-act">
              <AccountAction acc={acc} onSign={onSign} />
            </div>
          </div>
        ))}
      </div>

      <div className="cd-pop__foot">
        <span className="cd-pop__foot-main cd-num">
          {nextAutoAcc ? `下次自动：${nextAutoAcc.name} ${nextAutoAcc.nextAuto}` : '今日已全部签到'}
        </span>
        <span className="cd-pop__foot-sub">间隔 10–15 分钟</span>
      </div>
    </div>
  );
}

function CheckinLayoutL3({
  accounts,
  onSign,
  onToggleAuto,
}: {
  accounts: MockAccount[];
  onSign: (id: string) => void;
  onToggleAuto: (id: string, next: boolean) => void;
}) {
  const signedCount = accounts.filter((a) => a.status === 'signed').length;
  const todayTotal = accounts.reduce((sum, a) => sum + a.todayPoints, 0);
  const grandTotal = accounts.reduce((sum, a) => sum + a.totalPoints, 0);
  const nextAutoAcc = accounts.find((a) => a.status !== 'signed' && a.auto && a.nextAuto);

  return (
    <div className="cd-pop cd-checkin-pop">
      <div className="cd-pop__head">
        <div className="cd-pop__title-group">
          <div className="cd-pop__title">每日签到</div>
          <div className="cd-pop__sub">Buddy 加油站 · 第 10 季 · 截至 12/31</div>
        </div>
        <span className="cd-l3-badge cd-num">今日 {signedCount}/{accounts.length}</span>
      </div>

      <div className="cd-l3-table">
        <div className="cd-l3-tr cd-l3-tr--head">
          <span className="cd-l3-col-acc">账号</span>
          <div className="cd-l3-week">
            {WEEK_LABELS.map((d, i) => (
              <span key={d} className={`cd-l3-day${i === TODAY_INDEX ? ' is-today' : ''}`}>
                {d}
              </span>
            ))}
          </div>
          <span className="cd-l3-col-streak">连续</span>
          <span className="cd-l3-col-act">状态</span>
        </div>

        {accounts.map((acc) => (
          <div key={acc.id} className="cd-l3-tr">
            <div className="cd-l3-col-acc">
              <span className="cd-l3-acc-name">{acc.name}</span>
              <label className="cd-l3-auto">
                <MiniSwitch
                  checked={acc.auto}
                  onChange={(next) => onToggleAuto(acc.id, next)}
                  label={`${acc.name}自动签到`}
                />
                <span>自动</span>
              </label>
            </div>
            <div className="cd-l3-week">
              {acc.weekProgress.map((done, i) => (
                <span
                  key={WEEK_LABELS[i]}
                  className={`cd-l3-cell${done ? ' is-done' : ''}${i === TODAY_INDEX ? ' is-today' : ''}${i > TODAY_INDEX ? ' is-future' : ''}`}
                  title={`周${WEEK_LABELS[i]}`}
                >
                  {done ? <AnimatedCheck size={10} animate={acc.justSigned && i === TODAY_INDEX} /> : null}
                </span>
              ))}
            </div>
            <span className={`cd-l3-col-streak cd-num${acc.streak > 0 ? ' is-active' : ''}`}>
              {acc.streak}天
            </span>
            <div className="cd-l3-col-act">
              <AccountAction acc={acc} onSign={onSign} />
            </div>
          </div>
        ))}
      </div>

      <div className="cd-l3-summary">
        <div className="cd-l3-summary__top cd-num">
          <span>今日 +{todayTotal} 积分</span>
          <span>累计 {grandTotal.toLocaleString()}</span>
        </div>
        <div className="cd-l3-summary__sub cd-num">
          {nextAutoAcc
            ? `下一次自动签到：${nextAutoAcc.name} ${nextAutoAcc.nextAuto}（间隔 10–15 分钟）`
            : '今日已全部签到 · 账号间隔 10–15 分钟'}
        </div>
      </div>
    </div>
  );
}

/* ───── 区块 3 工具定义 ───── */
interface ToolItem {
  id: 'twofa' | 'browser' | 'checkin';
  name: string;
  inTopbar: boolean;
  unread?: boolean;
}

function ToolGlyph({ id, size = 16 }: { id: ToolItem['id']; size?: number }) {
  if (id === 'twofa') return <Icon name="twofa" size={size} />;
  if (id === 'browser') return <Icon name="globe" size={size} />;
  return <CheckinIcon variant="C1" size={size} />;
}

/* ───── 主页面 ───── */
export default function CheckinDesignPage() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q === 'light' || q === 'dark') return q;
    const attr = document.documentElement.dataset.theme;
    if (attr === 'light' || attr === 'dark') return attr;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
    return 'dark';
  });

  const [controlStyle, setControlStyle] = useState<ControlStyle>(() => {
    const q = new URLSearchParams(location.search).get('style')?.toLowerCase();
    return q === 'sb' || q === 's-b' ? 'sb' : 'sa';
  });

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // 监听外部（例如截图脚本 --theme-js 或 prefers-color-scheme）切换主题
  useEffect(() => {
    const el = document.documentElement;
    const obs = new MutationObserver(() => {
      const cur = el.dataset.theme;
      if (cur === 'dark' || cur === 'light') {
        setTheme((prev) => (prev === cur ? prev : cur));
      }
    });
    obs.observe(el, { attributes: true, attributeFilter: ['data-theme'] });

    const mq = window.matchMedia?.('(prefers-color-scheme: light)');
    const onMq = (e: MediaQueryListEvent) => {
      const q = new URLSearchParams(location.search).get('theme');
      if (q === 'light' || q === 'dark') return;
      setTheme(e.matches ? 'light' : 'dark');
    };
    mq?.addEventListener('change', onMq);

    return () => {
      obs.disconnect();
      mq?.removeEventListener('change', onMq);
    };
  }, []);

  // 区块 3：P1 开关状态
  const [p1Tools, setP1Tools] = useState<ToolItem[]>([
    { id: 'twofa', name: '两步验证', inTopbar: true },
    { id: 'browser', name: '内置浏览器', inTopbar: true },
    { id: 'checkin', name: '每日签到', inTopbar: false, unread: true },
  ]);
  const [p1Opened, setP1Opened] = useState<string | null>(null);

  // 区块 3：P2 分组移动状态（默认让「每日签到」保持悬停态以便静态截图可见）
  const [p2Tools, setP2Tools] = useState<ToolItem[]>([
    { id: 'twofa', name: '两步验证', inTopbar: true },
    { id: 'browser', name: '内置浏览器', inTopbar: true },
    { id: 'checkin', name: '每日签到', inTopbar: false, unread: true },
  ]);
  const [p2DemoHover, setP2DemoHover] = useState<ToolItem['id'] | null>('checkin');
  const [p2Opened, setP2Opened] = useState<string | null>(null);

  // 区块 4b：签到账号状态
  const [accounts, setAccounts] = useState<MockAccount[]>(() => createInitialAccounts());
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      timersRef.current.forEach((t) => window.clearTimeout(t));
    };
  }, []);

  const handleSign = (id: string) => {
    setAccounts((prev) =>
      prev.map((a) => (a.id === id ? { ...a, status: 'loading', justSigned: false } : a)),
    );
    const tid = window.setTimeout(() => {
      setAccounts((prev) =>
        prev.map((a) => {
          if (a.id !== id) return a;
          const nextWeek = [...a.weekProgress];
          nextWeek[TODAY_INDEX] = true;
          return {
            ...a,
            status: 'signed',
            streak: a.streak + 1,
            weekProgress: nextWeek,
            totalPoints: a.totalPoints + 100,
            todayPoints: 100,
            justSigned: true,
          };
        }),
      );
    }, 480);
    timersRef.current.push(tid);
  };

  const handleToggleAuto = (id: string, next: boolean) => {
    setAccounts((prev) => prev.map((a) => (a.id === id ? { ...a, auto: next } : a)));
  };

  const applyPreset = (preset: 'default' | 'loading' | 'failed' | 'all-signed') => {
    timersRef.current.forEach((t) => window.clearTimeout(t));
    timersRef.current = [];
    const base = createInitialAccounts();
    if (preset === 'loading') {
      base[3].status = 'loading';
    } else if (preset === 'failed') {
      base[3].status = 'failed';
    } else if (preset === 'all-signed') {
      base[3].status = 'signed';
      base[3].streak = 1;
      base[3].weekProgress[TODAY_INDEX] = true;
      base[3].totalPoints = 100;
      base[3].todayPoints = 100;
      base[3].justSigned = true;
    }
    setAccounts(base);
  };

  const toggleP1 = (id: ToolItem['id'], next: boolean) => {
    setP1Tools((prev) => prev.map((t) => (t.id === id ? { ...t, inTopbar: next } : t)));
  };

  const toggleP2 = (id: ToolItem['id']) => {
    setP2Tools((prev) => prev.map((t) => (t.id === id ? { ...t, inTopbar: !t.inTopbar } : t)));
    setP2DemoHover(null);
  };

  const p2TopbarItems = p2Tools.filter((t) => t.inTopbar);
  const p2BoxItems = p2Tools.filter((t) => !t.inTopbar);

  return (
    <div className="cd-page">
      <style>{PAGE_CSS}</style>

      {/* 吸顶页头 */}
      <header className="cd-header">
        <div className="cd-header__left">
          <h1 className="cd-header__title">工具箱与每日签到 · 设计稿对照</h1>
          <span className="cd-header__meta">令牌复用 tokens.css · 浮层基准 .cz-2fa-pop (360px) · 克制中性色控件</span>
        </div>
        <div className="cd-seg" role="group" aria-label="主题切换">
          <button
            type="button"
            className={`cd-seg__btn${theme === 'dark' ? ' is-on' : ''}`}
            onClick={() => setTheme('dark')}
          >
            深色
          </button>
          <button
            type="button"
            className={`cd-seg__btn${theme === 'light' ? ' is-on' : ''}`}
            onClick={() => setTheme('light')}
          >
            浅色
          </button>
        </div>
      </header>

      <main className="cd-main">
        {/* ═══════════════ 区块 1：工具箱图标候选 ═══════════════ */}
        <section className="cd-section" id="sec-toolbox-icons">
          <div className="cd-section__head">
            <span className="cd-section__num">01</span>
            <div>
              <h2 className="cd-section__title">工具箱图标候选</h2>
              <p className="cd-section__desc">
                放进模拟顶栏 [两步验证][地球][候选]，对照 16px / 18px 尺寸与普通 / 悬停 / 按下三态，检验线宽观感与光学居中。
              </p>
            </div>
          </div>

          <div className="cd-grid-3">
            {(
              [
                { id: 'T1', label: '工具箱', note: '工具盒与锁扣，语义最直接' },
                { id: 'T2', label: '应用格', note: '3 格 + 右下加号，偏扩展集合' },
                { id: 'T3', label: '收纳盒', note: '托盘收纳感，线条最简' },
              ] as const
            ).map((item) => (
              <div key={item.id} className="cd-card">
                <div className="cd-icon-zoom-row">
                  <div className="cd-icon-specimen" title="基准对照：两步验证 16px">
                    <Icon name="twofa" size={16} />
                    <span className="cd-icon-specimen__tag">基准 16</span>
                  </div>
                  <div className="cd-icon-specimen" title="基准对照：地球 16px">
                    <Icon name="globe" size={16} />
                    <span className="cd-icon-specimen__tag">基准 16</span>
                  </div>
                  <div className="cd-icon-specimen is-highlight" title={`${item.id} 16px`}>
                    <ToolboxIcon variant={item.id} size={16} />
                    <span className="cd-icon-specimen__tag">16px</span>
                  </div>
                  <div className="cd-icon-specimen is-highlight" title={`${item.id} 18px`}>
                    <ToolboxIcon variant={item.id} size={18} />
                    <span className="cd-icon-specimen__tag">18px</span>
                  </div>
                </div>

                <div className="cd-topbar-list">
                  {([
                    { key: 'normal', label: '普通 16px', size: 16, cls: '' },
                    { key: 'normal18', label: '普通 18px', size: 18, cls: '' },
                    { key: 'hover', label: '悬停', size: 18, cls: 'is-hover' },
                    { key: 'pressed', label: '按下', size: 18, cls: 'is-pressed' },
                  ] as const).map((st) => (
                    <div key={st.key} className="cd-topbar-sim">
                      <span className="cd-topbar-sim__lbl">{st.label}</span>
                      <div className="cz-shell__trail cd-trail-reset">
                        <button type="button" className="cz-shell__expand" aria-label="两步验证">
                          <Icon name="twofa" size={st.size} />
                        </button>
                        <button type="button" className="cz-shell__expand" aria-label="内置浏览器">
                          <Icon name="globe" size={st.size} />
                        </button>
                        <button
                          type="button"
                          className={`cz-shell__expand cd-sim-btn ${st.cls}`}
                          aria-label={item.label}
                          aria-pressed={st.key === 'pressed'}
                        >
                          <ToolboxIcon variant={item.id} size={st.size} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="cd-caption">
                  <span className="cd-caption__code">{item.id}</span>
                  <span className="cd-caption__name">{item.label}</span>
                  <span className="cd-caption__note">{item.note}</span>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* ═══════════════ 区块 2：签到图标候选 ═══════════════ */}
        <section className="cd-section" id="sec-checkin-icons">
          <div className="cd-section__head">
            <span className="cd-section__num">02</span>
            <div>
              <h2 className="cd-section__title">签到图标候选</h2>
              <p className="cd-section__desc">
                同时展示顶栏（16px / 18px）、工具箱菜单行，以及「今日未签」提醒态（右上角 6px 警告色 --warn 圆点 + 1.5px 背景色描边）。
              </p>
            </div>
          </div>

          <div className="cd-grid-3">
            {(
              [
                { id: 'C1', label: '日历打勾', note: '每日打卡直观，识别成本最低' },
                { id: 'C2', label: '火焰', note: '强调连续签到，双笔外焰+内焰' },
                { id: 'C3', label: '积分币', note: '硬币+星芒，突出积分奖励' },
              ] as const
            ).map((item) => (
              <div key={item.id} className="cd-card">
                <div className="cd-icon-zoom-row">
                  <div className="cd-icon-specimen is-highlight">
                    <CheckinIcon variant={item.id} size={16} />
                    <span className="cd-icon-specimen__tag">16px</span>
                  </div>
                  <div className="cd-icon-specimen is-highlight">
                    <CheckinIcon variant={item.id} size={18} />
                    <span className="cd-icon-specimen__tag">18px</span>
                  </div>
                  <div className="cd-icon-specimen is-highlight">
                    <span className="cd-dot-anchor">
                      <CheckinIcon variant={item.id} size={18} />
                      <span className="cd-unread-dot" />
                    </span>
                    <span className="cd-icon-specimen__tag">未签</span>
                  </div>
                </div>

                <div className="cd-topbar-list">
                  <div className="cd-topbar-sim">
                    <span className="cd-topbar-sim__lbl">顶栏常规</span>
                    <div className="cz-shell__trail cd-trail-reset">
                      <button type="button" className="cz-shell__expand" aria-label="两步验证">
                        <Icon name="twofa" size={18} />
                      </button>
                      <button type="button" className="cz-shell__expand" aria-label="内置浏览器">
                        <Icon name="globe" size={18} />
                      </button>
                      <button type="button" className="cz-shell__expand" aria-label={item.label}>
                        <CheckinIcon variant={item.id} size={18} />
                      </button>
                    </div>
                  </div>

                  <div className="cd-topbar-sim">
                    <span className="cd-topbar-sim__lbl">今日未签</span>
                    <div className="cz-shell__trail cd-trail-reset">
                      <button type="button" className="cz-shell__expand" aria-label="两步验证">
                        <Icon name="twofa" size={18} />
                      </button>
                      <button type="button" className="cz-shell__expand" aria-label="内置浏览器">
                        <Icon name="globe" size={18} />
                      </button>
                      <button type="button" className="cz-shell__expand cd-btn-dot-host" aria-label={`${item.label}（今日未签）`}>
                        <span className="cd-dot-anchor">
                          <CheckinIcon variant={item.id} size={18} />
                          <span className="cd-unread-dot is-elev" />
                        </span>
                      </button>
                    </div>
                  </div>

                  <div className="cd-menu-row-preview">
                    <span className="cd-dot-anchor">
                      <CheckinIcon variant={item.id} size={16} />
                      <span className="cd-unread-dot is-menu" />
                    </span>
                    <span className="cd-menu-row-preview__name">每日签到</span>
                    <span className="cd-menu-row-preview__tag">今日未签</span>
                  </div>
                </div>

                <div className="cd-caption">
                  <span className="cd-caption__code">{item.id}</span>
                  <span className="cd-caption__name">{item.label}</span>
                  <span className="cd-caption__note">{item.note}</span>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* ═══════════════ 区块 3：工具箱下拉菜单 + 切换方式 ═══════════════ */}
        <section className="cd-section" id="sec-toolbox-menu" data-style={controlStyle}>
          <div className="cd-section__head cd-section__head--wrap">
            <div className="cd-section__head-main">
              <span className="cd-section__num">03</span>
              <div>
                <h2 className="cd-section__title">工具箱下拉菜单与「放顶栏 / 收进工具箱」切换方式</h2>
                <p className="cd-section__desc">
                  宽 244px，复用 .cz-2fa-pop 磨砂玻璃基准。点击行本身打开工具，右侧控件决定是否常驻顶栏。
                </p>
              </div>
            </div>
            <ControlStyleBar value={controlStyle} onChange={setControlStyle} />
          </div>

          <div className="cd-grid-2">
            {/* P1 开关 */}
            <div className="cd-card cd-menu-stage">
              <div className="cd-topbar-anchor">
                <span className="cd-topbar-anchor__title">模拟顶栏右上角</span>
                <div className="cz-shell__trail cd-trail-reset">
                  {p1Tools
                    .filter((t) => t.inTopbar)
                    .map((t) => (
                      <button key={t.id} type="button" className="cz-shell__expand" aria-label={t.name}>
                        <span className="cd-dot-anchor">
                          <ToolGlyph id={t.id} size={18} />
                          {t.unread ? <span className="cd-unread-dot is-elev" /> : null}
                        </span>
                      </button>
                    ))}
                  <button
                    type="button"
                    className="cz-shell__expand"
                    aria-label="工具箱"
                    aria-pressed="true"
                  >
                    <ToolboxIcon variant="T1" size={18} />
                  </button>
                </div>
              </div>

              <div className="cd-pop cd-dropdown">
                <div className="cd-dropdown__list">
                  {p1Tools.map((tool) => (
                    <div
                      key={tool.id}
                      role="button"
                      tabIndex={0}
                      className={`cd-dropdown__row${p1Opened === tool.id ? ' is-selected' : ''}`}
                      onClick={() => setP1Opened(tool.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setP1Opened(tool.id);
                        }
                      }}
                    >
                      <span className="cd-dropdown__ic">
                        <span className="cd-dot-anchor">
                          <ToolGlyph id={tool.id} size={16} />
                          {tool.unread ? <span className="cd-unread-dot is-menu" /> : null}
                        </span>
                      </span>
                      <span className="cd-dropdown__name">{tool.name}</span>
                      <MiniSwitch
                        checked={tool.inTopbar}
                        onChange={(next) => toggleP1(tool.id, next)}
                        label={`${tool.name}显示在顶栏`}
                      />
                    </div>
                  ))}
                </div>
                <div className="cd-dropdown__foot">
                  开启后显示在顶栏
                  {p1Opened ? ` · 已打开：${p1Tools.find((t) => t.id === p1Opened)?.name}` : ''}
                </div>
              </div>

              <div className="cd-caption">
                <span className="cd-caption__code">P1</span>
                <span className="cd-caption__name">右侧迷你开关（26×15）</span>
                <span className="cd-caption__note">
                  当前风格：{controlStyle === 'sa' ? 'S-A 单色反白' : 'S-B 描边幽灵'}
                </span>
              </div>
            </div>

            {/* P2 分组移动 */}
            <div className="cd-card cd-menu-stage">
              <div className="cd-topbar-anchor">
                <span className="cd-topbar-anchor__title">模拟顶栏右上角</span>
                <div className="cz-shell__trail cd-trail-reset">
                  {p2TopbarItems.map((t) => (
                    <button key={t.id} type="button" className="cz-shell__expand" aria-label={t.name}>
                      <span className="cd-dot-anchor">
                        <ToolGlyph id={t.id} size={18} />
                        {t.unread ? <span className="cd-unread-dot is-elev" /> : null}
                      </span>
                    </button>
                  ))}
                  <button
                    type="button"
                    className="cz-shell__expand"
                    aria-label="工具箱"
                    aria-pressed="true"
                  >
                    <ToolboxIcon variant="T1" size={18} />
                  </button>
                </div>
              </div>

              <div
                className="cd-pop cd-dropdown"
                onMouseLeave={() => setP2DemoHover(null)}
              >
                <div className="cd-dropdown__group-lbl">顶栏</div>
                <div className="cd-dropdown__list">
                  {p2TopbarItems.length === 0 ? (
                    <div className="cd-dropdown__empty">暂无常驻顶栏工具</div>
                  ) : (
                    p2TopbarItems.map((tool) => (
                      <div
                        key={tool.id}
                        role="button"
                        tabIndex={0}
                        className={`cd-dropdown__row${p2DemoHover === tool.id ? ' is-demo-hover' : ''}${p2Opened === tool.id ? ' is-selected' : ''}`}
                        onClick={() => setP2Opened(tool.id)}
                        onMouseEnter={() => setP2DemoHover(null)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setP2Opened(tool.id);
                          }
                        }}
                      >
                        <span className="cd-dropdown__ic">
                          <span className="cd-dot-anchor">
                            <ToolGlyph id={tool.id} size={16} />
                            {tool.unread ? <span className="cd-unread-dot is-menu" /> : null}
                          </span>
                        </span>
                        <span className="cd-dropdown__name">{tool.name}</span>
                        <button
                          type="button"
                          className="cd-move-btn"
                          title="收进工具箱"
                          aria-label={`将${tool.name}收进工具箱`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleP2(tool.id);
                          }}
                        >
                          <MoveToToolboxIcon size={14} />
                        </button>
                      </div>
                    ))
                  )}
                </div>

                <div className="cd-dropdown__divider" />
                <div className="cd-dropdown__group-lbl">工具箱</div>
                <div className="cd-dropdown__list">
                  {p2BoxItems.length === 0 ? (
                    <div className="cd-dropdown__empty">已全部放到顶栏</div>
                  ) : (
                    p2BoxItems.map((tool) => (
                      <div
                        key={tool.id}
                        role="button"
                        tabIndex={0}
                        className={`cd-dropdown__row${p2DemoHover === tool.id ? ' is-demo-hover' : ''}${p2Opened === tool.id ? ' is-selected' : ''}`}
                        onClick={() => setP2Opened(tool.id)}
                        onMouseEnter={() => setP2DemoHover(null)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setP2Opened(tool.id);
                          }
                        }}
                      >
                        <span className="cd-dropdown__ic">
                          <span className="cd-dot-anchor">
                            <ToolGlyph id={tool.id} size={16} />
                            {tool.unread ? <span className="cd-unread-dot is-menu" /> : null}
                          </span>
                        </span>
                        <span className="cd-dropdown__name">{tool.name}</span>
                        <button
                          type="button"
                          className="cd-move-btn"
                          title="移到顶栏"
                          aria-label={`将${tool.name}移到顶栏`}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleP2(tool.id);
                          }}
                        >
                          <MoveToTopbarIcon size={14} />
                        </button>
                      </div>
                    ))
                  )}
                </div>

                <div className="cd-dropdown__foot cd-dropdown__foot--legend">
                  <span className="cd-legend-chip">
                    <MoveToTopbarIcon size={13} /> 移到顶栏
                  </span>
                  <span className="cd-legend-chip">
                    <MoveToToolboxIcon size={13} /> 收进工具箱
                  </span>
                  {p2Opened ? `· 已打开：${p2Tools.find((t) => t.id === p2Opened)?.name}` : ''}
                </div>
              </div>

              <div className="cd-caption">
                <span className="cd-caption__code">P2</span>
                <span className="cd-caption__name">分组移动（悬停淡入操作）</span>
                <span className="cd-caption__note">日常画面更安静，分组即位置</span>
              </div>
            </div>
          </div>
        </section>

        {/* ═══════════════ 区块 4a：会话「置顶」新图标候选 ═══════════════ */}
        <section className="cd-section" id="sec-pin-icons">
          <div className="cd-section__head">
            <span className="cd-section__num">4A</span>
            <div>
              <h2 className="cd-section__title">会话「置顶」新图标候选（替换现有图钉）</h2>
              <p className="cd-section__desc">
                在模拟侧栏会话行（标题「重构登录流程」+ 右侧操作图标）中对照未置顶（--text-3）与已置顶（--text）两态。
              </p>
            </div>
          </div>

          <div className="cd-grid-3">
            {(
              [
                { id: 'S1', label: '置顶箭头', note: '指向顶线，字面表达「置顶」' },
                { id: 'S2', label: '书签', note: '已置顶实心填充，轮廓干净' },
                { id: 'S3', label: '星标', note: '线性五角星，已置顶填充' },
              ] as const
            ).map((item) => (
              <div key={item.id} className="cd-card">
                <div className="cd-session-pair">
                  {/* 未置顶 */}
                  <div className="cd-session-row">
                    <span className="cd-session-row__dot" />
                    <div className="cd-session-row__text">
                      <span className="cd-session-row__title">重构登录流程</span>
                      <span className="cd-session-row__meta">未置顶态</span>
                    </div>
                    <div className="cd-session-row__acts">
                      <button type="button" className="cd-session-act" aria-label={`${item.label} 未置顶`}>
                        <PinCandidateIcon variant={item.id} pinned={false} size={15} />
                      </button>
                      <button type="button" className="cd-session-act is-muted" aria-label="重命名">
                        <Icon name="pencil" size={14} />
                      </button>
                      <button type="button" className="cd-session-act is-muted" aria-label="删除">
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                  </div>

                  {/* 已置顶 */}
                  <div className="cd-session-row is-pinned">
                    <span className="cd-session-row__dot is-active" />
                    <div className="cd-session-row__text">
                      <span className="cd-session-row__title">重构登录流程</span>
                      <span className="cd-session-row__meta">已置顶态</span>
                    </div>
                    <div className="cd-session-row__acts">
                      <button type="button" className="cd-session-act is-pinned" aria-label={`${item.label} 已置顶`}>
                        <PinCandidateIcon variant={item.id} pinned={true} size={15} />
                      </button>
                      <button type="button" className="cd-session-act is-muted" aria-label="重命名">
                        <Icon name="pencil" size={14} />
                      </button>
                      <button type="button" className="cd-session-act is-muted" aria-label="删除">
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="cd-caption">
                  <span className="cd-caption__code">{item.id}</span>
                  <span className="cd-caption__name">{item.label}</span>
                  <span className="cd-caption__note">{item.note}</span>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* ═══════════════ 区块 4b：签到浮层三种布局 ═══════════════ */}
        <section className="cd-section" id="sec-checkin-layouts">
          <div className="cd-section__head cd-section__head--wrap">
            <div className="cd-section__head-main">
              <span className="cd-section__num">4B</span>
              <div>
                <h2 className="cd-section__title">签到浮层三种布局（宽 360px）</h2>
                <p className="cd-section__desc">
                  中性色克制体系：去蓝去绿胶囊，点击「欢乐」签到体验转圈 → 200ms 对勾描边 → 已签到。
                </p>
              </div>
            </div>
            <div className="cd-b4-toolbar">
              <ControlStyleBar value={controlStyle} onChange={setControlStyle} />
              <div className="cd-preset-bar" role="group" aria-label="账号状态预设">
                <button type="button" className="cd-preset-btn" onClick={() => applyPreset('default')}>
                  默认（3/4）
                </button>
                <button type="button" className="cd-preset-btn" onClick={() => applyPreset('loading')}>
                  签到中
                </button>
                <button type="button" className="cd-preset-btn" onClick={() => applyPreset('failed')}>
                  失败重试
                </button>
                <button type="button" className="cd-preset-btn" onClick={() => applyPreset('all-signed')}>
                  全部已签
                </button>
              </div>
            </div>
          </div>

          {/* 开关与按钮四态直接对照条（用于快速对比 S-A vs S-B，亦便于 2.5× 放大细看） */}
          <div className="cd-specimen-strip" id="cd-controls-specimen">
            {([
              { key: 'sa', title: 'S-A 单色反白', sub: '推荐默认' },
              { key: 'sb', title: 'S-B 描边幽灵', sub: '极轻透明底' },
            ] as const).map((sp) => (
              <div key={sp.key} className="cd-specimen-row" data-style={sp.key}>
                <div className="cd-specimen-row__head">
                  <span className="cd-specimen-row__title">{sp.title}</span>
                  <span className="cd-specimen-row__sub">{sp.sub}</span>
                </div>
                <div className="cd-specimen-items">
                  <div className="cd-specimen-item">
                    <MiniSwitch checked={false} onChange={() => {}} label={`${sp.title} 开关关`} />
                    <span>关</span>
                  </div>
                  <div className="cd-specimen-item">
                    <MiniSwitch checked={true} onChange={() => {}} label={`${sp.title} 开关开`} />
                    <span>开</span>
                  </div>
                  <div className="cd-specimen-item">
                    <button type="button" className="cd-btn-sign">签到</button>
                    <span>默认</span>
                  </div>
                  <div className="cd-specimen-item">
                    <button type="button" className="cd-btn-sign is-hover-demo">签到</button>
                    <span>悬停</span>
                  </div>
                  <div className="cd-specimen-item">
                    <button type="button" className="cd-btn-sign is-loading" disabled aria-label="签到中">
                      <span className="cd-spinner" aria-hidden="true" />
                    </button>
                    <span>签到中</span>
                  </div>
                  <div className="cd-specimen-item">
                    <span className="cd-status-signed">
                      <AnimatedCheck size={12} className="cd-status-signed__ic" />
                      <span>已签到</span>
                    </span>
                    <span>已签到</span>
                  </div>
                  <div className="cd-specimen-item">
                    <button type="button" className="cd-btn-retry">失败 · 重试</button>
                    <span>失败</span>
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="cd-layouts-grid" data-style={controlStyle}>
            <div className="cd-layout-col">
              <CheckinLayoutL1 accounts={accounts} onSign={handleSign} onToggleAuto={handleToggleAuto} />
              <div className="cd-caption cd-caption--center">
                <span className="cd-caption__code">L1</span>
                <span className="cd-caption__name">账号卡片</span>
                <span className="cd-caption__note">8px 周点 + 一~日标签，信息最完整</span>
              </div>
            </div>

            <div className="cd-layout-col">
              <CheckinLayoutL2 accounts={accounts} onSign={handleSign} onToggleAuto={handleToggleAuto} />
              <div className="cd-caption cd-caption--center">
                <span className="cd-caption__code">L2</span>
                <span className="cd-caption__name">紧凑行（44px）</span>
                <span className="cd-caption__note">顶部环形进度聚焦，多账号一屏看完</span>
              </div>
            </div>

            <div className="cd-layout-col">
              <CheckinLayoutL3 accounts={accounts} onSign={handleSign} onToggleAuto={handleToggleAuto} />
              <div className="cd-caption cd-caption--center">
                <span className="cd-caption__code">L3</span>
                <span className="cd-caption__name">周格表（18px 格）</span>
                <span className="cd-caption__note">横向日历矩阵对齐，周进度一眼扫清</span>
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}

/* ───── 页面样式（全部复用 tokens.css / motion.css 变量，无硬编码色值） ───── */
const PAGE_CSS = `
.cd-page {
  min-height: 100vh;
  background: var(--ambient), var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  padding-bottom: 64px;
}

.cd-num {
  font-variant-numeric: tabular-nums;
}

/* 覆盖 AppShell.css 里的蓝色按下态：统一改为中性色前景 + 10% 底 */
.cd-page .cz-shell__expand[aria-pressed="true"],
.cd-page .cd-sim-btn.is-pressed {
  background: color-mix(in srgb, var(--text) 10%, transparent);
  color: var(--text);
  border-color: var(--border-strong);
}

/* 吸顶页头 */
.cd-header {
  position: sticky;
  top: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 28px;
  background: color-mix(in srgb, var(--bg) 78%, transparent);
  -webkit-backdrop-filter: var(--mat-blur);
  backdrop-filter: var(--mat-blur);
  border-bottom: 1px solid var(--border);
}
.cd-header__left {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 10px 14px;
  min-width: 0;
}
.cd-header__title {
  margin: 0;
  font-size: var(--fs-lg);
  font-weight: 650;
  letter-spacing: -.01em;
}
.cd-header__meta {
  font-size: var(--fs-xs);
  color: var(--text-3);
}

/* 通用分段切换器（主题 / 控件风格复用） */
.cd-seg {
  flex: none;
  display: inline-flex;
  padding: 2px;
  border-radius: var(--r-md);
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
  gap: 2px;
}
.cd-seg__btn {
  border: 0;
  border-radius: 7px;
  padding: 4px 11px;
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--text-3);
  background: transparent;
  cursor: pointer;
  white-space: nowrap;
  transition: color var(--dur-fast) var(--ease), background-color var(--dur-fast) var(--ease);
}
.cd-seg__btn:hover {
  color: var(--text);
}
.cd-seg__btn.is-on {
  background: var(--bg-elev);
  color: var(--text);
  font-weight: 600;
  box-shadow: 0 1px 2px color-mix(in srgb, var(--scrim) 30%, transparent);
}

.cd-style-bar {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.cd-style-bar__lbl {
  font-size: var(--fs-xs);
  color: var(--text-3);
  white-space: nowrap;
}

.cd-b4-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 14px;
}

/* 主体 */
.cd-main {
  max-width: 1320px;
  margin: 0 auto;
  padding: 28px 28px 0;
  display: flex;
  flex-direction: column;
  gap: 40px;
}

.cd-section {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.cd-section__head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.cd-section__head--wrap {
  justify-content: space-between;
  flex-wrap: wrap;
  align-items: center;
}
.cd-section__head-main {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.cd-section__num {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 24px;
  padding: 0 7px;
  margin-top: 2px;
  border-radius: var(--r-sm);
  background: color-mix(in srgb, var(--text) 8%, transparent);
  border: 1px solid var(--border);
  color: var(--text-2);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
}
.cd-section__title {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  color: var(--text);
  line-height: 1.35;
}
.cd-section__desc {
  margin: 3px 0 0;
  font-size: var(--fs-xs);
  color: var(--text-3);
  line-height: 1.5;
}

/* 栅格 */
.cd-grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}
.cd-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
}
@media (max-width: 980px) {
  .cd-grid-3 { grid-template-columns: 1fr; }
  .cd-grid-2 { grid-template-columns: 1fr; }
}

/* 展示卡 */
.cd-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  border-radius: var(--r-lg);
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg-elev) 72%, transparent);
}

/* 图标标本行 */
.cd-icon-zoom-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 14px 12px;
  border-radius: var(--r-md);
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
}
.cd-icon-specimen {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  min-width: 52px;
  padding: 8px 6px 6px;
  border-radius: var(--r-sm);
  color: var(--text-2);
}
.cd-icon-specimen.is-highlight {
  background: color-mix(in srgb, var(--bg-elev) 90%, transparent);
  color: var(--text);
  border: 1px solid var(--border);
}
.cd-icon-specimen__tag {
  font-size: 10.5px;
  color: var(--text-3);
  line-height: 1;
}

/* 模拟顶栏行 */
.cd-topbar-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cd-topbar-sim {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 44px;
  padding: 0 12px;
  border-radius: var(--r-md);
  background: var(--bg);
  border: 1px solid var(--border);
}
.cd-topbar-sim__lbl {
  font-size: var(--fs-xs);
  color: var(--text-3);
}
.cd-trail-reset {
  margin-right: 0 !important;
}
.cd-sim-btn.is-hover {
  background: var(--bg-hover);
  color: var(--text);
  border-color: var(--border-strong);
}

/* 今日未签 6px 警告色圆点 */
.cd-dot-anchor {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.cd-unread-dot {
  position: absolute;
  top: -2px;
  right: -2px;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--warn);
  box-shadow: 0 0 0 1.5px var(--bg-elev);
  pointer-events: none;
}
.cd-unread-dot.is-elev {
  box-shadow: 0 0 0 1.5px var(--bg-elev);
}
.cd-unread-dot.is-menu {
  box-shadow: 0 0 0 1.5px var(--bg-menu);
}

/* 工具箱菜单行预览（区块 2） */
.cd-menu-row-preview {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 38px;
  padding: 0 12px;
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--bg-menu) 88%, transparent);
  border: 1px solid var(--border);
  color: var(--text);
}
.cd-menu-row-preview__name {
  flex: 1 1 0;
  font-size: var(--fs-sm);
  font-weight: 500;
}
.cd-menu-row-preview__tag {
  font-size: 11px;
  color: var(--text-2);
  padding: 2px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text) 8%, transparent);
}

/* 候选下方标注 */
.cd-caption {
  display: flex;
  align-items: baseline;
  gap: 7px;
  flex-wrap: wrap;
  padding-top: 2px;
}
.cd-caption--center {
  justify-content: center;
}
.cd-caption__code {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 700;
  color: var(--text-2);
}
.cd-caption__name {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--text);
}
.cd-caption__note {
  font-size: var(--fs-xs);
  color: var(--text-3);
}

/* 浮层基准（对齐 .cz-2fa-pop） */
.cd-pop {
  border-radius: var(--r-lg);
  border: 1px solid var(--border-strong);
  background: color-mix(in srgb, var(--bg-menu) 86%, transparent);
  -webkit-backdrop-filter: var(--mat-blur);
  backdrop-filter: var(--mat-blur);
  box-shadow:
    var(--mat-hi),
    0 2px 6px rgba(0, 0, 0, .14),
    0 20px 48px -12px rgba(0, 0, 0, .42);
  color: var(--text);
  overflow: hidden;
}
:root[data-theme="light"] .cd-pop {
  background: color-mix(in srgb, var(--bg-menu) 92%, transparent);
  box-shadow:
    var(--mat-hi),
    0 2px 8px color-mix(in srgb, var(--scrim) 40%, transparent),
    0 22px 48px -14px color-mix(in srgb, var(--scrim) 95%, transparent);
}

/* 区块 3：下拉菜单舞台 */
.cd-menu-stage {
  align-items: flex-end;
  justify-content: flex-start;
  gap: 10px;
}
.cd-menu-stage .cd-caption {
  align-self: stretch;
  margin-top: auto;
  padding-top: 6px;
}
.cd-topbar-anchor {
  align-self: stretch;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 44px;
  padding: 0 12px;
  border-radius: var(--r-md);
  background: var(--bg);
  border: 1px solid var(--border);
}
.cd-topbar-anchor__title {
  font-size: var(--fs-xs);
  color: var(--text-3);
}

.cd-dropdown {
  width: 244px;
  max-width: 100%;
  margin-top: -2px;
}
.cd-dropdown__list {
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cd-dropdown__group-lbl {
  padding: 8px 12px 2px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-3);
  letter-spacing: .02em;
}
.cd-dropdown__divider {
  height: 1px;
  margin: 2px 10px;
  background: color-mix(in srgb, var(--border) 75%, transparent);
}
.cd-dropdown__empty {
  padding: 6px 8px;
  font-size: 11.5px;
  color: var(--text-3);
}
.cd-dropdown__row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 9px;
  height: 36px;
  padding: 0 8px 0 10px;
  border-radius: var(--r-sm);
  cursor: pointer;
  color: var(--text);
  transition: background-color var(--dur-fast) var(--ease);
}
.cd-dropdown__row:hover,
.cd-dropdown__row.is-demo-hover {
  background: var(--bg-hover);
}
.cd-dropdown__row.is-selected {
  background: color-mix(in srgb, var(--text) 10%, transparent);
}
.cd-dropdown__ic {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-2);
  flex: none;
}
.cd-dropdown__row:hover .cd-dropdown__ic,
.cd-dropdown__row.is-demo-hover .cd-dropdown__ic {
  color: var(--text);
}
.cd-dropdown__name {
  flex: 1 1 0;
  min-width: 0;
  font-size: var(--fs-sm);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-dropdown__foot {
  padding: 7px 12px 8px;
  border-top: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.4;
}
.cd-dropdown__foot--legend {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.cd-legend-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-3);
}

/* P2 悬停淡入移动按钮（中性色） */
.cd-move-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
  opacity: 0;
  transform: translateX(3px);
  transition: opacity 150ms var(--ease-out), transform 150ms var(--ease-out), color var(--dur-fast), background-color var(--dur-fast);
}
.cd-dropdown__row:hover .cd-move-btn,
.cd-dropdown__row:focus-within .cd-move-btn,
.cd-dropdown__row.is-demo-hover .cd-move-btn {
  opacity: 1;
  transform: none;
}
.cd-move-btn:hover {
  background: color-mix(in srgb, var(--text) 10%, transparent);
  color: var(--text);
}
.cd-move-btn:active {
  transform: scale(.92);
}

/* ───── 迷你开关：26×15，无光晕无阴影，160ms var(--ease-out) ───── */
.cd-switch {
  position: relative;
  flex: none;
  width: 26px;
  height: 15px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid transparent;
  background: color-mix(in srgb, var(--text) 14%, transparent);
  cursor: pointer;
  isolation: isolate;
  box-shadow: none;
  transition: border-color 160ms var(--ease-out);
}
.cd-switch::before {
  content: '';
  position: absolute;
  inset: -1px;
  border-radius: inherit;
  background: var(--text);
  opacity: 0;
  transition: opacity 160ms var(--ease-out);
  pointer-events: none;
}
.cd-switch.is-on::before {
  opacity: 1;
}
.cd-switch__thumb {
  position: absolute;
  top: 50%;
  left: 1px;
  width: 11px;
  height: 11px;
  border-radius: 999px;
  background: var(--text-3);
  transform: translate(0, -50%);
  box-shadow: none;
  transition: transform 160ms var(--ease-out), background-color 160ms var(--ease-out);
}
/* S-A 单色反白（默认）：开 = var(--text) 轨道 + var(--bg-menu) 圆钮 */
.cd-switch.is-on .cd-switch__thumb {
  background: var(--bg-menu);
  transform: translate(11px, -50%);
}

/* S-B 描边幽灵：关 = 1px border-strong 透明轨道 + text-3 圆钮；开 = 22% text 无描边轨道 + text 圆钮 */
[data-style="sb"] .cd-switch {
  background: transparent;
  border-color: var(--border-strong);
}
[data-style="sb"] .cd-switch::before {
  background: color-mix(in srgb, var(--text) 22%, transparent);
}
[data-style="sb"] .cd-switch.is-on {
  border-color: transparent;
}
[data-style="sb"] .cd-switch.is-on .cd-switch__thumb {
  background: var(--text);
}

/* 区块 4a：模拟会话行 */
.cd-session-pair {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cd-session-row {
  display: flex;
  align-items: center;
  gap: 9px;
  height: 44px;
  padding: 0 8px 0 10px;
  border-radius: var(--r-md);
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
}
.cd-session-row.is-pinned {
  background: color-mix(in srgb, var(--bg-active) 70%, var(--bg-sidebar));
  border-color: var(--border-strong);
}
.cd-session-row__dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--border-strong);
  flex: none;
}
.cd-session-row__dot.is-active {
  background: var(--dot-running);
}
.cd-session-row__text {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.cd-session-row__title {
  font-size: var(--fs-sm);
  font-weight: 550;
  color: var(--text);
  line-height: 1.25;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-session-row__meta {
  font-size: 10.5px;
  color: var(--text-3);
  line-height: 1.2;
}
.cd-session-row__acts {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
.cd-session-act {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  transition: color var(--dur-fast), background-color var(--dur-fast);
}
.cd-session-act:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.cd-session-act.is-pinned {
  color: var(--text);
  background: transparent;
}
.cd-session-act.is-muted {
  opacity: .55;
}

/* 区块 4b：状态预设条 + 控件四态对照条 + 三列并排 */
.cd-preset-bar {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 6px;
}
.cd-preset-btn {
  height: 28px;
  padding: 0 10px;
  border-radius: var(--r-sm);
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text-2);
  font-size: var(--fs-xs);
  cursor: pointer;
  transition: background-color var(--dur-fast), color var(--dur-fast), transform 110ms var(--ease-out);
}
.cd-preset-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
  border-color: var(--border-strong);
}
.cd-preset-btn:active {
  transform: scale(.97);
}

/* 控件四态直接对照条 */
.cd-specimen-strip {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
@media (max-width: 980px) {
  .cd-specimen-strip { grid-template-columns: 1fr; }
}
.cd-specimen-row {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg-menu) 86%, transparent);
}
.cd-specimen-row__head {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.cd-specimen-row__title {
  font-size: var(--fs-xs);
  font-weight: 650;
  color: var(--text);
}
.cd-specimen-row__sub {
  font-size: 11px;
  color: var(--text-3);
}
.cd-specimen-items {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px 16px;
}
.cd-specimen-item {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
  min-height: 44px;
}
.cd-specimen-item > span:last-child {
  font-size: 10px;
  color: var(--text-3);
  line-height: 1;
}

.cd-layouts-grid {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
}
.cd-layout-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.cd-checkin-pop {
  width: 360px;
  max-width: calc(100vw - 40px);
}

/* 浮层公共头尾 */
.cd-pop__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px 8px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
}
.cd-pop__title-group {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.cd-pop__title {
  font-size: var(--fs-md);
  font-weight: 650;
  color: var(--text);
  line-height: 1.3;
}
.cd-pop__sub {
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-summary-pill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--bg-elev) 85%, transparent);
  border: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--text-2);
  font-weight: 500;
}
.cd-summary-pill__sep {
  opacity: .45;
}
.cd-summary-pill__pts {
  color: var(--text-2);
  font-weight: 600;
}
.cd-pop__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px 9px;
  border-top: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
  background: color-mix(in srgb, var(--bg-sidebar) 42%, transparent);
}
.cd-pop__foot-main {
  font-size: 11.5px;
  color: var(--text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-pop__foot-sub {
  flex: none;
  font-size: 11px;
  color: var(--text-3);
}

/* 头像（克制中性微渐变底 + 顶部细高光） */
.cd-av {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--text) 10%, transparent),
    color-mix(in srgb, var(--text) 6%, transparent)
  );
  border: 1px solid color-mix(in srgb, var(--border) 80%, transparent);
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--on-accent) 12%, transparent);
}
.cd-av.is-sm {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  font-size: 11px;
}

/* ───── 签到状态按钮 / 标签（S-A 单色反白 & S-B 描边幽灵） ───── */
.cd-status-signed {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  height: 24px;
  padding: 0 2px;
  background: transparent;
  color: var(--text-3);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.cd-status-signed__ic {
  color: var(--dot-running);
  opacity: .8;
}

.cd-btn-sign {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  min-width: 52px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: var(--text);
  color: var(--bg-menu);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 140ms var(--ease-out), border-color 140ms var(--ease-out), transform 120ms var(--ease-out);
}
.cd-btn-sign:hover:not(:disabled),
.cd-btn-sign.is-hover-demo {
  background: color-mix(in srgb, var(--text) 88%, transparent);
}
.cd-btn-sign:active:not(:disabled) {
  transform: scale(.97);
}
.cd-btn-sign.is-loading {
  cursor: wait;
}

/* S-B 描边幽灵按钮 */
[data-style="sb"] .cd-btn-sign {
  background: transparent;
  border-color: var(--border-strong);
  color: var(--text);
}
[data-style="sb"] .cd-btn-sign:hover:not(:disabled),
[data-style="sb"] .cd-btn-sign.is-hover-demo {
  background: color-mix(in srgb, var(--text) 6%, transparent);
}

/* 失败态：无底色，var(--warn) 小字 */
.cd-btn-retry {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  padding: 0 2px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--warn);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: opacity 140ms var(--ease-out), transform 120ms var(--ease-out);
}
.cd-btn-retry:hover {
  opacity: .82;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.cd-btn-retry:active {
  transform: scale(.97);
}

/* 12px 细线转圈 */
.cd-spinner {
  width: 12px;
  height: 12px;
  border-radius: 999px;
  border: 1.4px solid color-mix(in srgb, var(--bg-menu) 28%, transparent);
  border-top-color: var(--bg-menu);
  animation: cd-spin 700ms linear infinite;
}
[data-style="sb"] .cd-spinner {
  border-color: color-mix(in srgb, var(--text) 22%, transparent);
  border-top-color: var(--text);
}
@keyframes cd-spin {
  to { transform: rotate(360deg); }
}

.cd-check-draw path {
  stroke-dasharray: 20;
  stroke-dashoffset: 0;
  animation: cd-check-in 200ms var(--ease-out);
}
@keyframes cd-check-in {
  from { stroke-dashoffset: 20; }
  to { stroke-dashoffset: 0; }
}

/* ───── L1 账号卡片 ───── */
.cd-l1-body {
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cd-l1-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 10px;
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--bg-elev) 62%, transparent);
  border: 1px solid color-mix(in srgb, var(--border) 80%, transparent);
}
:root[data-theme="light"] .cd-l1-card {
  background: color-mix(in srgb, var(--bg-sidebar) 58%, var(--bg-elev));
}
.cd-l1-card.is-pending {
  border-color: var(--border-strong);
  background: color-mix(in srgb, var(--bg-elev) 82%, transparent);
}
:root[data-theme="light"] .cd-l1-card.is-pending {
  background: var(--bg-elev);
}
.cd-l1-row1 {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.cd-l1-name {
  flex: 1 1 0;
  min-width: 0;
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-l1-controls {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 10px;
}
.cd-l1-act {
  min-width: 56px;
  display: inline-flex;
  justify-content: flex-end;
}
.cd-auto-inline {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--text-3);
  cursor: pointer;
}
.cd-l1-row2 {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
}
.cd-streak {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--text-2);
  min-width: 68px;
  line-height: 1.2;
}
.cd-week-dots {
  display: grid;
  grid-template-columns: repeat(7, 8px);
  column-gap: 6px;
  align-items: end;
  justify-items: center;
}
.cd-wdot-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding-bottom: 2px;
}
.cd-wdot-lbl {
  font-size: 10px;
  line-height: 1;
  color: var(--text-3);
  white-space: nowrap;
}
.cd-wdot-lbl.is-today {
  color: var(--text);
  font-weight: 600;
}
.cd-wdot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--text) 28%, transparent);
  background: transparent;
}
.cd-wdot.is-done {
  border-color: transparent;
  background: var(--text-2);
}
.cd-wdot.is-future {
  border-color: transparent;
  background: color-mix(in srgb, var(--text) 14%, transparent);
}
.cd-wdot.is-today {
  border: 1.5px solid var(--text);
  background: transparent;
}
.cd-wdot.is-done.is-today {
  border-color: transparent;
  background: var(--text-2);
  box-shadow: 0 0 0 1.5px var(--bg-elev), 0 0 0 3px var(--text);
}
:root[data-theme="light"] .cd-wdot.is-done.is-today {
  box-shadow: 0 0 0 1.5px var(--bg-sidebar), 0 0 0 3px var(--text);
}
.cd-total-pts {
  font-size: 11.5px;
  color: var(--text-3);
  min-width: 60px;
  text-align: right;
  line-height: 1.2;
}

/* ───── L2 紧凑行 ───── */
.cd-l2-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
}
.cd-l2-ring {
  position: relative;
  flex: none;
  width: 46px;
  height: 46px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.cd-l2-ring svg {
  transform: rotate(-90deg);
}
.cd-l2-ring__track {
  fill: none;
  stroke: color-mix(in srgb, var(--text) 14%, transparent);
  stroke-width: 3.2;
}
.cd-l2-ring__arc {
  fill: none;
  stroke: var(--text);
  stroke-width: 3.2;
  stroke-linecap: round;
  transition: stroke-dashoffset 320ms var(--ease-out);
}
.cd-l2-ring__txt {
  position: absolute;
  font-size: 12px;
  font-weight: 700;
  color: var(--text);
}
.cd-l2-head-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cd-l2-head-title {
  font-size: var(--fs-md);
  font-weight: 650;
  color: var(--text);
  line-height: 1.3;
}
.cd-l2-list {
  padding: 4px 8px;
  display: flex;
  flex-direction: column;
}
.cd-l2-row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 44px;
  padding: 0 4px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 48%, transparent);
}
.cd-l2-row:last-child {
  border-bottom: 0;
}
.cd-l2-name {
  flex: 1 1 0;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 550;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-l2-streak {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  width: 28px;
  font-size: 11.5px;
  color: var(--text-2);
}
.cd-l2-sqdots {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.cd-sqdot {
  width: 7px;
  height: 7px;
  border-radius: 2px;
  border: 1px solid color-mix(in srgb, var(--text) 28%, transparent);
  background: transparent;
}
.cd-sqdot.is-done {
  border-color: transparent;
  background: var(--text-2);
}
.cd-sqdot.is-future {
  border-color: transparent;
  background: color-mix(in srgb, var(--text) 14%, transparent);
}
.cd-sqdot.is-today {
  border: 1.5px solid var(--text);
  background: transparent;
}
.cd-sqdot.is-done.is-today {
  border-color: transparent;
  background: var(--text-2);
  box-shadow: 0 0 0 1px var(--bg-menu), 0 0 0 2.2px var(--text);
}
.cd-l2-act {
  flex: none;
  min-width: 58px;
  display: flex;
  justify-content: flex-end;
}

/* ───── L3 周格表 ───── */
.cd-l3-badge {
  flex: none;
  font-size: 11.5px;
  font-weight: 550;
  color: var(--text-2);
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--bg-elev) 85%, transparent);
  border: 1px solid var(--border);
}
.cd-l3-table {
  padding: 6px 10px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.cd-l3-tr {
  display: grid;
  grid-template-columns: 60px 144px 30px 1fr;
  align-items: center;
  gap: 6px;
  min-height: 42px;
  padding: 3px 2px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 45%, transparent);
}
.cd-l3-tr:last-child {
  border-bottom: 0;
}
.cd-l3-tr--head {
  min-height: 24px;
  padding-bottom: 4px;
  font-size: 11px;
  color: var(--text-3);
  font-weight: 550;
}
.cd-l3-col-acc {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.cd-l3-acc-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cd-l3-auto {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  color: var(--text-3);
  cursor: pointer;
}
.cd-l3-week {
  display: grid;
  grid-template-columns: repeat(7, 18px);
  gap: 3px;
  justify-items: center;
  align-items: center;
}
.cd-l3-day {
  font-size: 10.5px;
  color: var(--text-3);
  line-height: 1;
}
.cd-l3-day.is-today {
  color: var(--text);
  font-weight: 700;
}
.cd-l3-cell {
  width: 18px;
  height: 18px;
  border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--text) 24%, transparent);
  background: transparent;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--bg-menu);
}
.cd-l3-cell.is-done {
  border-color: transparent;
  background: var(--text-2);
}
.cd-l3-cell.is-future {
  border-color: transparent;
  background: color-mix(in srgb, var(--text) 14%, transparent);
}
.cd-l3-cell.is-today {
  border: 1.5px solid var(--text);
  background: transparent;
}
.cd-l3-cell.is-done.is-today {
  border: 1.5px solid var(--text);
  background: var(--text-2);
  box-shadow: inset 0 0 0 1.5px var(--bg-menu);
}
.cd-l3-col-streak {
  font-size: 11px;
  color: var(--text-3);
  text-align: right;
}
.cd-l3-col-streak.is-active {
  color: var(--text-2);
  font-weight: 550;
}
.cd-l3-col-act {
  display: flex;
  justify-content: flex-end;
  text-align: right;
}
.cd-l3-summary {
  padding: 8px 12px 9px;
  border-top: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
  background: color-mix(in srgb, var(--bg-sidebar) 42%, transparent);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cd-l3-summary__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}
.cd-l3-summary__sub {
  font-size: 11px;
  color: var(--text-3);
}

/* 减少动效仅认应用内显式开关 */
:root[data-motion="reduce"] .cd-page *,
:root[data-motion="reduce"] .cd-page *::before,
:root[data-motion="reduce"] .cd-page *::after {
  animation-duration: 0.01ms !important;
  transition-duration: 0.01ms !important;
}
`;
