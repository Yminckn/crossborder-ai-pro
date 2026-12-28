"""Credential storage and a keep-alive client for the Miaoshou open platform."""

import ctypes
from ctypes import wintypes
from dataclasses import dataclass
from datetime import datetime, timezone
import gzip
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import queue
from tempfile import NamedTemporaryFile
import threading
import time


class Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("pointer", ctypes.POINTER(ctypes.c_ubyte))]


def windows_crypt(content, *, decrypt=False):
    crypto = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    operation = crypto.CryptUnprotectData if decrypt else crypto.CryptProtectData
    ptr = ctypes.POINTER(Blob)
    operation.argtypes = [ptr, ctypes.c_void_p, ptr, ctypes.c_void_p,
                          ctypes.c_void_p, wintypes.DWORD, ptr]
    operation.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    raw = (ctypes.c_ubyte * len(content)).from_buffer_copy(content)
    source, target = Blob(len(content), raw), Blob()
    if not operation(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)):
        raise OSError("Windows 无法处理当前用户的应用凭据。")
    try:
        return ctypes.string_at(target.pointer, target.size)
    finally:
        kernel.LocalFree(target.pointer)


def clean(value, name):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"请填写 {name}。")
    value = value.strip()
    if len(value) > 2048 or not value.isascii() or not all(33 <= ord(char) <= 126 for char in value):
        raise ValueError(f"{name} 格式有误，请重新复制。")
    return value


class CredentialStore:
    def __init__(self, path: Path):
        self.path = path

    def _load(self):
        data = json.loads(windows_crypt(self.path.read_bytes(), decrypt=True))
        if not isinstance(data, dict) or not all(isinstance(data.get(k), str) for k in ("appKey", "appSecret", "updatedAt")):
            raise ValueError("保存的凭据格式异常。")
        return data

    @staticmethod
    def _state(data):
        return {"configured": True, "appKey": data["appKey"], "updatedAt": data["updatedAt"]}

    def state(self):
        try:
            return self._state(self._load())
        except FileNotFoundError:
            return {"configured": False, "appKey": "", "updatedAt": None}

    def read(self):
        try:
            data = self._load()
        except FileNotFoundError:
            raise ValueError("请先保存应用凭据。") from None
        return data["appKey"], data["appSecret"]

    def save(self, app_key, app_secret):
        data = {"appKey": clean(app_key, "AppKey"), "appSecret": clean(app_secret, "AppSecret"),
                "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        encrypted = windows_crypt(json.dumps(data).encode())
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=self.path.parent, delete=False) as stream:
            temp = Path(stream.name)
            try:
                stream.write(encrypted)
                stream.flush()
                os.fsync(stream.fileno())
            except OSError:
                stream.close()
                temp.unlink(missing_ok=True)
                raise
        try:
            os.replace(temp, self.path)
        finally:
            temp.unlink(missing_ok=True)
        return self._state(data)


HOST = "openapi-erp.91miaoshou.com"
SHOP_PATH = "/open/v1/product/shop/shop/get_shop_list"
TIMEOUT = 10
MAX_BODY = 8 * 1024 * 1024
POOL_SIZE = 4
ERRORS = {
    "appNoPermission": "应用缺少店铺列表权限，请在妙手开放平台申请后再试。",
    "signExpired": "签名已过期，请同步 Windows 系统时间后再试。",
    "signInvalid": "签名验证失败，请核对 AppKey 和 AppSecret 是否属于同一应用。",
    "signMissing": "妙手未收到完整签名，请检查接入配置。",
    "ipNotInWhitelist": "当前出口 IP 不在妙手账号的白名单中。",
    "appNotFound": "妙手找不到可用应用，请核对 AppKey 和应用审核状态。",
}


@dataclass(frozen=True)
class Reply:
    status: int
    payload: object
    elapsed_ms: float


class MiaoshouClient:
    """Reuses TLS connections so repeat calls cost one round trip, not a handshake."""

    def __init__(self, app_key, app_secret, *, host=HOST, timeout=TIMEOUT, pool_size=POOL_SIZE):
        self.app_key = app_key
        self.app_secret = app_secret
        self.host = host
        self.timeout = timeout
        self._idle = queue.LifoQueue(maxsize=pool_size)
        self._size = pool_size
        self._limit = threading.Lock()
        self._open = 0

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        while True:
            try:
                self._idle.get_nowait().close()
            except queue.Empty:
                break
        with self._limit:
            self._open = 0

    def _acquire(self):
        try:
            return self._idle.get_nowait()
        except queue.Empty:
            pass
        with self._limit:
            if self._open < self._size:
                self._open += 1
                return http.client.HTTPSConnection(self.host, timeout=self.timeout)
        # 池已满，等别的请求把连接还回来
        return self._idle.get(timeout=self.timeout)

    def _release(self, connection):
        try:
            self._idle.put_nowait(connection)
        except queue.Full:
            self._discard(connection)

    def _discard(self, connection):
        connection.close()
        with self._limit:
            self._open -= 1

    def _headers(self, path, body):
        timestamp = str(int(time.time()))
        secret = self.app_secret.encode()
        signed = (self.app_secret + path + timestamp + self.app_key).encode() + body + secret
        return {"Content-Type": "application/json",
                "Accept-Encoding": "gzip",
                "x-app-key": self.app_key,
                "x-timestamp": timestamp,
                "x-sign": hmac.new(secret, signed, hashlib.sha256).hexdigest()}

    def post(self, path, payload, *, retries=1):
        """Return (http status, raw body, elapsed ms). Retries once on a dropped connection."""
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode()
        failures = 0
        while True:
            connection = self._acquire()
            started = time.perf_counter()
            try:
                connection.request("POST", path, body=body, headers=self._headers(path, body))
                response = connection.getresponse()
                raw = response.read(MAX_BODY)
                if response.getheader("Content-Encoding", "").lower() == "gzip":
                    raw = gzip.decompress(raw)
                status = response.status
            except (OSError, http.client.HTTPException):
                self._discard(connection)
                if failures >= retries:
                    raise
                failures += 1
                continue
            elapsed = (time.perf_counter() - started) * 1000
            self._release(connection)
            return status, raw, elapsed

    def call(self, path, payload, *, retries=1):
        status, raw, elapsed = self.post(path, payload, retries=retries)
        try:
            body = json.loads(raw)
        except ValueError:
            body = None
        return Reply(status, body, elapsed)


def test_connection(app_key, app_secret):
    try:
        with MiaoshouClient(app_key, app_secret) as client:
            reply = client.call(SHOP_PATH, {"platform": "sheinChoice", "pageNo": 1, "pageSize": 1})
    except (OSError, http.client.HTTPException):
        return {"ok": False, "message": "未取得有效的妙手响应，请检查网络后重试。"}
    if reply.status != 200:
        return {"ok": False, "message": f"妙手返回 HTTP {reply.status}，请核对网络及应用状态。"}
    payload = reply.payload
    if not isinstance(payload, dict):
        return {"ok": False, "message": "未取得有效的妙手响应，请检查网络后重试。"}
    code = payload.get("code")
    if code == "success" and payload.get("result") != "fail":
        if isinstance(payload.get("data"), dict) and isinstance(payload["data"].get("shopList"), list):
            return {"ok": True,
                    "message": f"连接成功，妙手已响应店铺列表查询（{reply.elapsed_ms:.0f} 毫秒）。"}
        return {"ok": False, "message": "妙手已响应，但店铺列表格式与接口文档不符。"}
    if isinstance(code, str) and code.endswith("RateLimit"):
        return {"ok": False, "message": "妙手调用额度已达到限制，请稍后重试。"}
    return {"ok": False, "message": ERRORS.get(code if isinstance(code, str) else "", "妙手拒绝了此次查询，请核对应用状态和接口权限。")}
