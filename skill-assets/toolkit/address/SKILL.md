# 测试地址获取（address）

为地址检测 / 校验表单提供**真实存在的私人住址**（不是商户、酒店、医院、学校等公共建筑）：按国家与地区从 OpenStreetMap Nominatim 取一条或多条，按固定字段输出（姓名 / 地址 / 街道 / 区县 / 城市 / 州 / 州全称 / 邮编 / 电话号码 / 临时邮箱），并可选开一个 `mail.tm` 临时邮箱。姓名、地址、邮箱前缀属于同一个测试身份，姓名按地址所在国家的常见习惯生成（虚构，不对应真实个人）。

## 目录

- [命令与参数](#命令与参数)
- [地址怎么选](#地址怎么选)
- [姓名怎么来](#姓名怎么来)
- [字段来源与缺失说明](#字段来源与缺失说明)
- [临时邮箱查收件箱](#临时邮箱查收件箱)
- [何时用内置浏览器补数据](#何时用内置浏览器补数据)
- [注意](#注意)

## 命令与参数

脚本只依赖 Python 标准库，外部请求只发送地名与国家，不发送本机或用户身份信息。macOS / Linux 用 `python3 -I <脚本>`，Windows 用 `py -3 -I <脚本>`（没有 py 启动器时用 `python -I`）。

| 命令 | 作用 |
|---|---|
| `python3 -I "{{TOOLKIT_DIR}}/scripts/address.py" --country 美国 --region California --city "San Francisco"` | 取 1 条美国旧金山住宅地址（中文标签，默认附带个人号与临时邮箱） |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/address.py" --country 美国 --region Texas --city Austin --json --no-email` | JSON 结构输出，跳过临时邮箱 |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/address.py" --country 中国 --region 上海 --city 静安区 --no-email` | 取中国住宅地址（用中文住宅检索词，常无门牌，会明确提示） |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/address.py" --country 日本 --region 東京都 --city 中央区 --lang en` | 英文字段名输出日本地址 |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/address.py" --country 美国 --region California --city "San Francisco" --count 3` | 同区域去重取 3 条（上限 5 条） |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/address.py" --country 中国 --region 上海 --city 静安区 --name "张三" --gender male` | 手动指定姓名（不再随机） |
| `python3 -I "{{TOOLKIT_DIR}}/scripts/address.py" --list-countries` | 打印内置国家表 JSON（不联网，面板下拉用） |

参数说明：

- `--country`（必填）：国家名，支持常用 45 个国家的中文名、英文名、ISO2/ISO3；未收录的名称会原样交给 Nominatim 尝试并在 `warnings` 提示。
- `--region`（选填）：州 / 省 / 都道府县（中英文均可）；对日本、中国这类国家，省/都道府县常是补全「州全称」的唯一来源。
- `--city`（选填）：城市 / 行政区。
- `--count`（默认 `1`，范围 `1..5`）：同一区域内去重返回多条。
- `--phone` / `--no-phone`（默认开启）：输出**个人手机号格式的占位号**，见下方说明。
- `--email` / `--no-email`（默认开启）：调用 `mail.tm` 创建临时邮箱；建号失败自动降级为 `null` 并写 `warnings`，不阻断地址输出。
- `--json`：输出结构化 JSON（单条为 `{ok, kind, fields, mailbox, source, coords, warnings, phoneKind, phoneMobileOnly}`）。
- `--lang zh|en`（默认 `zh`）：文本输出标签语言。
- `--timeout`（默认 `25`）：单次 HTTP 请求超时秒数。
- `--name`（选填）：手动指定姓名，指定后不再随机；临时邮箱前缀按它的拉丁字母部分生成。
- `--gender male|female`（选填）：姓名性别，默认随机。
- `--list-countries`：只输出内置国家表 `[{ iso2, name, aliases }]`，不发起任何网络请求。
- `--cache-dir <目录>`（选填）：Nominatim 结果的本地缓存目录；默认用环境变量 `ADDRESS_CACHE_DIR`，都没有时用系统临时目录下的 `cosyee-address-cache`。同样的查询 30 天内直接读本地缓存，不再联网。
- `--no-cache`：关闭本地缓存，每次都联网（排查数据是否过期时用）。
- `--places <places.json.gz>`（选填）：离线地名表路径（默认取环境变量 `ADDRESS_PLACES`，或脚本同目录的 `places.json.gz`）。只给 `--country` 时从这里自动选一个地区 + 城市，不再把整国丢给 Nominatim。

地区 / 城市候选（级联下拉）来自随包离线 GeoNames 地名表（45 国的一级行政区与人口 ≥1 万城镇，含中日韩别名），不联网；美属免税州（AK / DE / MT / NH / OR）在面板里可筛选。

## 地址怎么选

只取**私人住址**，不选公共建筑：

1. 按国家用住宅检索词在地区 `viewbox` 内搜带门牌的住宅楼 / 住宅区：中国 `住宅`、`小区`、`公寓`；日本 `住宅`、`マンション`；韩国 `아파트`、`주택`；其他默认 `house`、`apartments`、`residential`。
2. 不够时在地区范围内随机取点做 `reverse?zoom=18`，只保留住宅门牌。
3. 过滤规则：`address` 里出现 `amenity` / `shop` / `office` / `tourism` / `leisure` / `healthcare` / `school` / `hospital` 等标签，或 `category` 是 `highway`、`boundary`、公共设施的一律丢弃；`building` 只接受 `yes` / `house` / `residential` / `apartments` / `terrace` 等住宅类型。

已知数据差异：

- 美国、英国、澳大利亚、德国：住宅普遍有门牌号，随机取点命中率高。
- 中国、日本、韩国、台湾：OSM 常只有「小区 / 住宅楼名 + 道路」而无门牌号。脚本仍会输出，并在 `warnings` 写「OSM 无门牌号」，此时地址只能精确到路名，不适合测「门牌不存在」类校验。
- 中国 OSM 部分路名为英文音译（如 `Little Pumpkin Street`），此时 `warnings` 标 `street.translit: true`，取值前先核对。

## 姓名怎么来

- 姓名按**语言区**而非国家堆表：中/台/港、日、韩、英（美/英/澳）、德、法、西、葡（巴西）、意、荷、波、俄、土、阿拉伯、印、泰、越、印尼。未收录的国家退回通用英文名，并在 `warnings` 写「姓名用了通用英文名」。
- 每个语言区取「常见名 + 常见姓」随机组合，**虚构占位**，不对应任何真实个人；顺序按当地习惯（中/日/韩/越姓在前，西文名在前）。
- 非拉丁姓名同时给拉丁拼写（如 `吴伟 / Wei Wu`、`小林 萌 / Moe Kobayashi`）；`--json` 里 `fields.name` 是本地写法，`fields.nameLatin` 是拉丁拼写，`fields.gender` 是性别。
- 临时邮箱前缀用姓名的拉丁部分（`weiwu4821@…`），让姓名、地址、邮箱属于同一个测试身份；`--name` 指定的中文名无法转拉丁时前缀退回 `user` + 数字。

## 字段来源与缺失说明

| 字段（zh / en） | 数据来源 | 缺失与边界处理 |
|---|---|---|
| 姓名 / `name` | 内置姓名库按地址所在语言区随机组合（`--name` 可覆盖） | 非拉丁姓名另给 `nameLatin`；无专用库的国家退回英文名并 warning |
| 地址 / `address` | Nominatim `display_name` | 原始完整地址串 |
| 街道 / `street` | `house_number + ' ' + road`（缺失时对坐标做 `reverse?zoom=18` 补查） | 无门牌时取 `road`（中国附小区/社区名），并写「OSM 无门牌号」warning |
| 区县 / `county` | 结果自带 `address.county` → `reverse?zoom=12` 行政区回查 → 市即县映射（旧金山 → San Francisco County）→ `suburb` / `city_district` / 街区名 | 只取到街区名时标 `weak` 提示不是行政县；全无则留空 + warning |
| 城市 / `city` | `city` / `town` / `village` / `municipality` / `city_district` | 中国直辖市的区级有时落在 `city`，照实输出 |
| 州 / `state` | `ISO3166-2-lvl4` 后缀（`US-CA`→`CA`、`JP-13`→`13`、`AU-NSW`→`NSW`） | 没有 subdivision 时用州全称；州全称也缺失则留空 |
| 州全称 / `stateFull` | `address.state` / `province` / `region`，缺失时用 `--region` | 只有两位代码（如德国 `BE`）且无法补全时留空，不重复缩写 |
| 邮编 / `postcode` | `address.postcode`（必要时 `reverse?zoom=18` 补查） | 部分国家/地区无邮编（如香港、阿联酋），留空并 warning |
| 电话号码 / `phone` | 个人手机号格式的**占位号** | 见下 |
| 临时邮箱 / `email` | `mail.tm` 动态建号 | 服务不可用或限流时降级为 `null` + warning |

### 电话号码

- 输出的是**个人手机号格式的占位号**（`phoneKind: personal`、`phoneMobileOnly: true`），文本输出末尾附「个人号占位，不可达」，不会冒充真实联系人。
- 美国 / 加拿大：使用 ITU 保留的虚构段 `555-01xx`，并按州选主城区区域码（如 `CA`→415、`TX`→512、`NY`→212）。
- 中国 `+86 138 xxxx xxxx`、日本 `+81 90-xxxx-xxxx`、英国 `+44 7700 900xxx`、澳大利亚 `+61 4xx xxx xxx`，其余国家按国家码生成。
- 不再使用 OSM 上的商户电话：那属于公共设施，不是个人号码。

## 临时邮箱查收件箱

脚本开启 `--email` 时，会在输出中给出本次创建的 `account` 与 `token`（凭据只出现在本次输出，不落盘）。需要查收验证邮件时，用返回的 `<token>` 调 `mail.tm` 接口：

```bash
# 查看收件箱列表
curl -s -H "Authorization: Bearer <token>" https://api.mail.tm/messages

# 查看单封邮件正文（<id> 取自列表中的 id）
curl -s -H "Authorization: Bearer <token>" https://api.mail.tm/messages/<id>
```

## 何时用内置浏览器补数据

默认**不要**开浏览器去抓地图页面（需要登录/同意页、DOM 易变，且会占用用户当前标签页）。只有在以下情况，且**用户明确要求**时才用内置浏览器人工兜底：

- 目标国家/地区在 OSM 缺少门牌、邮编或中文标准路名，用户要求核对真实门面信息。
- 使用内置浏览器时，务必开**新标签页**打开地图页面，不要覆盖或关闭用户当前正在看的标签页。

## 注意

- **Nominatim 使用条款**：公共实例严格限制 **1 req/s**，禁止批量抓取与重负载。脚本内置 ≥1.1s 请求间隔与 429/5xx 指数退避（最多 2 次），并将 `--count` 上限限制为 `5`。需要大批量测试地址时应切换自建 Nominatim 或商业 Geocoding 服务，不要循环高频调用本脚本。
- **不要编造地址**：地址校验测试需要真实存在的地理实体；除电话号码在标注 `personal-placeholder` 后使用占位号外，其余字段在 OSM 确实无数据时保持留空。
- **凭据不落盘**：临时邮箱的密码与 Bearer token 仅在本次标准输出中呈现，不要写入代码或配置文件。
