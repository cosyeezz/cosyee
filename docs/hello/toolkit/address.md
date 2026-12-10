---
paths:
  - server/src/toolkit/assets/address/SKILL.md
  - server/src/toolkit/assets/scripts/address.py
  - server/src/toolkit/assets/SKILL.md
  - server/src/toolkit/pack.test.ts
---

## 概要

- 定位：内置工具包（`toolkit`）子技能 `address`，用于为地址检测 / 校验服务提供**真实存在的私人住址**（排除商户、酒店、医院、学校等公共建筑），并可选创建 `mail.tm` 临时邮箱。
- 入口命令：
  - 源码资产：`server/src/toolkit/assets/scripts/address.py`（零第三方依赖，仅 Python 标准库，强制 UTF-8 输出）。
  - 渲染路径：`<pluginDir>/skills/toolkit/scripts/address.py`，文档在 `<pluginDir>/skills/toolkit/address/SKILL.md`，由 `ensureToolkitPlugin`（`server/src/toolkit/skill.ts`）随工具包一并渲染。
  - 常用调用：`python3 -I "<TOOLKIT_DIR>/scripts/address.py" --country <国家> [--region <州/省>] [--city <城市>] [--count 1..5] [--phone|--no-phone] [--email|--no-email] [--json] [--lang zh|en]`（Windows 用 `py -3 -I`）。
- 数据源：
  - 地址：OpenStreetMap Nominatim 公共实例（`https://nominatim.openstreetmap.org/search` 与 `/reverse`），请求带 `User-Agent: cosyee-toolkit-address/1.0`，串行间隔 ≥1.1s，429/5xx 指数退避最多 2 次，`--count` 上限 5。
  - 临时邮箱：`https://api.mail.tm`（`GET /domains` → `POST /accounts` → `POST /token`），失败降级为 `email: null` + warning，密码与 token 不落盘。
- 取址流程（`sample_residentials`）：
  1. 用国家住宅检索词在地区 `viewbox` 内搜带门牌的住宅楼/小区（中国 `住宅`/`小区`/`公寓`，日本 `住宅`/`マンション`，其他 `house`/`apartments`/`residential`）。
  2. 不够时在 `bbox` 内随机取点 `reverse?zoom=18`，只保留私人住址。
  3. `is_residential` 过滤：`address` 含 `shop`/`amenity`/`office`/`tourism`/`leisure`/`healthcare`/学校医院等键 → 丢弃；`building` 仅接受住宅类型（`yes`/`house`/`residential`/`apartments`/`terrace`…）。
- 字段映射：

| 输出字段 | 来源 | 说明 |
|---|---|---|
| `street` | `house_number + ' ' + road` | 缺门牌时 `reverse?zoom=18` 补查；中国无门牌取 `road`（附小区名），标「OSM 无门牌号」；路名无汉字时标 `street.translit: true` |
| `county` | 结果自带 `county` → `reverse?zoom=12` 回查 → `suburb`/`city_district` | 市即县（旧金山市=县）时不重复输出；`zoom=10` 不可靠，不用 |
| `city` | `city` / `town` / `village` / `municipality` | 中国区级落在 `city` 时照实输出 |
| `state` | `ISO3166-2-lvl4` 后缀（`US-CA`→`CA`、`JP-13`→`13`、`AU-NSW`→`NSW`） | 无 subdivision 时用州全称 |
| `stateFull` | `state`/`province`/`region`，缺失时用 `--region` | 只有两位代码（德国 `BE`）且补不上时留空 |
| `postcode` | `address.postcode` | 缺失时 `reverse?zoom=18` 补查，仍无则留空 + warning |
| `phone` | **个人手机号格式的占位号** | 美/加用 ITU 保留段 `555-01xx` 并按州选区域码；中/日/英/澳等按国家手机号格式生成；输出与 JSON 均标 `phoneMobileOnly`/`phoneKind: personal`，不冒充真人号 |
| `email` | `mail.tm` 动态建号 | 附 `{api, account, token}` 供 `GET /messages` 查收 |

## 踩坑

- **Nominatim 参数混用与 viewbox 顺序**：`q=` 与 `city=`/`country=` 混用返回 400；`viewbox` 必须是 `lon_min,lat_max,lon_max,lat_min` 并配 `bounded=1`。
- **行政区 bbox 不可直接随机**：旧金山 bbox 含太平洋（跨度 1.5°），静安区 bbox 含江苏飞地（跨度 3°）；城市 bbox 以条目质心收缩到 ±0.045°，否则会取到外市（奥克兰、南通）。
- **同名地名误命中**：`New York` 会先命中拉斯维加斯的「New York New York Hotel and Casino」；`resolve_place` 需排除 POI 类别并要求 `state` 与 `--region` 匹配。
- **中国/日本 OSM 缺门牌**：多数条目只有「住宅楼名 + 道路」，脚本照实输出并明确提示只能精确到路名；测「门牌不存在」请用美/英/澳。
- **Windows 控制台 GBK 编码**：脚本开头必须 `sys.stdout`/`sys.stderr`.reconfigure(utf-8)，否则中文输出直接 `UnicodeEncodeError`。
- **mail.tm `/domains` 返回数组**，不是 Hydra 对象（兼容两种写法）。

## 关键变更

- 放弃 Google Maps 抓取（需登录、DOM 易变、占用内置浏览器面板）、Overpass API（公共实例频繁 502/HTML 错页）、1secmail（证书主机名不匹配）与 guerrillamail（域名屏蔽收信），统一采用 Nominatim + mail.tm。
- 首版按商户 POI 取址；用户要求「号码要个人号码，不要选公共建筑」后，改为只取私人住宅、电话改为个人手机号格式占位号。
