#!/usr/bin/env python3
"""将 Tailscale OAuth 凭据从 stdin 写回 本应用的本机服务并验证权限。

只用标准库，Python 3 兼容 Windows。兼容 `cosyee-browser eval` 的双层 JSON 编码输出。
Client Secret 绝不打印到 stdout / stderr。

用法:
  cosyee-browser eval '...' | python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/save_cred.py"
  python3 -I "{{TOOLKIT_DIR}}/scripts/tailnet/save_cred.py" --status
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request


def configure_stdio():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def read_agent_api_file():
    candidates = []
    if os.environ.get("COSYEE_AGENT_API_FILE"):
        candidates.append(os.environ["COSYEE_AGENT_API_FILE"])
    if os.environ.get("COSYEE_HOME"):
        candidates.append(os.path.join(os.environ["COSYEE_HOME"], "agent-api.json"))
    home = os.path.expanduser("~")
    if home:
        candidates.append(os.path.join(home, ".cosyee", "agent-api.json"))
    for path in candidates:
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                url = data.get("url")
                tok = data.get("token")
                return (
                    url.strip() if isinstance(url, str) else "",
                    tok.strip() if isinstance(tok, str) else "",
                )
        except Exception:
            continue
    return "", ""


def load_api_config():
    url = (os.environ.get("COSYEE_API_URL") or "").strip()
    token = (os.environ.get("COSYEE_AGENT_TOKEN") or "").strip()
    if not url or not token:
        file_url, file_tok = read_agent_api_file()
        url = url or file_url
        token = token or file_tok
    return url.rstrip("/"), token


def unwrap_json_payload(raw_text):
    """解析 stdin 中的 JSON；兼容 cosyee-browser eval 的双层 JSON 字符串输出。"""
    text = raw_text.strip()
    if not text:
        return None

    def try_parse(s):
        try:
            v = json.loads(s)
        except Exception:
            return None
        # 最多再解两层（兼容 eval 输出的 JSON 字符串，以及 --json 包装）
        for _ in range(2):
            if isinstance(v, str):
                try:
                    v = json.loads(v)
                except Exception:
                    return None
            elif isinstance(v, dict) and "clientId" not in v:
                inner = v.get("result")
                if inner is None and isinstance(v.get("data"), dict):
                    inner = v["data"].get("result")
                if inner is not None:
                    v = inner
                else:
                    break
            else:
                break
        return v if isinstance(v, dict) else None

    obj = try_parse(text)
    if obj is not None:
        return obj
    # 若前面混入了空行或提示行，尝试取最后一个非空行
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if len(lines) > 1:
        return try_parse(lines[-1])
    return None


def redact(text, secret):
    if secret and isinstance(text, str):
        return text.replace(secret, "[REDACTED]")
    return text


def http_json(method, url, token, payload=None, secret=""):
    headers = {
        "Accept": "application/json",
        "x-cosyee-agent-token": token,
    }
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    # 访问本机 Cosyee 服务时绕过系统代理，避免 Clash/代理拦截回环地址
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=30) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(body) if body.strip() else {}
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        msg = f"HTTP {e.code}"
        if body.strip():
            try:
                parsed = json.loads(body)
                if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                    msg = parsed["error"]
            except Exception:
                msg = f"HTTP {e.code}"
        return e.code, {"error": redact(msg, secret)}
    except (urllib.error.URLError, OSError, TimeoutError) as e:
        reason = getattr(e, "reason", e)
        return 0, {"error": redact(f"无法连接本机服务：{reason}", secret)}
    except Exception:
        return 0, {"error": "服务返回了无法解析的响应"}


def main():
    configure_stdio()
    parser = argparse.ArgumentParser(description="保存并验证 Tailscale OAuth 凭据")
    parser.add_argument("--status", action="store_true", help="仅查看当前已保存的凭据摘要")
    args = parser.parse_args()

    api_url, token = load_api_config()
    if not api_url or not token:
        sys.stderr.write("缺少 COSYEE_API_URL 或 COSYEE_AGENT_TOKEN（且未找到 agent-api.json）\n")
        return 2

    endpoint = f"{api_url}/api/toolkit/agent/tailnet-cred"

    if args.status:
        status, data = http_json("GET", endpoint, token)
        if status != 200 or not isinstance(data, dict):
            err = data.get("error") if isinstance(data, dict) else "查询失败"
            sys.stderr.write(f"{err}\n")
            return 1
        out = {
            "configured": bool(data.get("configured")),
            "clientIdHint": data.get("clientIdHint", ""),
            "tags": data.get("tags", []),
        }
        sys.stdout.write(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
        return 0

    raw_bytes = sys.stdin.buffer.read()
    raw_text = raw_bytes.decode("utf-8", errors="replace")
    obj = unwrap_json_payload(raw_text)
    if obj is None:
        sys.stderr.write("无法解析 stdin 中的 JSON（请确认输入包含 clientId 与 clientSecret）\n")
        return 1

    client_id = obj.get("clientId")
    client_secret = obj.get("clientSecret")
    tags = obj.get("tags")

    if not isinstance(client_id, str) or not client_id.strip():
        sys.stderr.write("缺少有效的 clientId\n")
        return 1
    if not isinstance(client_secret, str) or not client_secret.strip():
        sys.stderr.write("缺少有效的 clientSecret\n")
        return 1

    payload = {
        "clientId": client_id.strip(),
        "clientSecret": client_secret.strip(),
    }
    if tags is not None:
        if not isinstance(tags, list) or not all(isinstance(t, str) for t in tags):
            sys.stderr.write("tags 必须是字符串数组\n")
            return 1
        payload["tags"] = tags

    status, data = http_json("POST", endpoint, token, payload=payload, secret=payload["clientSecret"])
    if status != 200 or not isinstance(data, dict):
        err = data.get("error") if isinstance(data, dict) else "保存凭据失败"
        sys.stderr.write(f"{redact(str(err), payload['clientSecret'])}\n")
        return 1

    cred = data.get("cred") if isinstance(data.get("cred"), dict) else {}
    verify = data.get("verify") if isinstance(data.get("verify"), dict) else {}
    devices = verify.get("devices") if isinstance(verify.get("devices"), dict) else {}
    auth_key = verify.get("authKey") if isinstance(verify.get("authKey"), dict) else {}

    out = {
        "clientIdHint": cred.get("clientIdHint", ""),
        "tags": cred.get("tags", []),
        "verify": {
            "devices": devices,
            "authKey": auth_key,
        },
    }
    sys.stdout.write(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
    return 0 if (devices.get("ok") is True and auth_key.get("ok") is True) else 1


if __name__ == "__main__":
    sys.exit(main())
