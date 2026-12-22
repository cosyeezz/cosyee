import { Button, Row, Text } from '../ui/kit';
import './engine.css';

interface Props {
  message: string;
  retry: () => void;
  /** 读取的是什么，写进提示里 */
  label?: string;
}

export function LoadFailure({ message, retry, label }: Props) {
  return (
    <Row gap="2" role="alert" className="engine-wrap">
      <Text variant="caption">{label ? `${label}读取失败：${message}` : message}</Text>
      <Button size="sm" onClick={retry}>重试</Button>
    </Row>
  );
}

/** 会话没在运行，读不到内容属于正常情况，不按错误显示。 */
export function NotRunning({ message, refresh }: { message: string; refresh: () => void }) {
  return (
    <Row gap="2" role="status" className="engine-wrap">
      <Text variant="caption" tone="muted">{message}</Text>
      <Button size="sm" onClick={refresh}>刷新</Button>
    </Row>
  );
}
