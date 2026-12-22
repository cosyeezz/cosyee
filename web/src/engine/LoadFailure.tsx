import { Button, Row, Text } from '../ui/kit';
import './engine.css';

export function LoadFailure({ message, retry }: { message: string; retry: () => void }) {
  return (
    <Row gap="2" role="alert" className="engine-wrap">
      <Text variant="caption">{message}</Text>
      <Button size="sm" onClick={retry}>重试</Button>
    </Row>
  );
}
