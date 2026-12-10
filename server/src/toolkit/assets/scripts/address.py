#!/usr/bin/env python3
"""按国家 / 地区从 OpenStreetMap Nominatim 获取真实测试地址，并可选创建 mail.tm 临时邮箱。

只使用 Python 标准库。所有输出强制 UTF-8（兼容 Windows 控制台）。
"""
import argparse
import json
import random
import re
import string
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

NOMINATIM_BASE = "https://nominatim.openstreetmap.org"
NOMINATIM_UA = "cosyee-toolkit-address/1.0"
NOMINATIM_MIN_INTERVAL = 1.1
MAIL_TM_BASE = "https://api.mail.tm"

# (iso2, iso3, en_name, aliases, dial_code)
COUNTRIES = [
    ("us", "usa", "United States", ["美国", "美利坚合众国", "usa", "u.s.", "u.s.a.", "united states of america", "america"], "1"),
    ("cn", "chn", "China", ["中国", "中华人民共和国", "中国大陆", "prc", "people's republic of china"], "86"),
    ("jp", "jpn", "Japan", ["日本", "日本国"], "81"),
    ("gb", "gbr", "United Kingdom", ["英国", "uk", "u.k.", "britain", "great britain", "england"], "44"),
    ("ca", "can", "Canada", ["加拿大"], "1"),
    ("au", "aus", "Australia", ["澳大利亚", "澳洲"], "61"),
    ("de", "deu", "Germany", ["德国", "deutschland"], "49"),
    ("fr", "fra", "France", ["法国"], "33"),
    ("it", "ita", "Italy", ["意大利", "italia"], "39"),
    ("es", "esp", "Spain", ["西班牙", "españa"], "34"),
    ("nl", "nld", "Netherlands", ["荷兰", "holland"], "31"),
    ("ch", "che", "Switzerland", ["瑞士"], "41"),
    ("se", "swe", "Sweden", ["瑞典"], "46"),
    ("no", "nor", "Norway", ["挪威"], "47"),
    ("dk", "dnk", "Denmark", ["丹麦"], "45"),
    ("fi", "fin", "Finland", ["芬兰"], "358"),
    ("be", "bel", "Belgium", ["比利时"], "32"),
    ("at", "aut", "Austria", ["奥地利"], "43"),
    ("ie", "irl", "Ireland", ["爱尔兰"], "353"),
    ("pt", "prt", "Portugal", ["葡萄牙"], "351"),
    ("pl", "pol", "Poland", ["波兰"], "48"),
    ("cz", "cze", "Czechia", ["捷克", "czech republic"], "420"),
    ("ru", "rus", "Russia", ["俄罗斯", "俄国", "russian federation"], "7"),
    ("kr", "kor", "South Korea", ["韩国", "大韩民国", "korea", "republic of korea"], "82"),
    ("sg", "sgp", "Singapore", ["新加坡"], "65"),
    ("hk", "hkg", "Hong Kong", ["香港", "中国香港"], "852"),
    ("tw", "twn", "Taiwan", ["台湾", "中国台湾"], "886"),
    ("mo", "mac", "Macao", ["澳门", "中国澳门", "macau"], "853"),
    ("my", "mys", "Malaysia", ["马来西亚", "大马"], "60"),
    ("th", "tha", "Thailand", ["泰国"], "66"),
    ("vn", "vnm", "Vietnam", ["越南", "viet nam"], "84"),
    ("id", "idn", "Indonesia", ["印度尼西亚", "印尼"], "62"),
    ("ph", "phl", "Philippines", ["菲律宾"], "63"),
    ("in", "ind", "India", ["印度"], "91"),
    ("nz", "nzl", "New Zealand", ["新西兰"], "64"),
    ("br", "bra", "Brazil", ["巴西"], "55"),
    ("mx", "mex", "Mexico", ["墨西哥"], "52"),
    ("ar", "arg", "Argentina", ["阿根廷"], "54"),
    ("cl", "chl", "Chile", ["智利"], "56"),
    ("za", "zaf", "South Africa", ["南非"], "27"),
    ("ae", "are", "United Arab Emirates", ["阿联酋", "阿拉伯联合酋长国", "uae"], "971"),
    ("sa", "sau", "Saudi Arabia", ["沙特阿拉伯", "沙特"], "966"),
    ("tr", "tur", "Turkey", ["土耳其", "türkiye"], "90"),
    ("il", "isr", "Israel", ["以色列"], "972"),
    ("eg", "egy", "Egypt", ["埃及"], "20"),
]

COUNTRY_MAP = {}
for _iso2, _iso3, _en, _aliases, _dial in COUNTRIES:
    _entry = {"iso2": _iso2, "iso3": _iso3, "en": _en, "dial": _dial}
    for _k in [_iso2, _iso3, _en.lower()] + [a.lower() for a in _aliases]:
        COUNTRY_MAP[_k] = _entry

_last_nominatim_ts = 0.0


def normalize_country(raw):
    key = raw.strip().lower()
    if key in COUNTRY_MAP:
        return dict(COUNTRY_MAP[key], raw=raw.strip(), matched=True)
    return {"iso2": "", "iso3": "", "en": raw.strip(), "dial": "", "raw": raw.strip(), "matched": False}


def country_codes_accept(iso2):
    if not iso2:
        return set()
    if iso2 in ("hk", "mo", "tw"):
        return {iso2, "cn"}
    return {iso2}


def _nominatim_wait():
    global _last_nominatim_ts
    now = time.monotonic()
    gap = NOMINATIM_MIN_INTERVAL - (now - _last_nominatim_ts)
    if gap > 0:
        time.sleep(gap)
    _last_nominatim_ts = time.monotonic()


def nominatim_get(path, params, timeout):
    url = f"{NOMINATIM_BASE}{path}?{urllib.parse.urlencode(params)}"
    last_err = None
    for attempt in range(3):
        _nominatim_wait()
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": NOMINATIM_UA,
                "Accept": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return json.loads(raw)
        except urllib.error.HTTPError as e:
            last_err = f"HTTP {e.code}"
            if e.code in (429, 500, 502, 503, 504) and attempt < 2:
                time.sleep(2.0 * (2 ** attempt))
                continue
            raise RuntimeError(
                f"Nominatim 请求失败 ({last_err})；公共实例限速 1 req/s 且禁止批量/重负载，请稍后重试或降低 --count。"
            ) from e
        except (urllib.error.URLError, TimeoutError, ValueError) as e:
            last_err = str(e)
            if attempt < 2:
                time.sleep(2.0 * (2 ** attempt))
                continue
            raise RuntimeError(
                f"Nominatim 请求失败 ({last_err})；请检查网络或稍后重试。"
            ) from e
    raise RuntimeError(f"Nominatim 请求失败 ({last_err})")


def _has_cjk(text):
    return bool(re.search(r"[\u4e00-\u9fff\u3040-\u30ff]", text or ""))


def _country_query_token(country_info, region, city):
    if not country_info["matched"]:
        return country_info["raw"]
    if _has_cjk(region) or _has_cjk(city):
        return country_info["raw"]
    return country_info["en"]


def _bbox_list(item):
    # Nominatim boundingbox: [lat_min, lat_max, lon_min, lon_max]
    return [float(x) for x in item["boundingbox"]]


CITY_SPAN = 0.045


def _shrink_bbox(bbox, has_city=False, center=None):
    """把行政区 bbox 收成适合随机取点的范围。
    城市 bbox 常把大片水域/飞地算进来（旧金山含太平洋，1.5° 宽；静安区含江苏飞地），
    有城市时以条目质心为中心取 ±CITY_SPAN；只有州/省时保持原样（跨度超过 2° 时按几何中心收窄）。
    返回值始终落在原 bbox 内。"""
    lat_min, lat_max, lon_min, lon_max = bbox
    if has_city:
        clat = center[0] if center and center[0] is not None else (lat_min + lat_max) / 2.0
        clon = center[1] if center and center[1] is not None else (lon_min + lon_max) / 2.0
        clat = min(max(clat, lat_min), lat_max)
        clon = min(max(clon, lon_min), lon_max)
        return [
            max(lat_min, clat - CITY_SPAN),
            min(lat_max, clat + CITY_SPAN),
            max(lon_min, clon - CITY_SPAN),
            min(lon_max, clon + CITY_SPAN),
        ]
    bbox_lat = (lat_min + lat_max) / 2.0
    bbox_lon = (lon_min + lon_max) / 2.0
    if (lat_max - lat_min) > 2.0:
        lat_min, lat_max = bbox_lat - 0.25, bbox_lat + 0.25
    if (lon_max - lon_min) > 2.0:
        lon_min, lon_max = bbox_lon - 0.25, bbox_lon + 0.25
    return [lat_min, lat_max, lon_min, lon_max]


def _viewbox_param(bbox):
    # viewbox 参数顺序必须是 lon_min,lat_max,lon_max,lat_min
    lat_min, lat_max, lon_min, lon_max = bbox
    return f"{lon_min:.6f},{lat_max:.6f},{lon_max:.6f},{lat_min:.6f}"


def _build_viewbox(item, has_city=False):
    center = (float(item["lat"]) if item.get("lat") else None, float(item["lon"]) if item.get("lon") else None)
    return _viewbox_param(_shrink_bbox(_bbox_list(item), has_city=has_city, center=center))


def _is_country_feature(item, iso2):
    """国家条目（name:en 等于国家名、无上级行政区）不当作地区中心。"""
    addr = item.get("address") or {}
    if (addr.get("country_code") or "").lower() != iso2:
        return False
    return not any(addr.get(k) for k in ("city", "town", "village", "state", "province", "county", "suburb"))


def resolve_place(country_info, region, city, timeout):
    c_tok = _country_query_token(country_info, region, city)
    queries = []
    if city and region:
        queries.append(f"{city} {region} {c_tok}")
    if city:
        queries.append(f"{city} {c_tok}")
    if region:
        queries.append(f"{region} {c_tok}")
    if not queries:
        queries.append(c_tok)
    else:
        queries.append(c_tok)

    seen = set()
    accept_codes = country_codes_accept(country_info["iso2"])
    for q in queries:
        q = q.strip()
        if not q or q in seen:
            continue
        seen.add(q)
        results = nominatim_get(
            "/search",
            {"q": q, "format": "jsonv2", "addressdetails": "1", "limit": "3"},
            timeout,
        )
        if not isinstance(results, list):
            continue
        for item in results:
            bbox = item.get("boundingbox")
            if not bbox or len(bbox) != 4:
                continue
            addr = item.get("address") or {}
            cc = (addr.get("country_code") or "").lower()
            if accept_codes and cc and cc not in accept_codes:
                continue
            if (city or region) and _is_country_feature(item, cc or country_info["iso2"]):
                continue
            # 行政区 / 城市地物优先；POI（酒店、餐馆、商店…）不算地区中心
            cat = (item.get("category") or "").lower()
            if cat in ("amenity", "shop", "tourism", "office", "leisure", "healthcare", "craft", "historic"):
                continue
            # 请求了城市/州时，要求结果里的 state 与 region 对得上，避免同名地名（如拉斯维加斯的 New York 酒店）
            if region and addr.get("state") and region.strip().lower() not in str(addr.get("state")).lower() and str(addr.get("state")).lower() not in region.strip().lower():
                continue
            return item, _build_viewbox(item, has_city=bool(city))
    return None, None


def _matches_area(item, tokens, want_state=""):
    """行政区 bbox 常包含相邻城市（旧金山 bbox 覆盖到奥克兰），按地址文本里是否出现请求的地名过滤。
    - xyz / XYZ：整词匹配，避免 York 命中 Yorkshire。
    - 非拉丁地名（中文/日文等）：按「整段」或「按行政级别切开的片段」匹配，
      避免「上海」子串命中「上海火车站」这类无关地名。
    - 请求了城市级地名（want_state 非空，如「徐汇区」）时，非拉丁地名要求整段出现。"""
    if not tokens:
        return True
    addr = item.get("address") or {}
    text = " ".join([str(v) for v in addr.values()] + [str(item.get("display_name") or "")])
    low = text.lower()
    words = set(re.findall(r"[a-z0-9]+", low))
    strict = want_state
    for t in tokens:
        tl = t.strip().lower()
        if not tl:
            continue
        if strict and not re.fullmatch(r"[a-z0-9 ]+", tl):
            # 区/县级地名必须整段出现，避免「上海」匹配到别的区或相邻街道
            if tl in low:
                return True
            continue
        if re.fullmatch(r"[a-z0-9 ]+", tl):
            if tl in words or " " in tl and tl in low:
                return True
        else:
            if tl in low:
                return True
            # 「上海市」「静安区」→ 去掉末尾行政级别字后，要求出现完整地名
            for suffix in ("特别行政区", "自治区", "省", "市", "区", "县", "町", "村", "府", "都", "道", "州"):
                if tl.endswith(suffix) and len(tl) > len(suffix):
                    if tl[: -len(suffix)] in low:
                        return True
                    break
    return False


def reverse_enrich(item, timeout):
    lat = item.get("lat")
    lon = item.get("lon")
    if not lat or not lon:
        return {}
    try:
        data = nominatim_get(
            "/reverse",
            {
                "lat": str(lat),
                "lon": str(lon),
                "format": "jsonv2",
                "zoom": "18",
                "addressdetails": "1",
            },
            timeout,
        )
        return data.get("address") or {} if isinstance(data, dict) else {}
    except RuntimeError:
        return {}


# 各州主城区区域码（只取一个，保证和城市对得上）
US_AREA_CODES = {
    "ca": "415", "tx": "512", "ny": "212", "wa": "206", "il": "312",
    "ma": "617", "fl": "305", "or": "503", "co": "303", "az": "602",
    "ga": "404", "nc": "704", "oh": "614", "pa": "215", "mi": "313",
    "mn": "612", "mo": "314", "tn": "615", "nv": "702", "ut": "801",
}

# 各国「个人手机号」的本地格式。遵循 ITU 为其保留的 555-01xx 虚构号段（美国/加拿大）
# 或明显的占位号段，保证格式合法、全球不可达，不会拨到真人。
def _personal_mobile(country_info):
    iso2 = country_info["iso2"]
    if iso2 in ("us", "ca"):
        return None  # 由调用方按州选区域码
    if iso2 == "cn":
        return f"+86 138 {random.randint(1000, 9999)} {random.randint(1000, 9999)}"
    if iso2 == "jp":
        return f"+81 90-{random.randint(1000, 9999)}-{random.randint(1000, 9999)}"
    if iso2 == "gb":
        return f"+44 7700 900{random.randint(100, 999)}"
    if iso2 == "au":
        return f"+61 4{random.randint(100, 999)} {random.randint(100, 999)} {random.randint(100, 999)}"
    if iso2 == "kr":
        return f"+82 10-{random.randint(1000, 9999)}-{random.randint(1000, 9999)}"
    if iso2 == "sg":
        return f"+65 8{random.randint(100, 999)} {random.randint(1000, 9999)}"
    if iso2 == "hk":
        return f"+852 5{random.randint(100, 999)} {random.randint(1000, 9999)}"
    if iso2 == "tw":
        return f"+886 9{random.randint(10, 99)} {random.randint(100, 999)} {random.randint(100, 999)}"
    if iso2 == "de":
        return f"+49 15{random.randint(10, 99)} {random.randint(1000000, 9999999)}"
    if iso2 == "fr":
        return f"+33 6 {random.randint(10, 99)} {random.randint(10, 99)} {random.randint(10, 99)} {random.randint(10, 99)}"
    dial = country_info["dial"]
    if dial:
        return f"+{dial} {random.randint(100, 999)} {random.randint(1000, 9999)}"
    return f"+1 555-01{random.randint(00, 99):02d}"


def synthetic_phone(country_info, state_code="", real=""):
    """返回 (号码, 类型)。类型：osm=OSM 上的真实号码（通常是商户）；
    personal=按个人手机号格式生成的占位号；state=用州区域码的占位号。
    绝不返回公共设施/商户号码冒充个人号。"""
    if real:
        return real, "osm"
    if country_info["iso2"] in ("us", "ca"):
        area = US_AREA_CODES.get((state_code or "").lower(), "202")
        return f"+1 ({area}) 555-01{random.randint(0, 99):02d}", "personal"
    phone = _personal_mobile(country_info)
    return phone, "personal"


def create_mail_tm(timeout):
    def _req(method, path, payload=None):
        url = f"{MAIL_TM_BASE}{path}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {
            "User-Agent": NOMINATIM_UA,
            "Accept": "application/json",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw.strip() else {}

    domains_resp = _req("GET", "/domains")
    if isinstance(domains_resp, list):
        domains = domains_resp
    elif isinstance(domains_resp, dict):
        domains = domains_resp.get("hydra:member") or []
    else:
        domains = []

    domain = None
    for d in domains:
        if isinstance(d, dict) and d.get("isActive", True) and d.get("domain"):
            domain = d["domain"]
            break
    if not domain:
        raise RuntimeError("mail.tm 无可用域名")

    local = "".join(random.choices(string.ascii_lowercase + string.digits, k=10))
    alphabet = string.ascii_letters + string.digits
    password = "".join(random.choices(alphabet, k=16))
    address = f"{local}@{domain}"

    _req("POST", "/accounts", {"address": address, "password": password})
    tok_resp = _req("POST", "/token", {"address": address, "password": password})
    token = tok_resp.get("token")
    if not token:
        raise RuntimeError("mail.tm 未返回 token")
    return address, {"api": "mail.tm", "account": address, "token": token}


def _same_admin(iso_lvl4, place_lvl4):
    """POI 与地区的 ISO3166-2 代码一致视为同行政区；任一缺失时不做判断（交给地名文本校验）。"""
    if not iso_lvl4 or not place_lvl4:
        return True
    return iso_lvl4 == place_lvl4


RESIDENTIAL_BUILDING_TYPES = {"yes", "house", "residential", "detached", "apartments", "terrace", "semidetached_house", "bungalow"}
PUBLIC_CATEGORIES = {"amenity", "shop", "tourism", "leisure", "office", "healthcare", "historic", "man_made", "sport", "highway", "aeroway", "railway", "public_transport", "military", "emergency", "landuse"}


# 反向解析时 address 里出现这些键，说明该点是商户或机构（公寓楼里开了店也算），不是纯住址
NON_RESIDENTIAL_ADDR_KEYS = (
    "shop", "amenity", "office", "tourism", "leisure", "healthcare", "craft", "industrial",
    "club", "sport", "public_transport", "railway", "aeroway", "school", "hospital",
    "university", "college", "kindergarten", "place_of_worship", "government", "military",
)

# 设施名里的关键词：名称包含这些词的一律当成公共建筑
INSTITUTION_WORDS = (
    "care", "clinic", "hospital", "school", "college", "university", "church", "campus",
    "hotel", "hostel", "museum", "library", "police", "fire station", "station", "mall",
    "plaza", "market", "restaurant", "cafe", "coffee", "shop", "store", "salon", "office",
    "center", "centre", "academy", "institute", "foundation", "company", "corp", "inc",
    "医院", "诊所", "学校", "大学", "学院", "酒店", "宾馆", "商场", "超市", "公司", "机关",
    "办公", "少年宫", "图书馆", "博物馆", "车站", "地铁", "机场",
)


def is_residential(item):
    """反向解析到的是不是「一户住址」：
    - 楼/门牌类（building / house）可以，但名称带机构/商户关键词的排除（如「某某 Residential Care」）；
    - 医院、学校、商场、机关、景区、写字楼、商户等一律排除。"""
    cat = (item.get("category") or "").lower()
    typ = (item.get("type") or "").lower()
    addr = item.get("address") or {}
    if not (addr.get("house_number") and addr.get("road")):
        return False
    if any(addr.get(k) for k in NON_RESIDENTIAL_ADDR_KEYS):
        return False
    name = str(item.get("name") or "").strip().lower()
    if name and any(w in name for w in INSTITUTION_WORDS):
        return False
    if cat == "building":
        return typ in RESIDENTIAL_BUILDING_TYPES
    if cat in ("place", "house"):
        return typ in ("house", "residential", "apartments")
    if cat in PUBLIC_CATEGORIES:
        return False
    # 没有类别（纯建筑）且名称不像机构：视为住宅
    return cat == ""


# 各国「住宅区/住宅楼」的检索词，以及允许当作住宅地址的 OSM 类别。
# 中国实测「小区」能搜到 residential 区域、「住宅」能搜到带门牌的住宅楼；
# 日本、韩国等 OSM 住址门牌缺失严重，检索词命中后仍走 is_residential 过滤。
RESIDENTIAL_TERMS = {
    "cn": (["住宅", "小区", "公寓"], {"building", "place", "landuse", "residential", "protected_area"}),
    "jp": (["住宅", "マンション"], {"building", "place", "landuse"}),
    "kr": (["아파트", "주택"], {"building", "place", "landuse"}),
    "tw": (["住宅", "公寓"], {"building", "place", "landuse"}),
    "hk": (["住宅", "屋邨"], {"building", "place", "landuse"}),
}
DEFAULT_RESIDENTIAL_TERMS = (["house", "apartments", "residential"], {"building", "place", "landuse"})

# 门牌/路名不全时可以接受的地区（靠住宅楼名 + 路名定位）
PARTIAL_ADDRESS_COUNTRIES = ("cn", "jp", "kr", "tw", "hk")


def _pick_from_search(term, bbox, want_cc, allowed_cats, tokens, taken, timeout=25, limit=50, city_token=""):
    """在 bbox 内按检索词找住宅楼/住宅区；门牌不全的地区允许只靠「楼名 + 路名」。"""
    lat_min, lat_max, lon_min, lon_max = bbox
    viewbox = f"{lon_min:.6f},{lat_max:.6f},{lon_max:.6f},{lat_min:.6f}"
    try:
        results = nominatim_get(
            "/search",
            {
                "q": term,
                "viewbox": viewbox,
                "bounded": "1",
                "format": "jsonv2",
                "addressdetails": "1",
                "extratags": "1",
                "limit": str(limit),
            },
            timeout,
        )
    except RuntimeError:
        return []
    if not isinstance(results, list):
        return []
    out = []
    for item in results:
        addr = item.get("address") or {}
        cc = (addr.get("country_code") or "").lower()
        if want_cc and cc and cc != want_cc:
            continue
        cat = (item.get("category") or "").lower()
        if cat not in allowed_cats:
            continue
        has_number = bool(addr.get("house_number") and addr.get("road"))
        # 中国/日本等地 OSM 多数只有住宅楼名和道路，没有门牌号；这类仍可用，后面标 warning
        has_area = bool(addr.get("road") or addr.get("residential"))
        if not (has_number or (want_cc in PARTIAL_ADDRESS_COUNTRIES and has_area and item.get("name"))):
            continue
        if any(addr.get(k) for k in NON_RESIDENTIAL_ADDR_KEYS):
            continue
        name = str(item.get("name") or "").lower()
        if name and any(w in name for w in INSTITUTION_WORDS):
            continue
        key = (addr.get("house_number"), addr.get("road"), addr.get("postcode"))
        if key in taken:
            continue
        if tokens and not _matches_area(item, tokens, want_state=city_token):
            continue
        out.append(item)
    return out


def sample_residentials(place, bbox, count, timeout, tokens=(), iso2="", city_token=""):
    """按国家取私人住址：
    1. 先用该国的住宅检索词在 bbox 内搜带门牌的住宅楼/住宅区；
    2. 不够时在 bbox 内随机取点 reverse(zoom=18)，只保留私人住址。
    中国、日本等地检索词命中率更高；美国/英国随机取点更稳。"""
    want_cc = ((place.get("address") or {}).get("country_code") or iso2 or "").lower()
    terms, allowed_cats = RESIDENTIAL_TERMS.get(want_cc, DEFAULT_RESIDENTIAL_TERMS)
    warnings = []
    picked = []
    taken = set()

    def strict_ok(item):
        return not city_token or _matches_area(item, [city_token], want_state=city_token)

    # 先按严格匹配搜（要求地址里出现完整城市/区名），不够再放宽
    for strict in (True, False):
        for term in terms:
            if len(picked) >= count:
                break
            for item in _pick_from_search(term, bbox, want_cc, allowed_cats, tokens if not strict else [], taken, timeout=timeout):
                if strict and not strict_ok(item):
                    continue
                addr = item.get("address") or {}
                key = (addr.get("house_number"), addr.get("road"), addr.get("postcode"))
                if key in taken:
                    continue
                taken.add(key)
                picked.append(item)
                if len(picked) >= count:
                    break
        if len(picked) >= count:
            break

    # 补充：随机取点（对地名过滤放宽，bbox 已是小范围）
    attempts = 0
    max_attempts = 10 + count * 5
    while len(picked) < count and attempts < max_attempts:
        attempts += 1
        lat = random.uniform(bbox[0], bbox[1])
        lon = random.uniform(bbox[2], bbox[3])
        try:
            data = nominatim_get(
                "/reverse",
                {"lat": f"{lat:.6f}", "lon": f"{lon:.6f}", "format": "jsonv2", "zoom": "18", "addressdetails": "1"},
                timeout,
            )
        except RuntimeError:
            continue
        if not isinstance(data, dict):
            continue
        addr = data.get("address") or {}
        cc = (addr.get("country_code") or "").lower()
        if want_cc and cc and cc != want_cc:
            continue
        key = (addr.get("house_number"), addr.get("road"), addr.get("postcode"))
        if not key[0] or not key[1] or key in taken:
            continue
        if not is_residential(data):
            continue
        taken.add(key)
        picked.append(
            {
                "place_id": data.get("place_id"),
                "osm_type": data.get("osm_type"),
                "osm_id": data.get("osm_id"),
                "lat": data.get("lat"),
                "lon": data.get("lon"),
                "display_name": data.get("display_name"),
                "address": addr,
                "extratags": {},
            }
        )
    if not picked:
        warnings.append("未取到私人住址门牌（该地区 OSM 可能只有街道级数据），可重试或换一个城市")
    return picked, warnings


# 市县合一 / 独立市：Nominatim 不给 county，但地址校验表单通常要求填
CONSOLIDATED_COUNTIES = {
    "san francisco": "San Francisco County",
    "denver": "Denver County",
    "philadelphia": "Philadelphia County",
    "broomfield": "Broomfield County",
    "new orleans": "Orleans Parish",
    "baltimore": "Baltimore city",
    "st. louis": "St. Louis city",
}


def resolve_county(addr, place_addr, timeout):
    """区县来源按可靠度：搜索结果自带 county > zoom=12 行政区回查 > suburb/city_district。
    zoom=10 的回查不可靠（旧金山实测无 county），不用。"""
    if addr.get("county"):
        return addr["county"].strip(), "osm"
    lat, lon = addr.get("_lat"), addr.get("_lon")
    city = (addr.get("city") or addr.get("town") or addr.get("village") or "").strip()
    if lat and lon:
        try:
            data = nominatim_get(
                "/reverse",
                {"lat": str(lat), "lon": str(lon), "format": "jsonv2", "zoom": "12", "addressdetails": "1"},
                timeout,
            )
            rev = data.get("address") or {}
            county = (rev.get("county") or "").strip()
            if county and _same_admin(rev.get("ISO3166-2-lvl4") or "", (place_addr or {}).get("ISO3166-2-lvl4") or ""):
                # 市即县（旧金山）时不重复输出
                if county.lower() != city.lower() + " county":
                    return county, "reverse-12"
        except RuntimeError:
            pass
    consolidated = CONSOLIDATED_COUNTIES.get(city.lower())
    if consolidated:
        return consolidated, "consolidated"
    for k in ("suburb", "city_district", "borough", "district", "town"):
        if addr.get(k):
            # 区/县字段优先；只有街区名（旧金山 Castro District）不够，标出来
            if k in ("suburb", "city_district", "borough", "district"):
                return addr[k].strip(), "fallback"
            return addr[k].strip(), "weak"
    return "", "none"


def assemble_record(item, country_info, want_phone, want_email, base_warnings, timeout, place_addr=None, region_hint=""):
    warnings = list(base_warnings)
    orig_addr = dict(item.get("address") or {})
    extra = dict(item.get("extratags") or {})
    iso2 = (orig_addr.get("country_code") or country_info["iso2"] or "").lower()

    # 门牌或邮编缺失时用 reverse(zoom=18) 补充；区县单独走 resolve_county
    addr = dict(orig_addr)
    if not addr.get("house_number") or not addr.get("postcode") or not addr.get("road"):
        rev = reverse_enrich(item, timeout)
        for k in ("house_number", "road", "postcode", "city", "town", "village", "municipality", "state", "province", "ISO3166-2-lvl4"):
            if not addr.get(k) and rev.get(k):
                addr[k] = rev[k]

    # 街道
    house = (addr.get("house_number") or "").strip()
    road = (addr.get("road") or "").strip()
    if house and road:
        street = f"{house} {road}"
    elif road:
        street = road
        if iso2 == "cn":
            supplement = (addr.get("retail") or addr.get("quarter") or "").strip()
            if supplement and supplement not in street:
                street = f"{road} ({supplement})"
    else:
        street = (item.get("name") or (item.get("display_name") or "").split(",")[0]).strip()
        if street:
            warnings.append("OSM 缺少 road 字段，街道已回退为地点名")
        else:
            warnings.append("OSM 无街道数据")

    if not house:
        warnings.append("OSM 无门牌号：街道只能精确到路名，测试校验「门牌不存在」时请改用美国/英国等有门牌的城市")

    if iso2 == "cn" and street and not re.search(r"[一-鿿]", street):
        warnings.append("street.translit: true（OSM 中国路名常为英文/拼音音译）")

    # 区县
    addr_for_county = dict(addr)
    addr_for_county["_lat"] = item.get("lat")
    addr_for_county["_lon"] = item.get("lon")
    county, county_src = resolve_county(addr_for_county, place_addr, timeout)
    if county_src == "fallback":
        warnings.append("OSM 无 county 字段，区县取自 suburb/街区名")
    if county_src == "weak":
        warnings.append("OSM 无 county 字段，区县只取到街区名，可能不是行政县")
    if not county:
        warnings.append("OSM 无区县数据")

    # 城市
    city = (
        addr.get("city")
        or addr.get("town")
        or addr.get("village")
        or addr.get("municipality")
        or addr.get("city_district")
        or ""
    ).strip()
    if not city and iso2 == "cn":
        city = (addr.get("state") or "").strip()

    # 州 / 州全称
    state_full = (addr.get("state") or addr.get("province") or addr.get("region") or "").strip()
    iso_lvl4 = (addr.get("ISO3166-2-lvl4") or "").strip()
    if not state_full and place_addr:
        p_lvl4 = (place_addr.get("ISO3166-2-lvl4") or "").strip()
        if not iso_lvl4 or not p_lvl4 or iso_lvl4 == p_lvl4:
            state_full = (place_addr.get("state") or place_addr.get("province") or place_addr.get("region") or "").strip()
    # 州缩写取 ISO3166-2 后缀（US-CA → CA、JP-13 → 13、AU-NSW → NSW）；没有后缀时用全称
    state = ""
    if "-" in iso_lvl4:
        state = iso_lvl4.split("-", 1)[1].strip()
    if not state:
        state = state_full
    # 州全称缺失或只是两位代码（德国 BE）时，用请求里给的省/都道府县补；补不上就留空，不重复缩写
    if not state_full or (len(state_full) <= 3 and state_full == state):
        hint = (region_hint or "").strip()
        state_full = hint if hint and hint != state else ""

    # 邮编
    postcode = (addr.get("postcode") or "").strip()
    if not postcode:
        warnings.append("OSM 无邮编数据")

    # 电话号码：个人号码
    phone = ""
    phone_kind = ""
    if want_phone:
        # 用个人手机号格式生成占位号：住宅在 OSM 里没有电话，商户电话又不能当个人号
        phone, phone_kind = synthetic_phone(country_info, state_code=state)
        warnings.append("phone: personal-placeholder（个人手机号格式的占位号，非真实号码）")
    phone_mobile_only = phone_kind == "personal"

    # 临时邮箱
    email = None
    mailbox = None
    if want_email:
        try:
            email, mailbox = create_mail_tm(timeout)
        except Exception as e:
            warnings.append(f"mail.tm 临时邮箱创建失败: {e}")

    osm_type = item.get("osm_type") or ""
    osm_id = item.get("osm_id") or ""
    if osm_type and osm_id:
        source = f"https://www.openstreetmap.org/{osm_type}/{osm_id}"
    else:
        source = f"{NOMINATIM_BASE}/ui/details.html?place_id={item.get('place_id', '')}"

    coords = {
        "lat": round(float(item["lat"]), 6) if item.get("lat") else None,
        "lon": round(float(item["lon"]), 6) if item.get("lon") else None,
    }

    fields = {
        "address": (item.get("display_name") or "").strip(),
        "street": street,
        "county": county,
        "city": city,
        "state": state,
        "stateFull": state_full,
        "postcode": postcode,
        "phone": phone,
    }
    if want_email:
        fields["email"] = email

    rec = {
        "ok": True,
        "kind": "residential",
        "fields": fields,
        "source": source,
        "coords": coords,
        "warnings": warnings,
    }
    if want_phone:
        rec["phoneKind"] = phone_kind
        rec["phoneMobileOnly"] = phone_mobile_only
    if want_email:
        rec["mailbox"] = mailbox
    return rec


def phone_display(record, lang):
    """个人占位号在末尾标注，避免被当成真实联系方式直接拨出。"""
    phone = record["fields"].get("phone") or ""
    if phone and record.get("phoneMobileOnly"):
        return f"{phone}（个人号占位，不可达）" if lang == "zh" else f"{phone} (personal placeholder, not reachable)"
    return phone


def format_text(record, lang):
    f = record["fields"]
    has_email = "email" in f
    if lang == "en":
        rows = [
            ("address", f["address"]),
            ("street", f["street"]),
            ("county", f["county"]),
            ("city", f["city"]),
            ("state", f["state"]),
            ("stateFull", f["stateFull"]),
            ("postcode", f["postcode"]),
            ("phone", phone_display(record, "en")),
        ]
        if has_email:
            rows.append(("email", f["email"] or ""))
        meta_labels = ("mailbox", "source", "coords", "warnings")
        pad = 12
    else:
        rows = [
            ("地址", f["address"]),
            ("街道", f["street"]),
            ("区县", f["county"]),
            ("城市", f["city"]),
            ("州", f["state"]),
            ("州全称", f["stateFull"]),
            ("邮编", f["postcode"]),
            ("电话号码", phone_display(record, "zh")),
        ]
        if has_email:
            rows.append(("临时邮箱", f["email"] or ""))
        meta_labels = ("邮箱令牌", "来源", "坐标", "提示")
        pad = 10

    lines = []
    for k, v in rows:
        lines.append(f"{k:<{pad}} {v}")

    mb = record.get("mailbox")
    if mb:
        lines.append(f"{meta_labels[0]:<{pad}} api={mb['api']} account={mb['account']} token={mb['token']}")
    lines.append(f"{meta_labels[1]:<{pad}} {record['source']}")
    c = record["coords"]
    if c["lat"] is not None and c["lon"] is not None:
        lines.append(f"{meta_labels[2]:<{pad}} {c['lat']}, {c['lon']}")
    if record["warnings"]:
        lines.append(f"{meta_labels[3]:<{pad}} {'; '.join(record['warnings'])}")
    return "\n".join(lines)


def parse_args(argv):
    p = argparse.ArgumentParser(description="按国家/地区从 OpenStreetMap 获取真实测试地址")
    p.add_argument("--country", required=True, help="国家名（中文 / 英文 / ISO2 / ISO3）")
    p.add_argument("--region", default="", help="州 / 省 / 都道府县")
    p.add_argument("--city", default="", help="城市 / 区")
    p.add_argument("--count", type=int, default=1, help="返回条数（1..5，默认 1）")
    p.add_argument("--phone", dest="phone", action="store_true", default=True, help="输出电话（默认开启）")
    p.add_argument("--no-phone", dest="phone", action="store_false", help="不输出电话")
    p.add_argument("--email", dest="email", action="store_true", default=True, help="创建 mail.tm 临时邮箱（默认开启）")
    p.add_argument("--no-email", dest="email", action="store_false", help="不创建临时邮箱")
    p.add_argument("--json", dest="as_json", action="store_true", help="输出 JSON")
    p.add_argument("--lang", choices=["zh", "en"], default="zh", help="文本输出语言（默认 zh）")
    p.add_argument("--timeout", type=float, default=25.0, help="单次请求超时秒数（默认 25）")
    return p.parse_args(argv)


def fail(msg, as_json, hint=None):
    if as_json:
        obj = {"ok": False, "error": msg}
        if hint:
            obj["hint"] = hint
        print(json.dumps(obj, ensure_ascii=False))
    else:
        print(f"错误: {msg}", file=sys.stderr)
        if hint:
            print(f"提示: {hint}", file=sys.stderr)
    return 1


def main(argv=None):
    args = parse_args(argv if argv is not None else sys.argv[1:])
    if args.count < 1 or args.count > 5:
        return fail("--count 必须在 1..5 之间（Nominatim 公共实例禁止批量抓取）", args.as_json)

    country_info = normalize_country(args.country)
    base_warnings = []
    if not country_info["matched"]:
        base_warnings.append(f"国家名未在内置表中识别，已按原值交给 Nominatim 尝试: {country_info['raw']}")

    try:
        place, viewbox = resolve_place(country_info, args.region.strip(), args.city.strip(), args.timeout)
        if not place or not viewbox:
            return fail(
                f"未能在 Nominatim 解析到地区: country={args.country!r} region={args.region!r} city={args.city!r}",
                args.as_json,
                hint="请检查国家/州/城市拼写，或改用英文地名重试。",
            )

        iso2 = (place.get("address") or {}).get("country_code", "").lower() or country_info["iso2"]
        if not country_info["iso2"] and iso2:
            country_info["iso2"] = iso2

        tokens = [t.lower() for t in (args.city.strip(), args.region.strip()) if t]
        center = (float(place["lat"]) if place.get("lat") else None, float(place["lon"]) if place.get("lon") else None)
        bbox = _shrink_bbox(_bbox_list(place), has_city=bool(args.city.strip()), center=center)
        targets, sample_warnings = sample_residentials(place, bbox, args.count, args.timeout, tokens=tokens, iso2=iso2, city_token=args.city.strip())
        base_warnings.extend(sample_warnings)
        if not targets:
            return fail(
                "未在该地区取到私人住址门牌",
                args.as_json,
                hint="OSM 在中国、日本等地多数只有街道级数据；可改用英文城市名、换一个国家（如美国）或降低 --count。",
            )

        records = []
        place_addr = place.get("address") or {}
        for idx, poi in enumerate(targets):
            if idx > 0 and args.email:
                time.sleep(0.3)
            rec = assemble_record(
                poi,
                country_info,
                args.phone,
                args.email,
                base_warnings,
                args.timeout,
                place_addr=place_addr,
                region_hint=args.region,
            )
            if not rec["fields"]["street"] or rec["fields"].get("kind") == "poi":
                continue
            records.append(rec)
    except RuntimeError as e:
        return fail(str(e), args.as_json)

    if args.as_json:
        if args.count == 1:
            print(json.dumps(records[0], ensure_ascii=False, indent=2))
        else:
            print(json.dumps({"ok": True, "count": len(records), "items": records}, ensure_ascii=False, indent=2))
    else:
        for idx, rec in enumerate(records):
            if len(records) > 1:
                if idx > 0:
                    print()
                print(f"--- [{idx + 1}/{len(records)}] ---")
            print(format_text(rec, args.lang))
    return 0


if __name__ == "__main__":
    sys.exit(main())
