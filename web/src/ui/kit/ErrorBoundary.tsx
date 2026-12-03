// 错误边界：子树渲染抛错时显示 fallback，不让整棵 React 树卸载成白屏。
// fallback 拿到 reset，调用后清掉错误重新渲染子树；resetKey 变化时也自动清掉。
import { Component, type ErrorInfo, type ReactNode } from 'react';

export interface ErrorBoundaryProps {
  fallback: (reset: () => void, error: unknown) => ReactNode;
  children: ReactNode;
  /** 变化时清掉已捕获的错误 */
  resetKey?: unknown;
}

interface ErrorBoundaryState {
  /** 用包一层的对象记录，抛出的值本身可能是 null / undefined */
  caught: { error: unknown } | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { caught: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { caught: { error } };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.caught && !Object.is(prev.resetKey, this.props.resetKey)) this.reset();
  }

  reset = (): void => {
    this.setState({ caught: null });
  };

  render(): ReactNode {
    const { caught } = this.state;
    if (caught) return this.props.fallback(this.reset, caught.error);
    return this.props.children;
  }
}
