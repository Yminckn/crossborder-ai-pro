"""Local counterpart of the workbench's pgShrink, pgBoxPx and pgCutBmp."""
import base64
import hashlib
import html
import io
from urllib.parse import parse_qs, urlsplit

from PIL import Image, ImageDraw, ImageOps


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pixels(box, width, height):
    def scale(value, length):
        return (value * length + 500) // 1000

    x, y, w, h = (box[k] for k in ("x", "y", "w", "h"))
    if any(type(v) is not int for v in (x, y, w, h)) or min(x, y) < 0 or min(w, h) < 50 or x+w > 1000 or y+h > 1000:
        raise ValueError("裁切框超出范围或过小，使用工作台的 0–1000 整数坐标")
    left = min(width - 1, scale(x, width))
    top = min(height - 1, scale(y, height))
    return left, top, min(width, left + max(1, scale(w, width))), min(height, top + max(1, scale(h, height)))


def photo(path):
    with Image.open(path) as original:
        rgba = ImageOps.exif_transpose(original).convert("RGBA")
    white = Image.new("RGB", rgba.size, "white")
    white.paste(rgba, mask=rgba.getchannel("A"))
    return white


def jpeg(image, quality, *, thumbnail=False):
    if thumbnail and max(image.size) > 1024:
        ratio = 1024 / max(image.size)
        image = image.resize(tuple(max(1, int(v * ratio + .5)) for v in image.size), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    image.save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


def import_images(api, folder, product, sku_name):
    skus = product["skus"]
    same = [s for s in skus if s["name"] == sku_name]
    if len(same) != 1:
        raise ValueError("目标规格未唯一匹配，可选规格为 " + " / ".join(s["name"] for s in skus))
    chosen = same[0].get("image")
    other = {s.get("image") for s in skus if s["name"] != sku_name}
    urls = [(chosen, "SKU " + sku_name)] if chosen else []
    urls.extend((url, f"商品主图 {i}") for i, url in enumerate(product["images"], 1) if url not in other)
    used = set()
    images = []
    for url, label in urls:
        if url in used:
            continue
        u = urlsplit(url)
        if u.scheme or u.netloc or u.path != "/api/image/miaoshou/reference" or parse_qs(u.query).get("detailId") != [product["detailId"]]:
            raise ValueError("参考图未绑定当前商品")
        used.add(url)
        data = api.bytes(url)
        with Image.open(io.BytesIO(data)) as im:
            fmt = im.format
        ext = {"JPEG": "jpg", "PNG": "png", "WEBP": "webp"}.get(fmt)
        num = len(images) + 1
        # Workbench storage accepts JPEG, PNG and WebP. Normalize other decoded formats.
        if not ext:
            data = jpeg(photo(io.BytesIO(data)), 95)
            ext = "jpg"
        filename = f"source-{num:02}.{ext}"
        (folder / filename).write_bytes(data)
        images.append(dict(file=filename, label=label, sha256=digest(data), src=num))
    if not images:
        raise ValueError("该规格没有可用图片")
    return images


def model_images(folder, images):
    result = []
    for im in images:
        path = folder / im["file"]
        if digest(path.read_bytes()) != im["sha256"]:
            raise ValueError("素材在本批次中已改变 " + im["file"])
        data = (folder / im["previewFile"]).read_bytes() if "previewFile" in im else jpeg(photo(path), 85, thumbnail=True)
        encoded = base64.b64encode(data).decode("ascii")
        if len(encoded) > 2000000:
            raise ValueError("压缩小图超过工作台上限 " + im["file"])
        result.append(dict(media_type="image/jpeg", label=im["label"], data=encoded))
    return result


def validate_plans(images, plans):
    if not isinstance(plans, list) or [p.get("src") for p in plans] != list(range(1, len(images)+1)):
        raise ValueError("裁图计划的图序与商品快照不符")
    for p in plans:
        if p.get("verdict") not in ("keep", "drop", "crop"):
            raise ValueError(f"图 {p['src']} 需要修正规划：{p.get('error', '')}")
        if p["verdict"] == "crop":
            if not 1 <= len(p.get("boxes", [])) <= 3:
                raise ValueError("每张裁图需要 1 至 3 个框")
            for b in p["boxes"]:
                pixels(b, 1000, 1000)
                if not str(b.get("label", "")).strip():
                    raise ValueError("请给裁出的图片填名称")


def apply_plan(folder, images, plans):
    validate_plans(images, plans)
    prepared = [im for im, p in zip(images, plans) if p["verdict"] == "keep"]
    for im, p in zip(images, plans):
        if p["verdict"] != "crop":
            continue
        if digest((folder / im["file"]).read_bytes()) != im["sha256"]:
            raise ValueError("待裁原图与快照不符 " + im["file"])
        original = photo(folder / im["file"])
        for i, b in enumerate(p["boxes"], 1):
            bounds = pixels(b, *original.size)
            cropped = original.crop(bounds)
            data = jpeg(cropped, 95)
            filename = f"crop-{im['src']:02}-{i}.jpg"
            small = f"model-{filename}"
            (folder / filename).write_bytes(data)
            (folder / small).write_bytes(jpeg(cropped, 90, thumbnail=True))
            prepared.append(dict(file=filename, label=b["label"], src=im["src"], box=b,
                                 pixels=bounds, sha256=digest(data), previewFile=small))
    if not prepared:
        raise ValueError("裁图计划移除了所有参考图，请调整 crop.json")
    return prepared


def preview(folder, images, plans):
    cards = []
    esc = lambda v: html.escape(str(v))
    for im, plan in zip(images, plans):
        thumb = photo(folder / im["file"])
        thumb.thumbnail((500, 400))
        for b in plan.get("boxes", []):
            ImageDraw.Draw(thumb).rectangle(pixels(b, *thumb.size), outline="#f62954", width=3)
        path = f"preview-{im['src']}.jpg"
        thumb.save(folder / path)
        boxes = " · ".join(str(b.get("label", "")) for b in plan.get("boxes", []))
        cards.append(f'<figure><img src="{path}"><figcaption>图 {im["src"]} · {esc(im["label"])}'
                     f' · {esc(plan["verdict"])}<br>{esc(boxes)} {esc(plan.get("why", ""))}'
                     f' {esc(plan.get("error", ""))}</figcaption></figure>')
    (folder / "crop.html").write_text('<!doctype html><meta charset="utf-8"><title>选图与裁切框</title>'
        '<style>body{font:16px system-ui;margin:24px;color:#222}main{display:flex;flex-wrap:wrap;gap:16px}'
        'figure{margin:0;max-width:500px}img{max-width:100%;height:auto}</style><h1>选图与裁切框</h1>'
        '<p>整张用 keep，裁出选框 crop，移出 drop。按图号提出修改，或编辑同目录 crop.json。</p>'
        '<main>' + ''.join(cards) + '</main>', encoding="utf-8")
