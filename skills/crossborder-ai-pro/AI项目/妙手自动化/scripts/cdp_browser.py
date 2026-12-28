import argparse
import base64
import json
import os
from pathlib import Path
import shutil
import socket
import struct
import subprocess
import sys
import time
from urllib.parse import quote
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
CHROME = Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe")
PROFILE_DST = ROOT / ".runtime" / "chrome-profile"
PORT = 29228
HOST = "127.0.0.1"


class WebSocket:
    """够用的 WebSocket 客户端，只处理 CDP 需要的文本帧。"""

    def __init__(self, url, timeout=30):
        _, rest = url.split("://", 1)
        hostport, path = rest.split("/", 1)
        host, port = hostport.rsplit(":", 1)
        self.sock = socket.create_connection((host, int(port)), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET /{path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\n"
                           f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                           "Sec-WebSocket-Version: 13\r\n\r\n").encode())
        self._buf = b""
        while b"\r\n\r\n" not in self._buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("WebSocket 握手失败")
            self._buf += chunk
        head, _, self._buf = self._buf.partition(b"\r\n\r\n")
        if b"101" not in head.split(b"\r\n")[0]:
            raise RuntimeError(head.decode("utf-8", "replace"))

    def _read(self, count):
        while len(self._buf) < count:
            chunk = self.sock.recv(1 << 16)
            if not chunk:
                raise RuntimeError("WebSocket 连接已断开")
            self._buf += chunk
        data, self._buf = self._buf[:count], self._buf[count:]
        return data

    def send(self, text):
        payload = text.encode()
        size = len(payload)
        header = bytearray([0x81])
        if size < 126:
            header.append(0x80 | size)
        elif size < 65536:
            header.append(0x80 | 126)
            header += struct.pack(">H", size)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", size)
        mask = os.urandom(4)
        header += mask
        self.sock.sendall(bytes(header) + bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload)))

    def recv(self):
        parts = []
        while True:
            first, second = self._read(2)
            size = second & 0x7F
            if size == 126:
                size = struct.unpack(">H", self._read(2))[0]
            elif size == 127:
                size = struct.unpack(">Q", self._read(8))[0]
            if second & 0x80:
                self._read(4)
            parts.append(self._read(size))
            if first & 0x0F == 0x8:
                raise RuntimeError("浏览器关闭了调试连接")
            if first & 0x80:
                return b"".join(parts).decode("utf-8", "replace")

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class CDP:
    def __init__(self, url):
        self.ws = WebSocket(url)
        self.seq = 0

    def call(self, method, **params):
        self.seq += 1
        self.ws.send(json.dumps({"id": self.seq, "method": method, "params": params}))
        while True:
            message = json.loads(self.ws.recv())
            if message.get("id") == self.seq:
                if "error" in message:
                    raise RuntimeError(f"{method} 失败：{message['error']}")
                return message.get("result", {})

    def js(self, expression, timeout=30000):
        result = self.call("Runtime.evaluate", expression=expression, returnByValue=True,
                           awaitPromise=True, timeout=timeout)
        if "exceptionDetails" in result:
            raise RuntimeError(result["exceptionDetails"].get("text", "页面脚本报错"))
        return result["result"].get("value")

    def close(self):
        self.ws.close()


def http_json(path):
    with urllib.request.urlopen(f"http://{HOST}:{PORT}{path}", timeout=10) as response:
        return json.loads(response.read())


def page_target():
    tabs = [item for item in http_json("/json") if item.get("type") == "page"]
    for tab in tabs:
        if tab.get("url","").startswith("https://erp.91miaoshou.com/"):
            return tab
    raise SystemExit("请在专用窗口登录自己的妙手店铺")


def connect():
    return CDP(page_target()["webSocketDebuggerUrl"])


