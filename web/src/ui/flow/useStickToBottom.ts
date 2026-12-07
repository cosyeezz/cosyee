// 自动贴底：内容增长时跟随到底部；用户向上滚动后停止，滚回底部后恢复。
import { useCallback, useEffect, useRef, type RefObject } from 'react';

const THRESHOLD = 40;
/** 程序化「跳到底部」后，在这段时间内（平滑滚动动画期间）不因 scroll 事件脱离贴底 */
const PIN_MS = 900;

export interface StickControls {
  /** 滚到底部并恢复贴底（即使平滑滚动过程中内容还在增长也会跟上） */
  pinToBottom: (behavior?: ScrollBehavior) => void;
  /** 正在贴底且内容高度实际变化时立刻同步滚到底 */
  followIfStuck: () => void;
  /** 暂停贴底（例如向上翻页 prepend 更早消息前，避免 ResizeObserver / followIfStuck 把视口拉回底部） */
  pauseStick: () => void;
}

/**
 * @param scrollRef 滚动容器
 * @param contentRef 容器内的内容包裹层（用 ResizeObserver 监听其高度变化）
 */
export function useStickToBottom(scrollRef: RefObject<HTMLElement>, contentRef: RefObject<HTMLElement>): StickControls {
  const stick = useRef(true);
  const pinUntil = useRef(0);
  const lastScrollHeight = useRef(0);

  useEffect(() => {
    const sc = scrollRef.current;
    const ct = contentRef.current;
    if (!sc || !ct) return;

    let lastTop = sc.scrollTop;
    let lastObservedHeight = -1;
    const toBottom = () => {
      const sh = sc.scrollHeight;
      lastScrollHeight.current = sh;
      sc.scrollTop = sh;
      lastTop = sc.scrollTop;
    };
    const onScroll = () => {
      const top = sc.scrollTop;
      const prev = lastTop;
      lastTop = top;
      // 平滑滚动到底的过程中会连续触发 scroll，此时还没到底，不能因此脱离贴底
      if (Date.now() < pinUntil.current) return;
      if (sc.scrollHeight - top - sc.clientHeight < THRESHOLD) {
        stick.current = true;
      } else if (top < prev) {
        // 只有「向上」滚才脱离。流式输出时内容先于滚动事件增长，
        // 此刻量到的「离底距离」很大，但那不是用户上滚，不能因此停止跟随
        stick.current = false;
      }
    };
    // 用户主动上滚：立即脱离贴底，避免与内容增长抢滚动条
    const release = () => {
      stick.current = false;
      pinUntil.current = 0;
    };
    const onWheel = (e: WheelEvent) => {
      // Ctrl + 滚轮是调字号（flowZoom.ts），不是上滚
      if (e.deltaY < 0 && !e.ctrlKey && !e.metaKey) release();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home') release();
    };

    sc.addEventListener('scroll', onScroll, { passive: true });
    sc.addEventListener('wheel', onWheel, { passive: true });
    sc.addEventListener('keydown', onKey);
    const ro = new ResizeObserver((entries) => {
      let changed = false;
      for (const e of entries) {
        if (e.target === sc) {
          // 视口本身变矮（窗口缩放、上方横幅出现等）：scrollTop 不变则离底距离变大，内容高度却没变
          changed = true;
          continue;
        }
        const h = e.borderBoxSize?.[0]?.blockSize ?? e.contentRect?.height ?? ct.offsetHeight;
        if (h === lastObservedHeight) continue;
        lastObservedHeight = h;
        changed = true;
      }
      if (changed && stick.current) toBottom();
    });
    // 量边框盒：内容列用 padding-bottom 给浮在上面的输入框 / 面板让位，展开面板只改 padding，内容盒不变
    ro.observe(ct, { box: 'border-box' });
    ro.observe(sc);
    toBottom();
    return () => {
      sc.removeEventListener('scroll', onScroll);
      sc.removeEventListener('wheel', onWheel);
      sc.removeEventListener('keydown', onKey);
      ro.disconnect();
    };
  }, [scrollRef, contentRef]);

  const pinToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      const sc = scrollRef.current;
      if (!sc) return;
      stick.current = true;
      pinUntil.current = behavior === 'smooth' ? Date.now() + PIN_MS : 0;
      lastScrollHeight.current = sc.scrollHeight;
      if (typeof sc.scrollTo === 'function') sc.scrollTo({ top: sc.scrollHeight, behavior });
      else sc.scrollTop = sc.scrollHeight;
    },
    [scrollRef],
  );

  const followIfStuck = useCallback(() => {
    const sc = scrollRef.current;
    if (!sc || !stick.current) return;
    const sh = sc.scrollHeight;
    // 高度没变但没贴在底（视口变化、某次跟随漏掉）也要补一次
    // （平滑跳底的动画期间不打断）
    if (sh === lastScrollHeight.current && (Date.now() < pinUntil.current || sh - sc.scrollTop - sc.clientHeight <= 1)) return;
    lastScrollHeight.current = sh;
    sc.scrollTop = sh;
  }, [scrollRef]);

  const pauseStick = useCallback(() => {
    stick.current = false;
    pinUntil.current = 0;
  }, []);

  return { pinToBottom, followIfStuck, pauseStick };
}
