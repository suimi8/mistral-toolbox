#!/usr/bin/env python3
"""
cf-tls-bridge.py — 本地 Chrome TLS 指纹 (curl_cffi) 持久化轻量转发桥
解决 Node.js OpenSSL TLS 指纹触发 Cloudflare 403 challenge 的问题。

协议:
  - 启动后监听 127.0.0.1 随机空闲端口，向 stdout 输出一行 JSON: {"port": <int>}
  - 守护线程监听 stdin EOF，父进程退出时立即退出，绝不残留僵尸进程
  - POST /request: 请求体为 JSON { url, method, headers, body, proxy, timeoutSec }
  - 响应头: X-Upstream-Status, X-Upstream-Headers (base64 JSON)
  - 响应体: 原样流式透传上游字节块 (Connection: close)
"""
import base64
import hashlib
import json
import os
import sys
import threading
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse
from curl_cffi import requests

_sessions_lock = threading.Lock()
_sessions = OrderedDict()
_profile_seq = 0
_PROFILES = ["chrome", "chrome146", "chrome145", "chrome142", "chrome136", "chrome131"]


def _create_fresh_session(profile_offset=0):
    profile = _PROFILES[(_profile_seq + profile_offset) % len(_PROFILES)]
    try:
        return requests.Session(impersonate=profile)
    except Exception:
        return requests.Session(impersonate="chrome")


def _get_session(cookie_str="", proxy=None, reset=False):
    global _profile_seq
    key = (hashlib.sha256(cookie_str.encode("utf-8", "ignore")).hexdigest()[:16], str(proxy or ""))
    with _sessions_lock:
        if reset:
            old = _sessions.pop(key, None)
            if old is not None:
                try:
                    old.close()
                except Exception:
                    pass
            _profile_seq += 1
        sess = _sessions.get(key)
        if sess is not None:
            _sessions.move_to_end(key)
            return sess
        sess = _create_fresh_session()
        _sessions[key] = sess
        if len(_sessions) > 64:
            _, old = _sessions.popitem(last=False)
            try:
                old.close()
            except Exception:
                pass
        return sess


def _watch_parent_stdin():
    try:
        while sys.stdin.buffer.read(1):
            pass
    except Exception:
        pass
    os._exit(0)


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        return

    def do_GET(self):
        if self.path == "/health":
            body = b'{"ok":true,"engine":"curl_cffi"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()

    def do_POST(self):
        if self.path != "/request":
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
            return

        try:
            clen = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(clen) if clen > 0 else b"{}"
            payload = json.loads(raw.decode("utf-8"))
        except Exception as e:
            err = f"bad request: {e}".encode("utf-8")
            self.send_response(400)
            self.send_header("Content-Length", str(len(err)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(err)
            return

        url = str(payload.get("url") or "")
        method = str(payload.get("method") or "GET").upper()
        req_headers = payload.get("headers") or {}
        body = payload.get("body")
        proxy = payload.get("proxy")
        timeout_sec = float(payload.get("timeoutSec") or 180)
        proxies = {"http": proxy, "https": proxy} if proxy else None

        cookie_str = str(payload.get("sessionKey") or req_headers.get("cookie") or "")
        is_chat_stream = urlparse(url).path == "/api/chat"
        reset_sess = bool(payload.get("resetSession"))
        ephemeral_sess = False
        base_sess = _get_session(cookie_str, proxy, reset=reset_sess)
        if not getattr(base_sess, "_warmed", False):
            base_sess._warmed = True
            if url.startswith("https://chat.mistral.ai") and urlparse(url).path != "/work":
                try:
                    warm_resp = base_sess.get(
                        "https://chat.mistral.ai/work",
                        headers={"cookie": cookie_str} if cookie_str else {},
                        proxies=proxies,
                        timeout=(6, 8),
                        allow_redirects=False,
                    )
                    warm_resp.close()
                except Exception:
                    pass
        if is_chat_stream:
            # 流式 /api/chat 使用独立会话，同时继承已预热会话的 Cloudflare Cookie（如 __cf_bm）与同一 Chrome 指纹
            sess = _create_fresh_session()
            ephemeral_sess = True
            try:
                for ck_k, ck_v in base_sess.cookies.items():
                    sess.cookies.set(ck_k, ck_v)
            except Exception:
                pass
        else:
            sess = base_sess
        up_resp = None
        headers_sent = False
        try:
            data = body.encode("utf-8") if isinstance(body, str) else None
            effective_total_timeout = max(600.0, timeout_sec) if is_chat_stream else max(30.0, timeout_sec)
            up_resp = sess.request(
                method,
                url,
                headers=req_headers,
                data=data,
                proxies=proxies,
                stream=True,
                timeout=(20, effective_total_timeout),
                allow_redirects=False,
            )
            hdrs_dict = {str(k).lower(): str(v) for k, v in up_resp.headers.items()}
            hdrs_b64 = base64.b64encode(json.dumps(hdrs_dict).encode("utf-8")).decode("ascii")
            try:
                sc_list = list(up_resp.headers.get_list("set-cookie"))
            except Exception:
                sc_one = up_resp.headers.get("set-cookie")
                sc_list = [sc_one] if sc_one else []
            sc_b64 = base64.b64encode(json.dumps(sc_list).encode("utf-8")).decode("ascii")

            self.send_response(200)
            self.send_header("X-Upstream-Status", str(up_resp.status_code))
            self.send_header("X-Upstream-Headers", hdrs_b64)
            self.send_header("X-Upstream-Set-Cookies", sc_b64)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            headers_sent = True

            for chunk in up_resp.iter_content(chunk_size=None):
                if not chunk:
                    continue
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass
        except Exception as e:
            if not headers_sent:
                msg = str(e).encode("utf-8", "replace")
                try:
                    self.send_response(200)
                    self.send_header("X-Upstream-Status", "-1")
                    self.send_header("X-Upstream-Headers", "e30=")
                    self.send_header("Content-Length", str(len(msg)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(msg)
                except Exception:
                    pass
        finally:
            if up_resp is not None:
                try:
                    up_resp.close()
                except Exception:
                    pass
            if ephemeral_sess:
                try:
                    sess.close()
                except Exception:
                    pass


def main():
    t = threading.Thread(target=_watch_parent_stdin, daemon=True)
    t.start()
    srv = ThreadingHTTPServer(("127.0.0.1", 0), BridgeHandler)
    srv.daemon_threads = True
    port = srv.server_address[1]
    sys.stdout.write(json.dumps({"port": port}) + "\n")
    sys.stdout.flush()
    srv.serve_forever()


if __name__ == "__main__":
    main()
