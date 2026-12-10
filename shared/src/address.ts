// 工具箱「测试地址」：前后端共用的接口类型。
// 服务端调用内置 toolkit 的 address.py，取真实住宅地址 + 同地域风格虚构姓名 + 可选临时邮箱。

/** 国家 / 地区下拉项 */
export interface AddressCountry {
  /** ISO 3166-1 alpha-2，小写 */
  iso2: string;
  /** 英文名（Nominatim 可直接识别） */
  name: string;
  /** 中文名等别名，展示用 */
  aliases: string[];
  /** 是否免州级销售税（如美国五州；国家维度预留） */
  taxFree?: boolean;
}

/** 离线地名表：州 / 省 / 一级行政区 */
export interface AddressRegion {
  code: string;
  name: string;
  /** 无州级销售税标记（美国 AK/DE/MT/NH/OR） */
  taxFree?: boolean;
}

/** 离线地名表级联查询结果 */
export interface AddressPlaceList {
  regions: AddressRegion[];
  cities: string[];
}

export type AddressGender = 'male' | 'female';

export interface AddressGenerateInput {
  /** 国家名：中文名 / 英文名 / ISO2 / ISO3，服务端原样交给脚本 */
  country: string;
  /** 州 / 省 / 都道府县 */
  region?: string;
  /** 城市 / 区 */
  city?: string;
  /** 条数 1..3（面板限制；脚本本身支持 1..5） */
  count?: number;
  /** 带个人号格式的占位电话，默认 true */
  phone?: boolean;
  /** 创建 mail.tm 临时邮箱，默认 true */
  email?: boolean;
  /** 姓名性别，不传则随机 */
  gender?: AddressGender;
  /** 手动指定姓名，传了就不随机 */
  name?: string;
}

export interface AddressFields {
  /** 姓名（本地写法；西文姓名即拉丁写法） */
  name: string;
  /** 拉丁拼写，临时邮箱前缀来源；与 name 相同或为空时前端只需展示 name */
  nameLatin: string;
  gender: AddressGender | '';
  address: string;
  street: string;
  county: string;
  city: string;
  state: string;
  stateFull: string;
  postcode: string;
  phone: string;
  email?: string;
}

/** mail.tm 建号凭据：只在本次响应里出现，不落盘 */
export interface AddressMailbox {
  api: string;
  account: string;
  token: string;
}

export interface AddressRecord {
  ok: true;
  kind: 'residential';
  fields: AddressFields;
  /** OSM 元素页 */
  source: string;
  coords: { lat: number | null; lon: number | null };
  warnings: string[];
  phoneKind?: string;
  phoneMobileOnly?: boolean;
  mailbox?: AddressMailbox | null;
}

/** 脚本失败时（400 / 502）返回的结构 */
export interface AddressError {
  ok: false;
  error: string;
  hint?: string;
}
