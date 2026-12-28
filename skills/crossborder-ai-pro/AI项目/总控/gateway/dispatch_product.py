"""Hand unedited product material to the configured local writer used by ai视频分发助手."""
import argparse
import os
import hashlib
import io
import json
import re
import tempfile
from html.parser import HTMLParser
from pathlib import Path
from urllib.request import urlopen

from PIL import Image
from sku_images import download_image


LIBRARY = Path(__file__).resolve().parents[2] / "ai提示词库"


def digest(data):
    return hashlib.sha256(data).hexdigest()


class DescriptionImages(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []

    def handle_starttag(self, tag, attrs):
        if tag == "img":
            for name, value in attrs:
                if name in {"src", "data-src", "data-original"} and value:
                    self.urls.append(value)


def sources(product):
    for i, image in enumerate(product.get("images", []), 1):
        yield f"images[{i-1}]", image
    for i, sku in enumerate(product.get("skus", [])):
        if sku.get("image"):
            yield f"skus[{i}].image", sku["image"]
    html = DescriptionImages()
    html.feed(product.get("description") or "")
    for i, url in enumerate(html.urls):
        yield f"description.img[{i}]", url


def prepare(args, library=LIBRARY, fetch_image=download_image):
    entry = {"productId": args.product_id, "request": args.request, "market": args.market,
             "platform": args.platform, "seconds": args.seconds, "requirements": args.requirements}
    if args.source_json:
        entry["providedJsonSha256"] = digest(args.source_json.read_bytes())
    entry["attachments"] = [{"name": file.name, "sha256": digest(file.read_bytes())} for file in args.image]
    batches = library / "写稿任务"
    batches.mkdir(parents=True, exist_ok=True)
    name = "product-" + digest(args.request.encode())[:24]
    target = batches / name
    task_file = target / "task.json"

    def existing():
        task = json.loads(task_file.read_text(encoding="utf-8"))
        if task["handoff"] != entry:
            raise ValueError("批次号已绑定其他资料或制作要求")
        for relative, expected in task["sourceHashes"].items():
            if digest((library / relative).read_bytes()) != expected:
                raise ValueError("原件校验不符：" + relative)
        return task_file

    if task_file.exists():
        return existing()
    if args.source_json:
        raw = args.source_json.read_bytes()
    else:
        with urlopen("http://127.0.0.1:" + str(int(os.environ.get("CB_ERP_PORT", "18791"))) + "/api/product/detail?id=" + args.product_id, timeout=65) as response:
            raw = response.read()
    product = json.loads(raw)
    if not product.get("title") or product.get("ok") is False:
        raise ValueError("商品原始详情缺少标题或返回失败")
    if product.get("source") == "shop" and str(product.get("detailId")) != args.product_id:
        raise ValueError("在售商品号与返回原文不一致")
    with tempfile.TemporaryDirectory(dir=batches, prefix=".product-") as staging:
        folder = Path(staging) / name
        folder.mkdir()
        prefix = "写稿任务/" + name + "/"
        raw_file = prefix + "product.json"
        (folder / "product.json").write_bytes(raw)
        hashes = {raw_file: digest(raw)}
        refs, origins, cached = [], [], {}

        def add(data):
            with Image.open(io.BytesIO(data)) as image:
                ext = {"JPEG":"jpg", "PNG":"png", "WEBP":"webp", "GIF":"gif", "AVIF":"avif"}.get(image.format, image.format.lower())
                image.verify()
            filename = f"image-{len(refs)+1:03}.{ext}"
            (folder / filename).write_bytes(data)
            relative = prefix + filename
            refs.append(relative)
            hashes[relative] = digest(data)
            return relative

        for field, address in sources(product):
            if getattr(args,"local_only",False):raise ValueError("原文中含有线上图片。如需读取全部原图请使用联网预检")
            if not isinstance(address, str) or not address:
                raise ValueError(f"{field} 缺少原图地址")
            url = "https:" + address if address.startswith("//") else address
            if url not in cached:
                try:
                    cached[url] = add(fetch_image(url))
                except Exception as exc:
                    raise ValueError(f"{field} 的原图读取失败：{exc}") from exc
            origins.append({"field": field, "source": address, "file": cached[url]})
        for index, file in enumerate(args.image):
            data = file.read_bytes()
            if digest(data) != entry["attachments"][index]["sha256"]:
                raise ValueError("用户提供的图片已改变：" + file.name)
            origins.append({"field": "attachment", "source": file.name, "file": add(data)})
        task = {"product": product["title"], "productInfo": raw_file, "rawProductFile": raw_file,
                "references": refs, "imageSources": origins, "sourceHashes": hashes, "handoff": entry,
                "market": args.market, "platform": args.platform, "aspectRatio": "9:16",
                "seconds": args.seconds, "requirements": args.requirements,
                "outputFile": f"{args.product_id}_{args.market}_{name[8:20]}.md"}
        (folder / "task.json").write_text(json.dumps(task, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            folder.rename(target)
        except OSError:
            if not task_file.exists():
                raise
            return existing()
    return task_file


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("product_id")
    parser.add_argument("--request", required=True)
    parser.add_argument("--market", required=True)
    parser.add_argument("--platform", required=True)
    parser.add_argument("--seconds", required=True, type=int)
    parser.add_argument("--requirements", default="")
    parser.add_argument("--source-json", type=Path)
    parser.add_argument("--local-only",action="store_true")
    parser.add_argument("--image", type=Path, action="append", default=[])
    args = parser.parse_args()
    if (not re.fullmatch(r"(?:\d{1,12}|\d{19})", args.product_id, re.ASCII)
            or not re.fullmatch(r"[A-Z]{2}", args.market) or args.seconds < 1):
        parser.error("请核对商品号、两位市场代码和时长")
    if args.local_only and not args.source_json:parser.error("离线需要完整商品原文")
    task = prepare(args)
    print(json.dumps({"request": args.request, "task": task.relative_to(LIBRARY / "写稿任务").as_posix(),
                      "folder": str(task.parent)}, ensure_ascii=False))


if __name__ == "__main__":
    main()

