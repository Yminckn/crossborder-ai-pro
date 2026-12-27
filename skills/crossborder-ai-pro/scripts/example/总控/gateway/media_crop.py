"""总控本地媒体与千分位裁图引擎（脱敏教学版）。
职责：
1. 严格按目标 SKU 过滤参考图（自动剔除绑定给其他颜色/套装规格的专属图，杜绝拍错货）；
2. 将压缩小图送给多模态模型规划，在本地高清无损原图上执行 0-1000 千分位坐标裁切；
3. 全程锁定并校验每张素材的 SHA-256 指纹，生成红框可视化预览页 crop.html。
"""
import base64
import hashlib
import html
import io
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from PIL import Image, ImageDraw, ImageOps


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def pixels(box: dict, width: int, height: int) -> tuple[int, int, int, int]:
    def scale(value: int, length: int) -> int:
        return (value * length + 500) // 1000

    x, y, w, h = (box[k] for k in ("x", "y", "w", "h"))
    if any(type(v) is not int for v in (x, y, w, h)) or min(x, y) < 0 or min(w, h) < 50 or x + w > 1000 or y + h > 1000:
        raise ValueError("裁切框超出范围或过小，必须使用 0–1000 整数千分位坐标")
    left = min(width - 1, scale(x, width))
    top = min(height - 1, scale(y, height))
    return left, top, min(width, left + max(1, scale(w, width))), min(height, top + max(1, scale(h, height)))


def photo(path) -> Image.Image:
    with Image.open(path) as original:
        rgba = ImageOps.exif_transpose(original).convert("RGBA")
    white = Image.new("RGB", rgba.size, "white")
    white.paste(rgba, mask=rgba.getchannel("A"))
    return white


def jpeg(image: Image.Image, quality: int, *, thumbnail: bool = False) -> bytes:
    if thumbnail and max(image.size) > 1024:
        ratio = 1024 / max(image.size)
        image = image.resize(tuple(max(1, int(v * ratio + 0.5)) for v in image.size), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    image.save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


def import_images(api, folder: Path, product: dict, sku_name: str) -> tuple[list[dict], list[str]]:
    skus = product["skus"]
    same = [s for s in skus if s["name"] == sku_name]
    if len(same) != 1:
        raise ValueError("目标规格未唯一匹配，可选规格为：" + " / ".join(s["name"] for s in skus))
    chosen = same[0].get("image")
    other_sku_urls = {s.get("image") for s in skus if s["name"] != sku_name and s.get("image")}
    excluded_notes = [
        f"已自动剔除其他规格（{s['name']}）专属图：{s['image']}"
        for s in skus if s["name"] != sku_name and s.get("image") in set(product.get("images", []))
    ]

    urls = [(chosen, f"目标SKU专属图 ({sku_name})")] if chosen else []
    urls.extend((url, f"商品主图 {i}") for i, url in enumerate(product["images"], 1) if url not in other_sku_urls)

    used = set()
    images = []
    for url, label in urls:
        if url in used:
            continue
        u = urlsplit(url)
        if u.scheme or u.netloc or u.path != "/api/image/product/reference" or parse_qs(u.query).get("detailId") != [product["detailId"]]:
            raise ValueError("安全拦截：参考图未绑定当前商品号")
        used.add(url)
        data = api.bytes(url)
        with Image.open(io.BytesIO(data)) as im:
            fmt = im.format
        ext = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp"}.get(fmt)
        if not ext:
            data = jpeg(photo(io.BytesIO(data)), 95)
            ext = "jpg"
        num = len(images) + 1
        filename = f"source-{num:02d}.{ext}"
        (folder / filename).write_bytes(data)
        images.append(dict(file=filename, label=label, sha256=digest(data), src=num))
    if not images:
        raise ValueError("该规格没有可用候选图")
    return images, excluded_notes


def model_images(folder: Path, images: list[dict]) -> list[dict]:
    result = []
    for im in images:
        path = folder / im["file"]
        if digest(path.read_bytes()) != im["sha256"]:
            raise ValueError("素材在本批次中被外部篡改：" + im["file"])
        data = (folder / im["previewFile"]).read_bytes() if "previewFile" in im else jpeg(photo(path), 85, thumbnail=True)
        encoded = base64.b64encode(data).decode("ascii")
        result.append(dict(media_type="image/jpeg", label=im["label"], data=encoded))
    return result


def validate_plans(images: list[dict], plans: list[dict]):
    if not isinstance(plans, list) or [p.get("src") for p in plans] != list(range(1, len(images) + 1)):
        raise ValueError("裁图计划的图序与商品快照不一致")
    for p in plans:
        if p.get("verdict") not in ("keep", "drop", "crop"):
            raise ValueError(f"图 {p['src']} 缺少有效判定 keep/crop/drop")
        if p["verdict"] == "crop":
            if not 1 <= len(p.get("boxes", [])) <= 3:
                raise ValueError("每张裁图需包含 1～3 个千分位框")
            for b in p["boxes"]:
                pixels(b, 1000, 1000)
                if not str(b.get("label", "")).strip():
                    raise ValueError("裁出的局部图必须填写说明标签")


def apply_plan(folder: Path, images: list[dict], plans: list[dict]) -> list[dict]:
    validate_plans(images, plans)
    # 整张保留图排在前，千分位特写裁切图排在后
    prepared = []
    for im, p in zip(images, plans):
        if p["verdict"] == "keep":
            # 统一转存一份高画质 JPEG 供提示词库与合成器标准化读取
            jpg_bytes = jpeg(photo(folder / im["file"]), 95)
            keep_name = f"keep-{im['src']:02d}.jpg"
            (folder / keep_name).write_bytes(jpg_bytes)
            prepared.append(dict(file=keep_name, label=im["label"], src=im["src"], sha256=digest(jpg_bytes), mode="keep"))
    for im, p in zip(images, plans):
        if p["verdict"] != "crop":
            continue
        if digest((folder / im["file"]).read_bytes()) != im["sha256"]:
            raise ValueError("待裁原图与锁定快照不一致：" + im["file"])
        original = photo(folder / im["file"])
        for i, b in enumerate(p["boxes"], 1):
            bounds = pixels(b, *original.size)
            cropped = original.crop(bounds)
            data = jpeg(cropped, 95)
            filename = f"crop-{im['src']:02d}-{i}.jpg"
            small = f"model-{filename}"
            (folder / filename).write_bytes(data)
            (folder / small).write_bytes(jpeg(cropped, 90, thumbnail=True))
            prepared.append(dict(
                file=filename, label=b["label"], src=im["src"], box=b,
                pixels=bounds, sha256=digest(data), previewFile=small, mode="crop",
            ))
    if not prepared:
        raise ValueError("裁图计划移除了全部候选图，请调整 crop.json")
    return prepared


def preview(folder: Path, images: list[dict], plans: list[dict]):
    cards = []
    esc = lambda v: html.escape(str(v))
    badge_color = {"keep": "#166534", "crop": "#b45309", "drop": "#991b1b"}
    for im, plan in zip(images, plans):
        thumb = photo(folder / im["file"])
        thumb.thumbnail((460, 460))
        for b in plan.get("boxes", []):
            ImageDraw.Draw(thumb).rectangle(pixels(b, *thumb.size), outline="#f62954", width=4)
        path = f"preview-{im['src']}.jpg"
        thumb.save(folder / path, quality=90)
        verdict = plan["verdict"]
        boxes = " · ".join(f"{b.get('label','')} ({b['x']},{b['y']},{b['w']},{b['h']}‰)" for b in plan.get("boxes", []))
        cards.append(
            f'<figure><img src="{path}"><figcaption>'
            f'<strong>图 {im["src"]} · {esc(im["label"])}</strong> '
            f'<span class="tag" style="background:{badge_color.get(verdict,"#333")}">{esc(verdict.upper())}</span>'
            f'<p>{esc(boxes)}</p><small>{esc(plan.get("why", ""))}</small></figcaption></figure>'
        )
    (folder / "crop.html").write_text(
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>选图与千分位裁切框审阅</title>'
        '<style>body{font:15px/1.6 "Microsoft YaHei",system-ui;margin:28px;background:#f7f6f0;color:#1f2937}'
        'main{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:20px;margin-top:18px}'
        'figure{margin:0;background:#fff;border:1px solid #d6dbd2;border-radius:10px;padding:14px}'
        'img{width:100%;border-radius:6px;display:block;margin-bottom:10px}'
        '.tag{color:#fff;padding:2px 8px;border-radius:4px;font-size:12px;margin-left:6px}'
        'small{color:#4b5563;display:block}</style>'
        '<h1>第 2 步 · 选图与千分位裁切框审阅</h1>'
        '<p>红框代表 0–1000 千分位裁切区域。如需微调，直接编辑同目录 <code>crop.json</code> 后执行 <code>resume 批次号 --accept crop</code>。</p>'
        '<main>' + "".join(cards) + '</main></html>',
        encoding="utf-8",
    )
