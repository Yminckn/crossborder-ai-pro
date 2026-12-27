"""Read a date range of newly collected Miaoshou products and their SKU images."""

import argparse
import json
import os
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT.parent / "妙手自动化" / "scripts"))
from ui_api import UIClient


TIKTOK = "/api/platform/tiktok/move/collect_box/"
COMMON_LIST = "/api/move/common_collect_box/searchDetailList"


def query(client, path, form):
    status, raw, _ = client.post(path, form)
    data = json.loads(raw)
    if status != 200 or data.get("result") != "success":
        raise RuntimeError(f"妙手查询失败 HTTP {status}，{str(data.get('reason') or '')[:150]}")
    return data


def list_box(client, path, id_field, extra):
    records = {}
    page = 1
    total = None
    same = 0
    while True:
        data = query(client, path, {"pageNo": page, "pageSize": 250, **extra})
        rows = data["detailList"] or []
        total = int(data["total"])
        previous_count = len(records)
        records.update((str(r[id_field]), r) for r in rows)
        if len(records) >= total:
            return records
        if len(records) <= previous_count:
            # 接口可能在分页过程中返回空页，
            # 同一游标重试两次再判定分页变动，避免整箱数据被静默截断
            same += 1
            if same >= 3:
                raise RuntimeError(
                    f"采集箱分页已变动：已取 {len(records)}/{total} 条，第 {page} 页无新记录")
            continue
        same = 0
        page += 1


def valid_image(url):
    return isinstance(url, str) and urlsplit(url).scheme in {"http", "https"} and bool(urlsplit(url).hostname)


def sku_rows(product, info):
    title = " ".join(str(info.get("title") or "").split())
    choices = {}
    for index, prop in enumerate(info.get("skuPropertyList") or []):
        for value in prop.get("attrValueList") or []:
            images = [value.get("imgUrl"), *(value.get("imgUrls") or [])]
            choices[str(value.get("attrValueId"))] = (
                str(value.get("attrValue") or "").strip(),
                next((u for u in images if valid_image(u)), None),
                index,
            )
    variants = {key: sku for key, sku in (info.get("skuMap") or {}).items()
                if str(sku.get("isDelete", "0")).lower() not in {"1", "true"}}
    pending = []
    rows = []
    if not variants:
        return [], [{**product, "reason": "未取得有效 SKU"}]
    for sku_key, sku in variants.items():
        ids = [v for v in sku_key.split(";") if v]
        source_sku = str(sku.get("sourceSkuId") or sku.get("platformSkuId") or "").strip()
        identity = "sku:" + source_sku if source_sku and source_sku != "0" else ";" + ";".join(sorted(ids)) + ";"
        key = f"{product['sourceId']}:{identity}"
        values = [choices.get(v) for v in ids]
        if any(v is None or not v[0] for v in values) or (not ids and len(variants) > 1):
            pending.append({**product, "key": key, "reason": "规格名称未匹配"})
            continue
        values.sort(key=lambda value: value[2])
        variant = " / ".join(v[0] for v in values)
        images = [sku.get("imgUrl"), *(v[1] for v in values)]
        if len(variants) == 1:
            images.extend(info.get("imgUrls") or [])
        image = next((u for u in images if valid_image(u)), None)
        if not (title and image):
            pending.append({**product, "key": key, "variant": variant, "reason": "缺少名称或对应规格图"})
            continue
        rows.append({**product, "key": key, "title": title, "variant": variant,
                     "name": f"{title} — {variant}" if variant else title, "imageUrl": image})
    return rows, pending


def collect(client, since, until):
    common = list_box(client, COMMON_LIST, "commonCollectBoxDetailId", {"filter[tabPaneName]": "all"})
    platform = list_box(client, TIKTOK + "searchCollectBoxDetail", "collectBoxDetailId", {})
    rows = {}
    products = {}
    pending = []
    matched = set()
    for detail_id, item in platform.items():
        common_id = str(item.get("commonCollectBoxDetailId") or "")
        original = common.get(common_id, item)
        stamp = original["gmtCreate"]
        if not since <= stamp[:10] <= until:
            continue
        source = str(item.get("sourceItemId") or original.get("sourceItemId") or "")
        product = {"sourceId": source, "detailId": detail_id, "collectedAt": stamp}
        matched.add(common_id)
        if not source or item.get("status") != "success":
            pending.append({**product, "reason": "缺少来源 ID 或采集尚未成功"})
            continue
        detail = query(client, TIKTOK + "getCollectItemInfo", {"detailId": detail_id})
        new_rows, missing = sku_rows(product, detail["shopCollectItemInfo"])
        products[source] = product
        for row in new_rows:
            rows.setdefault(row["key"], row)
        pending.extend(missing)
    for common_id, item in common.items():
        if common_id not in matched and since <= item["gmtCreate"][:10] <= until:
            pending.append({"sourceId": str(item.get("sourceItemId") or ""), "commonId": common_id,
                            "collectedAt": item["gmtCreate"], "reason": "待核对平台采集箱的 SKU"})
    return {"since": since, "until": until, "products": list(products.values()),
            "rows": list(rows.values()), "pending": pending}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    today = datetime.now(timezone(timedelta(hours=8))).date()
    parser.add_argument("--since", type=date.fromisoformat, default=today)
    parser.add_argument("--until", type=date.fromisoformat, default=today)
    parser.add_argument("--output", type=Path, default=ROOT / ".sync-cache" / "today.json")
    args = parser.parse_args()
    if args.since > args.until:
        parser.error("--since must be on or before --until")
    client = UIClient(timeout=25)
    try:
        result = collect(client, args.since.isoformat(), args.until.isoformat())
    finally:
        client.close()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=args.output.parent, delete=False) as tmp:
        json.dump(result, tmp, ensure_ascii=False, indent=2)
    os.replace(tmp.name, args.output)
    print(f"{result['since']} 至 {result['until']}，{len(result['products'])} 个商品，"
          f"{len(result['rows'])} 个带图 SKU，{len(result['pending'])} 个待核对")


if __name__ == "__main__":
    main()
