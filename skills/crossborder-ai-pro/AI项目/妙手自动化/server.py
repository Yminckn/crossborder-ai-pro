"""妙手自动化本地设置服务。"""

import argparse
import json
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from collect_detail import DetailError, get_detail
from product_detail import get_product
from miaoshou import CredentialStore, test_connection


ROOT = Path(__file__).resolve().parent
DEFAULT_PORT = 18791
ASSETS = {
    "/": ("index.html", "text/html"),
    "/index.html": ("index.html", "text/html"),
    "/style.css": ("style.css", "text/css"),
    "/app.js": ("app.js", "application/javascript"),
}


class SettingsHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Requests can carry credentials. Do not persist request logs.
        pass

    def reply(self, status, content, content_type="application/json"):
        if content_type == "application/json":
            content = json.dumps(content, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", f"{content_type}; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; "
                         "connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; "
                         "base-uri 'none'; form-action 'self'; object-src 'none'")
        self.end_headers()
        self.wfile.write(content)

    def local_request(self):
        port = self.server.server_port
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        host = self.headers.get("Host", "").lower()
        origin = self.headers.get("Origin")
        if host in hosts and (origin is None or origin == f"http://{host}"):
            return True
        self.reply(HTTPStatus.FORBIDDEN, {"error": "请从本机设置页操作。"})
        return False

    def do_GET(self):
        if not self.local_request():
            return
        route = urlsplit(self.path).path
        if route == "/api/health":
            self.reply(200, {"service": "miaoshou-local", "version": 1})
        elif route == "/api/settings":
            try:
                state = self.server.store.state()
            except (OSError, ValueError):
                self.reply(500, {"error": "无法读取本机凭据。请确认使用保存时的 Windows 用户。"})
            else:
                self.reply(200, state)
        elif route in {"/api/collect/detail", "/api/product/detail"}:
            lookup, param = (get_product, "id") if route == "/api/product/detail" else (get_detail, "detailId")
            product_id = (parse_qs(urlsplit(self.path).query).get(param) or [""])[0]
            try:
                result = lookup(product_id)
            except DetailError as exc:
                self.reply(exc.status, {"ok": False, "code": exc.code, "message": exc.message})
            else:
                self.reply(200, result)
        elif route in ASSETS:
            filename, content_type = ASSETS[route]
            try:
                content = (ROOT / "web" / filename).read_bytes()
            except OSError:
                self.reply(500, {"error": "页面文件无法读取，请检查项目文件。"})
            else:
                self.reply(200, content, content_type)
        else:
            self.reply(404, {"error": "此地址不存在。"})

    def do_POST(self):
        if not self.local_request():
            return
        route = urlsplit(self.path).path
        if route not in {"/api/settings", "/api/test"}:
            self.reply(404, {"error": "此地址不存在。"})
            return
        if self.headers.get_content_type() != "application/json":
            self.reply(415, {"error": "请使用 JSON 请求。"})
            return
        try:
            length = int(self.headers.get("Content-Length", ""))
            if length < 1 or length > 16384:
                raise ValueError
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError
        except (ValueError, RecursionError):
            self.reply(400, {"error": "请求格式不正确。"})
            return
        try:
            if route == "/api/settings":
                result = self.server.store.save(data.get("appKey"), data.get("appSecret"))
            else:
                result = test_connection(*self.server.store.read())
        except ValueError as exc:
            self.reply(400, {"error": str(exc)})
        except OSError:
            self.reply(500, {"error": "本机凭据存储不可用，请检查 Windows 用户和数据目录。"})
        else:
            self.reply(200, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--data-dir", type=Path, default=ROOT / "data")
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), SettingsHandler) as server:
        server.store = CredentialStore(args.data_dir / "credentials.bin")
        server.serve_forever()


if __name__ == "__main__":
    main()
