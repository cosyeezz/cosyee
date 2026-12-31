import { LINES_ROUTES, type LinesApply, type LinesConflict, type LinesRequest, type LinesView, type LineTest, type TopologyImpact, type TopologyNode } from '@cosyee/shared';
import { uiClientHeader } from '../../core/uiClient';

export class LinesError extends Error {
  constructor(readonly detail: LinesConflict) {
    super(detail.error.message);
  }
}

async function request<T>(url: string, body?: LinesRequest | LinesApply | LineTest): Promise<T> {
  const response = await fetch(url, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...uiClientHeader() }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    if (data.error?.message) throw new LinesError(data);
    throw new Error(data.error || `线路请求失败（${response.status}）`);
  }
  return data;
}

export const linesApi = {
  view: () => request<LinesView>(LINES_ROUTES.view),
  preview: (body: LinesRequest) => request<TopologyImpact>(LINES_ROUTES.preview, body),
  apply: (body: LinesApply) => request<LinesView>(LINES_ROUTES.apply, body),
  test: (body: LineTest) => request<TopologyNode>(LINES_ROUTES.test, body),
};
