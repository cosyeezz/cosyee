// 首屏连接骨架（!boot 时替代整页「正在连接…」）以及右侧上下文栏懒加载占位。
// 复用 AppShell 布局与设计变量，深浅主题和窄屏抽屉尺寸均与真实界面一致，避免首屏跳动。
import { AppShell } from '../ui/layout/AppShell';
import './BootSkeleton.css';

const noop = () => {};
const SIDE_ROWS = ['82%', '68%', '76%', '60%', '72%', '54%'];
const FLOW_TURNS = [
  { bubble: '36%', lines: ['90%', '82%', '54%'] },
  { bubble: '50%', lines: ['94%', '88%', '46%'] },
];

export function ContextSkeleton() {
  return (
    <div className="cz-bootskel-ctx" aria-busy="true" aria-label="正在加载上下文面板">
      <div className="cz-bootskel-ctx__head">
        <span className="cz-bootskel__blk cz-bootskel-ctx__title" />
        <span className="cz-bootskel__blk cz-bootskel-ctx__btn" />
      </div>
      <span className="cz-bootskel__blk cz-bootskel-ctx__bar" />
      <span className="cz-bootskel__blk cz-bootskel-ctx__card" />
      <div className="cz-bootskel-ctx__rows">
        <span className="cz-bootskel__blk cz-bootskel-ctx__row" style={{ width: '92%' }} />
        <span className="cz-bootskel__blk cz-bootskel-ctx__row" style={{ width: '78%' }} />
        <span className="cz-bootskel__blk cz-bootskel-ctx__row" style={{ width: '85%' }} />
        <span className="cz-bootskel__blk cz-bootskel-ctx__row" style={{ width: '66%' }} />
      </div>
    </div>
  );
}

export function BootSkeleton({
  narrow,
  sidebarCollapsed,
  contextCollapsed,
}: {
  narrow: boolean;
  sidebarCollapsed: boolean;
  contextCollapsed: boolean;
}) {
  return (
    <AppShell
      narrow={narrow}
      sidebarCollapsed={narrow ? true : sidebarCollapsed}
      contextCollapsed={narrow ? true : contextCollapsed}
      onToggleSidebar={noop}
      onToggleContext={noop}
      sidebar={
        <div className="cz-bootskel-side" aria-hidden="true">
          <div className="cz-bootskel-side__top">
            <span className="cz-bootskel__blk cz-bootskel-side__new" />
            <span className="cz-bootskel__blk cz-bootskel-side__icon" />
          </div>
          <span className="cz-bootskel__blk cz-bootskel-side__search" />
          <div className="cz-bootskel-side__list">
            <span className="cz-bootskel__blk cz-bootskel-side__sec" />
            {SIDE_ROWS.map((w, i) => (
              <span key={i} className="cz-bootskel__blk cz-bootskel-side__row" style={{ width: w }} />
            ))}
          </div>
          <div className="cz-bootskel-side__foot">
            <span className="cz-bootskel__blk cz-bootskel-side__avatar" />
            <span className="cz-bootskel__blk cz-bootskel-side__name" />
          </div>
        </div>
      }
      header={
        <div className="cz-bootskel-bar" aria-hidden="true">
          <span className="cz-bootskel__blk cz-bootskel-bar__title" />
          <span className="cz-bootskel__blk cz-bootskel-bar__sub" />
        </div>
      }
      main={
        <div className="cz-app__main" role="status" aria-label="正在连接…">
          <div className="cz-app__flow">
            <div className="cz-bootskel-flow" aria-hidden="true">
              <div className="cz-bootskel-flow__col">
                {FLOW_TURNS.map((t, i) => (
                  <div key={i} className="cz-bootskel-flow__turn">
                    <div className="cz-bootskel-flow__user">
                      <span className="cz-bootskel__blk cz-bootskel-flow__bubble" style={{ width: t.bubble }} />
                    </div>
                    <div className="cz-bootskel-flow__lines">
                      {t.lines.map((w, j) => (
                        <span key={j} className="cz-bootskel__blk cz-bootskel-flow__line" style={{ width: w }} />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="cz-app__composer" aria-hidden="true">
            <div className="cz-bootskel-composer">
              <span className="cz-bootskel__blk cz-bootskel-composer__line" />
              <div className="cz-bootskel-composer__foot">
                <div className="cz-bootskel-composer__pills">
                  <span className="cz-bootskel__blk cz-bootskel-composer__pill" />
                  <span className="cz-bootskel__blk cz-bootskel-composer__pill" style={{ width: 82 }} />
                </div>
                <span className="cz-bootskel__blk cz-bootskel-composer__send" />
              </div>
            </div>
          </div>
        </div>
      }
      context={<ContextSkeleton />}
    />
  );
}
