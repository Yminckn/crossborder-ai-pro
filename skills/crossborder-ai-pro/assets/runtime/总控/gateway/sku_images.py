"""Prepare real SKU images for embedding in Feishu spreadsheet cells."""

import argparse
import hashlib
import io
import ipaddress
import json
import os
import socket
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from PIL import Image, ImageOps


ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".sync-cache"
LIMIT = 25 * 1024 * 1024


def check_url(url):
    parsed = urlsplit(url)
    if parsed.scheme not in {"https", "http"} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("图片网址无效")
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    if port not in {80, 443}:
        raise ValueError("图片网址端口无效")
    addresses = socket.getaddrinfo(parsed.hostname, port, type=socket.SOCK_STREAM)
    if not all(ipaddress.ip_address(item[4][0]).is_global for item in addresses):
        raise ValueError("图片网址不是公开 CDN 地址")


class ImageRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download_image(url):
    check_url(url)
    request = Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "image/*"})
    opener = build_opener(ImageRedirect)
    for attempt in range(3):
        try:
            with opener.open(request, timeout=20) as response:
                data = response.read(LIMIT + 1)
            if len(data) > LIMIT:
                raise ValueError("图片超出下载大小限制")
            return data
        except HTTPError as exc:
            if exc.code not in {408, 429, 500, 502, 503, 504} or attempt == 2:
                raise
        except (URLError, OSError):
            if attempt == 2:
                raise
        time.sleep(attempt + 1)


def prepare_image(url, directory):
    """Return the verified local JPEG or PNG for one source image URL."""
    directory.mkdir(parents=True, exist_ok=True)
    cache_key = hashlib.sha256(url.encode("utf-8")).hexdigest()
    for extension in (".jpg", ".png"):
        cached = directory / (cache_key + extension)
        if cached.is_file():
            try:
                with Image.open(cached) as image:
                    image.load()
                    if image.format in {"JPEG", "PNG"}:
                        return cached
            except (OSError, ValueError):
                pass
    with Image.open(io.BytesIO(download_image(url))) as raw:
        if raw.width * raw.height > 50_000_000:
            raise ValueError("商品图片尺寸过大")
        image = ImageOps.exif_transpose(raw)
        transparent = image.has_transparency_data
        final = directory / (cache_key + (".png" if transparent else ".jpg"))
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as stream:
            staging = Path(stream.name)
        try:
            if transparent:
                image.convert("RGBA").save(staging, "PNG")
            else:
                image.convert("RGB").save(staging, "JPEG", quality=93, subsampling=0)
            with Image.open(staging) as verified:
                verified.load()
            os.replace(staging, final)
        finally:
            staging.unlink(missing_ok=True)
    return final


def prepare_candidates(snapshot, directory):
    urls = dict.fromkeys(row["imageUrl"] for row in snapshot["rows"])
    paths, failures = {}, {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        work = {url: pool.submit(prepare_image, url, directory) for url in urls}
        for url, job in work.items():
            try:
                paths[url] = job.result().relative_to(ROOT).as_posix()
            except (OSError, ValueError, Image.DecompressionBombError) as exc:
                failures[url] = f"图片处理失败 ({type(exc).__name__})"
                if isinstance(exc, HTTPError):
                    failures[url] += f" HTTP {exc.code}"
    ready, pending = [], list(snapshot["pending"])
    for row in snapshot["rows"]:
        url = row["imageUrl"]
        if url in failures:
            pending.append({**row, "reason": failures[url]})
        else:
            ready.append({**row, "imagePath": paths[url]})
    return {**snapshot, "rows": ready, "pending": pending}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=CACHE / "today.json")
    parser.add_argument("--output", type=Path, default=CACHE / "prepared.json")
    args = parser.parse_args()
    source = json.loads(args.input.read_text(encoding="utf-8-sig"))
    result = prepare_candidates(source, CACHE / "images")
    names_file = CACHE / "sku-names.json"
    if names_file.exists():
        names = json.loads(names_file.read_text(encoding="utf-8-sig"))
        for row in result["rows"]:
            if row["key"] in names:
                row["name"] = names[row["key"]]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=args.output.parent, delete=False) as out:
        json.dump(result, out, ensure_ascii=False, indent=2)
    os.replace(out.name, args.output)
    count = len({r["imagePath"] for r in result["rows"]})
    print(f"{len(result['rows'])} 个 SKU 的图片已核验，{count} 张独立图片，待核查 {len(result['pending'])} 项")
    if len(result["rows"]) < len(source["rows"]):
        raise SystemExit(2)


if __name__ == "__main__":
    main()
