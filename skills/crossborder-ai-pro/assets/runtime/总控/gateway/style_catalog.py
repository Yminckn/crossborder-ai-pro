"""Read complete all-status US shop inventory and publication history for style comparisons."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import re

from PIL import Image

from collect_skus import TIKTOK, UIClient, query
from sku_images import prepare_image
import us_listing as listing


ITEMS = "/api/platform/tiktok/item/item/"
ROOT = listing.STATE / "styles"


def digest(value):
    return sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def pages(fetch, field, key):
    rows = {}
    total = None
    number = 1
    while True:
        data = fetch(number)
        count = int(data["total"])
        if count < 0 or (total is not None and total != count):
            raise ValueError("店铺目录分页总数发生变化")
        total = count
        for row in data[field]:
            ident = str(row.get(key) or "")
            if not ident.isdigit() or ident == "0" or ident in rows:
                raise ValueError("店铺目录缺少唯一记录或分页重复")
            rows[ident] = row
        if len(rows) == total:
            return rows, number
        if not data[field] or len(rows) > total:
            raise ValueError("店铺目录分页不完整")
        number += 1


def photo(profile):
    url = profile.get("imageUrl")
    if not url:
        return profile
    try:
        path = prepare_image(url, ROOT / "images")
        with Image.open(path) as im:
            gray = im.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
            bits = "".join("1" if gray.getpixel((x,y)) > gray.getpixel((x+1,y)) else "0"
                           for y in range(8) for x in range(8))
            pixels = im.convert("RGB").resize((32,32), Image.Resampling.LANCZOS).tobytes()
        profile.update(imagePath=str(path), visual=f"{int(bits,2):016x}", pixels=sha256(pixels).hexdigest())
        profile.pop("imageError", None)
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        profile["imageError"] = type(exc).__name__
    return profile


def from_draft(info):
    return {"title":info.get("title"), "category":str(info.get("sourceCid") or info.get("cid") or ""),
            "breadcrumbs":info.get("cateList") or [], "attrs":info.get("sourceAttrs") or {},
            "brand":info.get("brandName"), "variants":list(listing.sku_specs(info).values()),
            "imageUrl":next(iter(info.get("imgUrls") or []),"")}


def model_data(info):
    return {a["attributeName"]: ", ".join(v["valueName"] for v in a.get("attributeValues") or [] if v.get("valueName"))
            for a in info.get("productAttributes") or [] if a.get("attributeName")}


def inventory(ui, api):
    listing.authorized(ui)
    rows, online_pages = pages(lambda n: query(ui, ITEMS+"searchItemList",
        {"shopId[0]":listing.SHOP, "pageSize":100, "pageNo":n}), "itemList", "itemId")
    if any(str(r["shopId"]) != listing.SHOP or r["site"] != "US" for r in rows.values()):
        raise ValueError("商品目录包含其他店铺或站点")
    records, history_pages = pages(lambda n: api.call("move_collect/search_move_collect_list",
        {"pageSize":20,"pageNo":n}), "moveCollectDetailList", "moveCollectTaskDetailId")
    result = {}
    for r in rows.values():
        ident = str(r["platformItemId"])
        if not re.fullmatch(r"\d{19}", ident) or ident in result:
            raise ValueError("目录商品编号缺失或重复")
        result[ident] = {"id":ident, "title":r.get("title"),"status":r.get("status"),"category":str(r.get("cid") or ""),
                         "breadcrumbs":(r.get("breadcrumb") or "").split(">"),"imageUrl":r.get("picUrl"),
                         "version":r.get("gmtPlatformModified") or r.get("gmtModified"),
                         "sources":sorted({str(v["sourceItemId"]) for v in r.get("sourceList") or []
                                           if v.get("source")=="tiktok" and v.get("sourceItemId")})}
    shop_records = [r for r in records.values() if str(r["shopId"])==listing.SHOP]
    for r in shop_records:
        src = str(r.get("sourceItemId") or "")
        ident = str(r.get("platformItemId") or "")
        if not re.fullmatch(r"\d{19}", ident):
            if r.get("status") == "fail":
                continue
            ident = "task-" + str(r["moveCollectTaskDetailId"])
        entry = result.setdefault(ident, {"id":ident,"title":r.get("title"),"status":r.get("status"),
            "category":str(r.get("cid") or ""),"breadcrumbs":(r.get("breadcrumb") or "").split(">"),
            "imageUrl":r.get("thumbnail"),"version":r.get("gmtModified"),"sources":[]})
        if r.get("source")=="tiktok" and src.isdigit() and src not in entry["sources"]:
            entry["sources"].append(src)
        entry["detailId"] = str(r.get("collectBoxDetailId") or "")
    return result, {"onlineItems":len(rows),"onlinePages":online_pages,"allHistoryRecords":len(records),
                    "historyPages":history_pages,"shopHistoryRecords":len(shop_records)}


def enrich(row):
    path = ROOT / "catalog" / (row["id"]+".json")
    prior = listing.read_json(path,{})
    stamp = digest(row)
    if prior.get("stamp")==stamp and prior.get("pixels") and prior.get("detailsRead"):
        return prior
    ui = UIClient(timeout=20)
    data = dict(row)
    try:
        if row["id"].isdigit():
            item = query(ui, ITEMS+"getItemDetail", {"shopId":listing.SHOP,"platformItemId":row["id"]})["itemDetail"]
            if (str(item["shopId"]), str(item["platformItemId"])) != (listing.SHOP,row["id"]):
                raise ValueError("平台商品详情身份变化")
            data.update(attrs=model_data(item),brand=item.get("brandName"),variants=[
                [(a["name"],a["valueName"]) for a in sku.get("salesAttributes") or []] for sku in item.get("skus") or []])
        elif row.get("detailId"):
            item = query(ui,TIKTOK+"getCollectItemInfo",{"detailId":row["detailId"]})["shopCollectItemInfo"]
            if str(item.get("sourceItemId")) not in row["sources"]:
                raise ValueError("原箱与发布记录不符")
            data.update(from_draft(item))
        else:
            raise ValueError("历史记录缺少商品详情")
        data["detailsRead"] = True
    except Exception as exc:
        data["detailError"] = str(exc)[:160]
    finally:
        ui.close()
    data["sources"] = sorted(set(row["sources"]) | set(prior.get("sources",[])))
    data["stamp"] = stamp
    photo(data)
    listing.write_json(path,data)
    return data


def catalog(ui, api):
    rows, stats = inventory(ui,api)
    with ThreadPoolExecutor(max_workers=4) as pool:
        profiles = list(pool.map(enrich,rows.values()))
    # Retain goods that disappeared from both upstream lists after a verified earlier observation.
    profiles.extend(listing.read_json(p) for p in (ROOT/"catalog").glob("*.json") if p.stem not in rows)
    return profiles, stats
