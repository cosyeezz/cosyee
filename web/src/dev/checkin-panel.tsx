// 每日签到浮层 & 工具箱真实组件验收页（?dev=checkin-panel）
// 支持 ?theme=dark|light 与 ?mode=portal（用于 390px 移动端全屏 Portal 截图）
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CheckinAccount, CheckinOverview } from '../core/checkin/types';
import { hasPendingAutoCheckin } from '../core/checkin/types';
import type { ToolboxPlacement, ToolboxToolId } from '../core/toolbox/prefs';
import CheckinPanel, { type CheckinClient } from '../ui/checkin/CheckinPanel';
import { Icon } from '../ui/icons/Icon';
import { ToolboxMenu } from '../ui/toolbox/ToolboxMenu';
import '../ui/layout/AppShell.css';
import '../ui/sidebar/Sidebar.css';

const TODAY_IDX = 1; // 周二
const NEXT_RUN_AT = new Date(2026, 11, 1, 14, 32, 0).getTime();

function createMixedOverview(): CheckinOverview {
  return {
    activity: {
      active: true,
      themeName: 'Buddy 加油站',
      season: 10,
      endTime: '2026-12-31T23:59:59+08:00',
      dailyCredit: 100,
    },
    accounts: [
      {
        id: 'shinian',
        nickname: '拾年',
        auto: true,
        state: 'checked',
        streakDays: 9,
        todayCredit: 100,
        totalCredits: 900,
        weekProgress: [true, true, false, false, false, false, false],
        checkedAt: Date.now() - 3600_000,
      },
      {
        id: 'huanle',
        nickname: '欢乐',
        auto: true,
        state: 'unchecked',
        streakDays: 0,
        todayCredit: 0,
        totalCredits: 0,
        weekProgress: [false, false, false, false, false, false, false],
      },
      {
        id: 'cangsong',
        nickname: '苍松翠柏',
        auto: true,
        state: 'signing',
        streakDays: 4,
        todayCredit: 0,
        totalCredits: 400,
        weekProgress: [true, false, false, false, false, false, false],
      },
      {
        id: 'sky',
        nickname: 'Sky',
        auto: true,
        state: 'failed',
        streakDays: 12,
        todayCredit: 0,
        totalCredits: 1200,
        weekProgress: [true, false, false, false, false, false, false],
        error: '上游服务繁忙，请稍后重试',
      },
      {
        id: 'beichen',
        nickname: '北辰',
        auto: false,
        state: 'expired',
        streakDays: 3,
        todayCredit: 0,
        totalCredits: 300,
        weekProgress: [true, false, false, false, false, false, false],
      },
      {
        id: 'guest',
        nickname: '备用账号',
        auto: false,
        state: 'unavailable',
        streakDays: 0,
        todayCredit: 0,
        totalCredits: 0,
        weekProgress: [false, false, false, false, false, false, false],
      },
    ],
    nextRun: { accountId: 'huanle', at: NEXT_RUN_AT },
    todayCredit: 100,
    totalCredits: 2800,
    refreshedAt: Date.now(),
  };
}

function createAllSignedOverview(): CheckinOverview {
  return {
    activity: {
      active: true,
      themeName: 'Buddy 加油站',
      season: 10,
      endTime: '2026-12-31T23:59:59+08:00',
      dailyCredit: 100,
    },
    accounts: [
      {
        id: 'shinian',
        nickname: '拾年',
        auto: true,
        state: 'checked',
        streakDays: 9,
        todayCredit: 100,
        totalCredits: 900,
        weekProgress: [true, true, false, false, false, false, false],
      },
      {
        id: 'sky',
        nickname: 'Sky',
        auto: true,
        state: 'checked',
        streakDays: 18,
        todayCredit: 100,
        totalCredits: 1800,
        weekProgress: [true, true, false, false, false, false, false],
      },
      {
        id: 'huanle',
        nickname: '欢乐',
        auto: false,
        state: 'checked',
        streakDays: 1,
        todayCredit: 100,
        totalCredits: 100,
        weekProgress: [false, true, false, false, false, false, false],
      },
    ],
    nextRun: null,
    todayCredit: 300,
    totalCredits: 2800,
    refreshedAt: Date.now(),
  };
}

function makeMockClient(initial: CheckinOverview, delayMs = 420): CheckinClient {
  let state: CheckinOverview = structuredClone(initial);
  return {
    getStatus: async () => structuredClone(state),
    claim: async (id: string): Promise<CheckinAccount> => {
      await new Promise((r) => setTimeout(r, delayMs));
      let updated: CheckinAccount | null = null;
      state = {
        ...state,
        accounts: state.accounts.map((a) => {
          if (a.id !== id) return a;
          const nextWeek = [...a.weekProgress];
          nextWeek[TODAY_IDX] = true;
          updated = {
            ...a,
            state: 'checked',
            error: undefined,
            streakDays: a.streakDays + 1,
            todayCredit: 100,
            totalCredits: a.totalCredits + 100,
            weekProgress: nextWeek,
            checkedAt: Date.now(),
          };
          return updated;
        }),
      };
      state.todayCredit = state.accounts.reduce((s, a) => s + a.todayCredit, 0);
      state.totalCredits = state.accounts.reduce((s, a) => s + a.totalCredits, 0);
      if (state.nextRun?.accountId === id) state.nextRun = null;
      return structuredClone(updated!);
    },
    setAuto: async (id: string, auto: boolean) => {
      state = {
        ...state,
        accounts: state.accounts.map((a) => (a.id === id ? { ...a, auto } : a)),
      };
      return { ok: true };
    },
  };
}

export default function CheckinPanelDevPage() {
  const mode = new URLSearchParams(location.search).get('mode');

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

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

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

  const [placement, setPlacement] = useState<ToolboxPlacement>({
    twofa: true,
    browser: true,
    checkin: false,
    tailnet: false,
    speech: true,
    files: false,
    design: false,
    collab: false,
    android: false,
  });
  const [activeTool, setActiveTool] = useState<ToolboxToolId | null>('checkin');
  const [mixedOverview, setMixedOverview] = useState<CheckinOverview>(() => createMixedOverview());
  const mixedClient = useMemo(() => makeMockClient(createMixedOverview(), 420), []);
  const allSignedClient = useMemo(() => makeMockClient(createAllSignedOverview(), 420), []);
  const allSignedInit = useRef(createAllSignedOverview()).current;

  const checkinDot = hasPendingAutoCheckin(mixedOverview);

  const handleToggleTopbar = (id: ToolboxToolId, inTopbar: boolean) => {
    setPlacement((prev) => ({ ...prev, [id]: inTopbar }));
  };

  // ?mode=portal：直接展示真实 Portal 全屏/浮层（390px 移动端验收用）
  if (mode === 'portal') {
    return (
      <div className="cp-dev-portal-bg">
        <style>{DEV_CSS}</style>
        <CheckinPanel
          open
          onClose={() => {}}
          client={mixedClient}
          initialOverview={mixedOverview}
          onOverviewChange={setMixedOverview}
          todayIndex={TODAY_IDX}
          disableOutsideClose
        />
      </div>
    );
  }

  return (
    <div className="cp-dev">
      <style>{DEV_CSS}</style>

      <header className="cp-dev__head">
        <div>
          <h1 className="cp-dev__title">工具箱与每日签到 · 真实组件验收</h1>
          <p className="cp-dev__sub">真实 CheckinPanel / ToolboxMenu / Icon（S-A 单色反白 · L2 环头 + L1 卡片 · S2 书签）</p>
        </div>
        <div className="cp-dev__seg">
          <button
            type="button"
            className={`cp-dev__seg-btn${theme === 'dark' ? ' is-on' : ''}`}
            onClick={() => setTheme('dark')}
          >
            深色
          </button>
          <button
            type="button"
            className={`cp-dev__seg-btn${theme === 'light' ? ' is-on' : ''}`}
            onClick={() => setTheme('light')}
          >
            浅色
          </button>
        </div>
      </header>

      <main className="cp-dev__grid">
        {/* 列 1：顶栏按钮预览 + 真实工具箱下拉菜单 + 书签置顶图标 */}
        <section className="cp-dev__col">
          <div className="cp-dev__label">1. 顶栏按钮 &amp; 工具箱下拉菜单（P1）</div>
          <div className="cp-dev__topbar">
            <span className="cp-dev__topbar-title">顶栏右侧</span>
            <div className="cz-shell__trail" style={{ marginRight: 0 }}>
              {placement.twofa && (
                <button
                  type="button"
                  className="cz-shell__expand"
                  aria-label="两步验证"
                  aria-pressed={activeTool === 'twofa'}
                  onClick={() => setActiveTool('twofa')}
                >
                  <Icon name="twofa" size={18} />
                </button>
              )}
              {placement.browser && (
                <button
                  type="button"
                  className="cz-shell__expand"
                  aria-label="内置浏览器"
                  aria-pressed={activeTool === 'browser'}
                  onClick={() => setActiveTool('browser')}
                >
                  <Icon name="globe" size={18} />
                </button>
              )}
              {placement.checkin && (
                <button
                  type="button"
                  className="cz-shell__expand"
                  aria-label="每日签到"
                  aria-pressed={activeTool === 'checkin'}
                  onClick={() => setActiveTool('checkin')}
                >
                  <Icon name="checkin" size={18} />
                  {checkinDot && <span className="cz-shell__dot" aria-hidden="true" />}
                </button>
              )}
              <button
                type="button"
                className="cz-shell__expand"
                aria-label="工具箱"
                aria-pressed="true"
              >
                <Icon name="toolbox" size={18} />
                {!placement.checkin && checkinDot && <span className="cz-shell__dot" aria-hidden="true" />}
              </button>
            </div>
          </div>

          <div className="cp-dev__menu-wrap" id="dev-toolbox-wrap">
            <ToolboxMenu
              open
              inline
              onClose={() => {}}
              placement={placement}
              onToggleTopbar={handleToggleTopbar}
              onSelectTool={(id) => setActiveTool(id)}
              checkinDot={checkinDot}
              activeTool={activeTool}
            />
          </div>

          <div className="cp-dev__label" style={{ marginTop: 12 }}>书签置顶图标（S2，无蓝底）</div>
          <div className="cp-dev__bookmarks">
            <div className="cp-dev__bm-row">
              <span>未置顶会话</span>
              <button type="button" className="cz-sidebar__act" aria-label="置顶">
                <Icon name="bookmark" size={15} />
              </button>
            </div>
            <div className="cp-dev__bm-row is-pinned">
              <span>已置顶会话</span>
              <button type="button" className="cz-sidebar__act is-on" aria-label="取消置顶">
                <Icon name="bookmark-on" size={15} />
              </button>
            </div>
          </div>
        </section>

        {/* 列 2：真实签到浮层 — 混合全状态（已签 / 未签 / 签到中 / 失败 / 过期 / 未登录） */}
        <section className="cp-dev__col" id="dev-checkin-mixed">
          <div className="cp-dev__label">2. 每日签到浮层（全状态）</div>
          <CheckinPanel
            open
            inline
            onClose={() => {}}
            client={mixedClient}
            initialOverview={mixedOverview}
            onOverviewChange={setMixedOverview}
            todayIndex={TODAY_IDX}
          />
        </section>

        {/* 列 3：真实签到浮层 — 全部已签 */}
        <section className="cp-dev__col" id="dev-checkin-all">
          <div className="cp-dev__label">3. 每日签到浮层（全部已签 3/3）</div>
          <CheckinPanel
            open
            inline
            onClose={() => {}}
            client={allSignedClient}
            initialOverview={allSignedInit}
            todayIndex={TODAY_IDX}
          />
        </section>
      </main>
    </div>
  );
}

const DEV_CSS = `
.cp-dev-portal-bg {
  min-height: 100vh;
  background: var(--ambient), var(--bg);
}
.cp-dev {
  min-height: 100vh;
  background: var(--ambient), var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  padding: 20px 24px 48px;
}
.cp-dev__head {
  max-width: 1320px;
  margin: 0 auto 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.cp-dev__title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
}
.cp-dev__sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-3);
}
.cp-dev__seg {
  display: inline-flex;
  padding: 2px;
  gap: 2px;
  border-radius: var(--r-md);
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
}
.cp-dev__seg-btn {
  border: 0;
  border-radius: 7px;
  padding: 4px 12px;
  font-size: 12px;
  color: var(--text-3);
  background: transparent;
  cursor: pointer;
}
.cp-dev__seg-btn.is-on {
  background: var(--bg-elev);
  color: var(--text);
  font-weight: 600;
}
.cp-dev__grid {
  max-width: 1320px;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 28px;
}
.cp-dev__col {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 100%;
}
.cp-dev__label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
}
.cp-dev__topbar {
  width: 300px;
  max-width: 100%;
  height: 44px;
  padding: 0 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-radius: var(--r-md);
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
}
.cp-dev__topbar-title {
  font-size: 12px;
  color: var(--text-3);
}
.cp-dev__menu-wrap {
  display: flex;
  justify-content: flex-end;
  width: 300px;
  max-width: 100%;
}
.cp-dev__bookmarks {
  width: 300px;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cp-dev__bm-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 38px;
  padding: 0 10px 0 12px;
  border-radius: var(--r-md);
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
  font-size: 13px;
}
.cp-dev__bm-row.is-pinned {
  border-color: var(--border-strong);
}
@media (max-width: 600px) {
  .cp-dev {
    padding: 14px 12px 36px;
  }
  .cp-dev__col {
    width: 100%;
  }
  .cp-dev__topbar,
  .cp-dev__menu-wrap,
  .cp-dev__bookmarks {
    width: 100%;
  }
}
`;
