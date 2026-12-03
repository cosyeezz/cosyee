// 设计系统「画板」：布局 JSON（Puck Data 格式，容器用 slot 字段内嵌子项）与接口类型。
// 画板文件存于项目 design/boards/<id>.json：{ id, name, data, updatedAt }。
//   GET    /api/design/boards?session=&cwd=           → DesignBoardList
//   GET    /api/design/boards/:id?session=&cwd=       → DesignBoardFile（不存在 404）
//   PUT    /api/design/boards/:id {session,cwd?,name?,data} → DesignBoardPutResult（写入并按契约校验，校验错误不阻止保存）
//   DELETE /api/design/boards/:id?session=&cwd=       → { ok: true }
//   POST   /api/design/codegen {session,cwd?,id?|data,name?} → DesignCodegenResult（spec codegen：布局 JSON → JSX，并对生成代码跑 lint）

/** 画板里的一个节点。type 是组件名（规范组件 key 转大驼峰，如 text-field → TextField）。
 *  props.id 唯一；容器的 slot 字段（如 items）值为 DesignBoardItem[]。 */
export interface DesignBoardItem {
  type: string;
  props: { id: string; [key: string]: unknown };
}

/** Puck Data：根层 content 只允许放布局容器（tier = layout）。 */
export interface DesignBoardData {
  content: DesignBoardItem[];
  root: { props?: Record<string, unknown> };
  zones?: Record<string, DesignBoardItem[]>;
}

export interface DesignBoardFile {
  id: string;
  name: string;
  data: DesignBoardData;
  updatedAt?: string;
}

export interface DesignBoardSummary {
  id: string;
  name: string;
  updatedAt?: string;
  /** 节点总数 */
  nodes: number;
}

export interface DesignBoardList {
  boards: DesignBoardSummary[];
}

/** 契约校验问题：path 形如 content[0].items[2] */
export interface DesignBoardIssue {
  path: string;
  id?: string;
  message: string;
}

export interface DesignBoardPutResult {
  ok: true;
  file: string;
  errors: DesignBoardIssue[];
}

export interface DesignCodegenResult {
  /** 生成的 TSX 源码（含 import 行与默认导出组件） */
  code: string;
  /** 用到的组件名（大驼峰） */
  components: string[];
  /** 布局 JSON 的契约错误（有错误时 code 仍尽量生成） */
  errors: DesignBoardIssue[];
  /** 生成代码的 lint 结果 */
  lint: { total: number; issues: { file: string; line: number; rule: string; message: string }[] };
}
