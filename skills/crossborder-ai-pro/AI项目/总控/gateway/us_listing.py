"""Continue a confirmed Miaoshou collection in the authorized US shop."""

from contextlib import contextmanager
from datetime import datetime, timezone
from decimal import Decimal
import json
import hashlib
import msvcrt
import os
from pathlib import Path
import re
import sys
import tempfile
import time

from buyer_prices import Buyer, calculate, cents, dimensions, pdp_id
import listing_brand
import us_promotion
from collect_skus import COMMON_LIST, ROOT, TIKTOK, list_box, query

ERP = ROOT.parent / "妙手自动化"
sys.path.insert(0, str(ERP))
from miaoshou import CredentialStore, MiaoshouClient

SHOP = os.environ.get("CB_MIAO_SHOP","")
PLATFORM_SHOP = os.environ.get("CB_PLATFORM_SHOP","")
BASE = "/open/v1/product/collect_box/tiktok/"
STATE = ROOT / ".sync-cache" / "us-listing"
PACKAGE = ("weight", "packageLength", "packageWidth", "packageHeight")
AUCTION = re.compile(r"\bauction\b|拍卖|竞拍", re.I)
AUCTION_IDS = set()


def now():
    return datetime.now(timezone.utc).isoformat()


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


@contextmanager
def source_lock(source):
    if not re.fullmatch(r"[0-9]{19}", source):
        raise ValueError("无效来源商品编号")
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / (source + ".lock")).open("a+b") as f:
        f.seek(0)
        msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        yield


def read_json(path, default=None):
    return json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else default


def authorized(ui):
    data = query(ui, "/api/auth/shop/getShopList", {"platform": "tiktok", "pageNo": 1, "pageSize": 100})
    matches = [s for s in data["shopList"] if str(s.get("shopId")) == SHOP]
    if len(matches) != 1:
        raise ValueError("目标店铺不在授权清单")
    fields = ("platformShopId", "platformShopName", "site", "authStatus", "status", "platform")
    expected = (PLATFORM_SHOP, os.environ.get("CB_SHOP_NAME", ""), "US", "valid", "normal", "tiktok")
    if tuple(str(matches[0].get(k)) for k in fields) != expected or matches[0].get("isAccessTokenInvalid") in (True, "1"):
        raise ValueError("目标美区店铺名称、身份或授权无效")
    return dict(zip(fields, expected))


def boxes(ui, source):
    common = list_box(ui, COMMON_LIST, "commonCollectBoxDetailId",
                      {"filter[tabPaneName]": "all", "filter[sourceItemIdKeyword]": source})
    tk = list_box(ui, TIKTOK + "searchCollectBoxDetail", "collectBoxDetailId",
                  {"sourceItemIdKeyword": source})
    return ([r for r in common.values() if str(r.get("sourceItemId")) == source],
            [r for r in tk.values() if str(r.get("sourceItemId")) == source])


def collected(source, common, platform):
    good = [r for r in platform if r.get("status") == "success" and r.get("title")]
    if len(good) > 1:
        completed_ids = {str(r["commonCollectBoxDetailId"]) for r in common
                         if r.get("status") == "success" and "tiktok" in (r.get("platformList") or [])}
        good = [r for r in good if str(r.get("commonCollectBoxDetailId")) in completed_ids]
    if len(good) != 1:
        raise ValueError("平台箱未唯一成功入箱，沿原单复查")
    row = good[0]
    common_id = str(row.get("commonCollectBoxDetailId") or "")
    if common_id not in ("", "0") and not any(
        str(r.get("commonCollectBoxDetailId")) == common_id and r.get("status") == "success"
        and r.get("title") and "tiktok" in (r.get("platformList") or []) for r in common
    ):
        raise ValueError("对应公共箱尚未确认成功并认领 TikTok")
    sources = [s for s in row.get("sourceList") or [] if str(s.get("sourceItemId")) == source]
    if not any(s.get("source") == "tiktok" and s.get("sourceSite") == "US"
               and pdp_id(s.get("sourceItemUrl") or "") == source for s in sources):
        raise ValueError("缺少来源商品的美国站和链接实证")
    if AUCTION.search(row["title"]) or source in AUCTION_IDS:
        raise ValueError("拍卖占位商品")
    return row


class Official:
    def __init__(self):
        self.client = MiaoshouClient(*CredentialStore(ERP / "data/credentials.bin").read())

    def call(self, path, body, *, write=False):
        return self.request(BASE + path, body, write=write)

    def common_write(self, action, body):
        return self.request("/open/v1/product/common_collect_box/common_collect_box/" + action, body, write=True)

    def request(self, path, body, *, write):
        for attempt in range(3):
            reply = self.client.call(path, body, retries=0 if write else 1)
            data = reply.payload or {}
            if reply.status == 200 and data.get("code") == "success" and data.get("result", "success") == "success":
                return data.get("data") or {}
            code = str(data.get("code") or reply.status)
            if write or not code.endswith("RateLimit") or attempt == 2:
                raise RuntimeError(f"妙手 {path.rsplit('/', 1)[-1]} {code} {str(data.get('message') or '')[:220]}")
            time.sleep(1.2 * (attempt + 1))

    def records(self, source):
        page, seen, selected = 1, set(), []
        while True:
            d = self.call("move_collect/search_move_collect_list", {
                "pageNo": page, "pageSize": 20, "filter": {"sourceItemId": source}})
            rows = d["moveCollectDetailList"]
            before = len(seen)
            for row in rows:
                key = str(row["moveCollectTaskDetailId"])
                if key in seen:
                    continue
                seen.add(key)
                if str(row.get("sourceItemId")) == source and str(row.get("shopId")) == SHOP:
                    selected.append({k: row.get(k) for k in (
                        "moveCollectTaskDetailId", "collectBoxDetailId", "shopId", "sourceItemId",
                        "platformItemId", "status", "reason", "tiktokItemStatusList")})
            if len(seen) >= int(d["total"]):
                return selected
            if len(seen) == before:
                raise ValueError("发布记录分页不完整")
            page += 1


def sku_specs(info):
    props = {str(v["attrValueId"]): (p["attrName"], v["attrValue"])
             for p in info["skuPropertyList"] for v in p["attrValueList"]}
    return {k: dimensions([props[v] for v in k.split(";") if v])
            for k, s in info["skuMap"].items() if str(s.get("isDelete", 0)).lower() not in ("1", "true")}


def make_plan(info, offer, facts, source):
    if not facts or facts.get("sourceId") != source or str(facts.get("shopId")) != SHOP:
        raise ValueError("缺本商品实际库存及包裹参数依据，不能沿用采集箱预置库存")
    if (offer["productId"] != source or offer["country"] != "US" or offer.get("currency") != "USD"
            or not offer.get("sellerId") or offer["sellerId"] == PLATFORM_SHOP):
        raise ValueError("同行商品或站点不匹配")
    variants = sku_specs(info)
    own = facts["skus"]
    excluded = set(facts.get("excludedSkuKeys", []))
    if not own or excluded.intersection(own) or set(variants) - excluded != set(own):
        raise ValueError("履约依据与本商品实际 SKU 组合不一致")
    result = {}
    for key, f in own.items():
        spec = variants[key]
        if not f.get("evidence") or not f.get("warehouseId") or not re.fullmatch(r"[1-9]\d*", str(f.get("stock", ""))):
            raise ValueError(f"{key} 缺真实库存、店铺仓库或来源")
        if not all(f.get(k) is not None and Decimal(str(f[k])).is_finite() and Decimal(str(f[k])) > 0 for k in PACKAGE):
            raise ValueError(f"{key} 缺真实重量或尺寸")
        match = [s for s in offer["skus"] if dimensions(s["attributes"]) == spec]
        if len(match) != 1:
            raise ValueError(f"{key} 同行 SKU 名称和属性未唯一匹配")
        if f.get("shippingUSD") is None or not f.get("shippingEvidence"):
            raise ValueError("请填写本店 SKU 的实际买家运费及核对依据")
        shipping = f["shippingUSD"]
        if not Decimal(str(shipping)).is_finite() or Decimal(str(shipping)) < 0:
            raise ValueError("运费无效")
        peer = match[0]
        result[key] = {**calculate(peer["itemUSD"], peer["shippingUSD"], shipping), "peerSkuId": peer["skuId"],
                       "attributes": spec, "fulfillment": f, "shippingTemplate": facts.get("shippingTemplate")}
        if os.environ.get("CB_REQUIRE_COST") == "1" or os.environ.get("CB_COMMIT") == "1":
            if not f.get("costEvidence") or cents(f.get("costUSD")) <= 0:
                raise ValueError("批量上架缺少真实成本或依据")
            profit = result[key]["saleCents"] - cents(f["costUSD"]) - cents(f.get("feeUSD"))
            if profit < cents(os.environ["CB_MIN_MARGIN_USD"]):
                raise ValueError(f"{key} 低于本次核准的单件利润底线")
    packages = {tuple(Decimal(str(p["fulfillment"][k])) for k in PACKAGE) for p in result.values()}
    if len(packages) == 1:
        package = dict(zip(PACKAGE, map(str, next(iter(packages)))))
    else:
        package = facts.get("productPackage") or {}
        if not package.get("evidence") or any(k not in package or not Decimal(str(package[k])).is_finite()
                                              or Decimal(str(package[k])) <= 0 for k in PACKAGE):
            raise ValueError("多规格包裹不同，缺商品级包裹实证")
    for p in result.values():
        p["productPackage"] = {k: str(package[k]) for k in PACKAGE}
    return result


def check_draft(info, source, detail_id, plan):
    if (str(info.get("sourceItemId")), str(info.get("shopId")), info.get("site"), str(info.get("detailId"))) != (
            source, SHOP, "US", str(detail_id)):
        raise ValueError("草稿身份不符")
    if not info.get("cid") or str(info["cid"]) == "0" or set(sku_specs(info)) != set(plan):
        raise ValueError("草稿类目或 SKU 不完整")
    for key, p in plan.items():
        sku, f = info["skuMap"][key], p["fulfillment"]
        if any(Decimal(str(sku.get(k) or info.get(k) or 0)) != Decimal(str(f[k])) for k in PACKAGE):
            raise ValueError(f"{key} 草稿包裹参数未与实证一致")
        stock = (sku.get("shopIdToWarehouseIdAndStockMap") or {}).get(SHOP) or {}
        if str(f["warehouseId"]) not in stock or int(stock[str(f["warehouseId"])]) != int(f["stock"]) or any(
                int(n) for w, n in stock.items() if str(w) != str(f["warehouseId"])):
            raise ValueError(f"{key} 草稿仓库库存未与实证一致")
        if cents(sku.get("priceIncludeVat")) != p["displayCents"]:
            raise ValueError(f"{key} 草稿本地展示价待设置为 {p['displayCents']} 美分")
    expected = next(iter(plan.values()))["productPackage"]
    if any(Decimal(str(info.get(k) or 0)) != Decimal(expected[k]) for k in PACKAGE):
        raise ValueError("草稿商品级重量或尺寸与实证不符")


def get_shop_draft(ui, detail_id):
    return query(ui, TIKTOK + "getCollectItemInfo",
                 {"detailId": detail_id, "shopId": SHOP})["shopCollectItemInfo"]


def prepare_draft(api, ui, state, row, plan, save, excluded=()):
    """Claim this shop and save the existing draft with its version hash."""
    detail = str(row["collectBoxDetailId"])
    identity = {"shopId": int(SHOP), "detailId": int(detail)}
    if not any(str(s.get("shopId")) == SHOP for s in row.get("collectBoxDetailShopList") or []):
        if state.get("claimIntent"):
            raise ValueError("原认领回执待核对")
        state["claimIntent"] = now()
        save()
        api.call("collect_box/claim_to_shop", {"detailIds": [int(detail)], "shopIds": [int(SHOP)]}, write=True)
    original = api.call("collect_box/get_shop_collect_item_info", identity)
    info = original["shopCollectItemInfo"]
    specs = sku_specs(info)
    if not original.get("ossMd5") or str(info.get("shopId")) != SHOP or info.get("site") != "US" or (
            str(info.get("detailId")) != detail or set(specs) - set(excluded) != set(plan)):
        raise ValueError("店铺草稿版本或 SKU 身份不符")
    current = query(ui, TIKTOK + "getCollectItemInfo", identity)
    before = current["shopCollectItemInfo"]
    if (str(before.get("sourceItemId")) != state["sourceId"] or current.get("ossMd5") != original["ossMd5"]
            or sku_specs(before) != specs or any(specs[k] != dimensions(p["attributes"]) for k, p in plan.items())):
        raise ValueError("商品来源、版本或规格已变化")
    info.update(next(iter(plan.values()))["productPackage"])
    warehouses = {str(v) for v in (before.get("shopIdAndDefaultWarehouseIdsMap") or {}).get(SHOP, [])}
    if before.get("warehouseId"):
        warehouses.add(str(before["warehouseId"]))
    for key in set(excluded).intersection(info["skuMap"]):
        sku = info["skuMap"][key]
        sku.update(isDelete="1", stock=0)
        stock = sku.get("shopIdToWarehouseIdAndStockMap", {}).get(SHOP, {})
        for warehouse in stock:
            stock[warehouse] = "0"
    for key, p in plan.items():
        sku, f = info["skuMap"][key], p["fulfillment"]
        if str(f["warehouseId"]) not in warehouses:
            raise ValueError("库存凭据的仓库未绑定到目标店铺")
        sku.update({k: str(f[k]) for k in PACKAGE})
        sku.update(priceIncludeVat=format(Decimal(p["displayCents"]) / 100, ".2f"), stock=int(f["stock"]))
        sku.setdefault("shopIdToWarehouseIdAndStockMap", {})[SHOP] = {str(f["warehouseId"]): str(f["stock"])}
    signature = json.dumps([original["ossMd5"], plan], sort_keys=True, ensure_ascii=False)
    digest = hashlib.sha256(signature.encode()).hexdigest()
    if state.get("draftSaveIntent") == digest:
        raise ValueError("原草稿保存结果待核对")
    state["draftSaveIntent"] = digest
    save()
    api.call("collect_box/save_shop_collect_item_info", {**identity, "ossMd5": original["ossMd5"],
             "shopCollectItemInfo": info}, write=True)
    check_draft(get_shop_draft(ui, detail), state["sourceId"], detail, plan)


def advance(ui, api, buyer, state, save, before_submit=None):
    source = state["sourceId"]
    common, platform = boxes(ui, source)
    row = collected(source, common, platform)
    detail = str(row["collectBoxDetailId"])
    state.update(detailId=detail, collectedAt=row.get("gmtCreate"))
    records = api.records(source)
    state["publishRecords"] = records
    successful = {str(r["platformItemId"]) for r in records if str(r.get("platformItemId") or "").isdigit()
                  and str(r["platformItemId"]) != "0" and r.get("status") == "success"}
    if successful:
        if len(successful) != 1:
            raise ValueError("当前来源商品已有多个平台商品号，需核对")
        product = successful.pop()
        status = query(ui, "/api/platform/tiktok/item/item/getItemDetail",
                       {"shopId": SHOP, "platformItemId": product})["itemDetail"]
        if (str(status.get("shopId")), str(status.get("platformItemId"))) != (SHOP, product):
            raise ValueError("商品发布记录与店铺详情不符")
        state.update(platformItemId=product, audit=(status.get("audit") or {}).get("status"),
                     shopStatus=status.get("productStatus"), auditReasons=status.get("qcReasons") or [])
        if not state.get("submitIntent"):
            state["stage"] = "already_published"
        elif state["audit"] == "FAILED":
            reasons = [text for issue in state["auditReasons"] if isinstance(issue, dict)
                       for text in (issue.get("subReasons") or [issue.get("reason")]) if isinstance(text, str)]
            state.update(stage="audit_failed", reason="平台审核失败：" + ("、".join(reasons) or "平台未返回具体原因"))
        elif state["audit"] == "APPROVED" and str(state["shopStatus"]) == "4":
            actual = {dimensions([(a["name"], a["valueName"]) for a in sku.get("salesAttributes") or []]):
                      sku.get("price") or {} for sku in status.get("skus") or []}
            if (len(actual) != len(state["plan"]) or any(
                    actual.get(dimensions(p["attributes"]), {}).get("currency") != "USD"
                    or cents(actual[dimensions(p["attributes"])].get("priceIncludeVat")) != p["displayCents"]
                    for p in state["plan"].values())):
                state.update(stage="price_mismatch", reason="价格未达标：在售 SKU 展示价与提交方案不符")
                return
            state["stage"] = "promotion_due"
            us_promotion.advance(ui, buyer, state, save, PLATFORM_SHOP)
        else:
            state["stage"] = "audit_pending"
        return
    facts = read_json(STATE / "fulfillment" / (source + ".json"))
    fingerprint = hashlib.sha256(json.dumps(facts, sort_keys=True).encode()).hexdigest()
    if records and state.get("submitIntent") and facts and all(
            r["status"] == "fail" and str(r["collectBoxDetailId"]) == detail for r in records):
        previous = state["submitIntent"]
        if (facts.get("correctedPublishRecord") == str(records[0]["moveCollectTaskDetailId"])
                and previous.get("factsHash") != fingerprint
                and state.get("retryOf") != facts["correctedPublishRecord"]):
            state["retryOf"] = facts["correctedPublishRecord"]
            state["previousSubmitIntent"] = state.pop("submitIntent")
    existing_tasks = [r for r in records if not (r["status"] == "fail" and state.get("retryOf")
                                                    and str(r["collectBoxDetailId"]) == detail)]
    if (existing_tasks or state.get("submitIntent") or any(r.get("hasProcessingPublishTask")
            or r.get("hasTimingPublishTask") or any(str(s.get("shopId")) == SHOP
            for s in r.get("pubShopList") or []) for r in platform)):
        state["stage"] = "reconcile_publish"
        state["reason"] = "检查原发布记录的状态与拒绝原因；有提交意图或远端任务时不重发"
        return
    if row.get("infringementDetectResult") or re.search(r"限制|侵权|禁售|仅限邀请", str(row.get("reason") or "")):
        raise ValueError("平台商品限制，需核对类目或知识产权")
    claimed = any(str(s.get("shopId")) == SHOP and s.get("site") == "US"
                  for s in row.get("collectBoxDetailShopList") or [])
    draft = (get_shop_draft(ui, detail) if claimed else
             query(ui, TIKTOK + "getCollectItemInfo", {"detailId": detail})["shopCollectItemInfo"])
    if str(draft.get("sourceItemId")) != source:
        raise ValueError("草稿来源商品不符")
    if not facts:
        missing = [k for k in PACKAGE if not draft.get(k) or str(draft[k]) in ("0", "0.0")]
        state["missing"] = {"package":missing, "stockEvidence":list(sku_specs(draft))}
        raise ValueError("缺本商品真实库存依据；箱内缺少包裹字段 " + ", ".join(missing))
    offer = state.get("peer")
    if not offer or (datetime.now(timezone.utc) - datetime.fromisoformat(offer["capturedAt"])).total_seconds() > 300:
        offer = buyer.read(source)
    plan = make_plan(draft, offer, facts, source)
    state.update(peer=offer, plan=plan)
    state.pop("missing", None)
    if claimed:
        try:
            check_draft(draft, source, detail, plan)
        except ValueError:
            prepare_draft(api, ui, state, row, plan, save, facts.get("excludedSkuKeys", []))
    else:
        prepare_draft(api, ui, state, row, plan, save, facts.get("excludedSkuKeys", []))
        row = collected(source, *boxes(ui, source))
        if not any(str(s.get("shopId")) == SHOP and s.get("site") == "US"
                   for s in row.get("collectBoxDetailShopList") or []):
            raise ValueError("认领回读尚未匹配目标店铺")
    final_draft = get_shop_draft(ui, detail)
    check_draft(final_draft, source, detail, plan)
    state["brandPreflight"] = {"checkedAt": now(), **listing_brand.check(api, SHOP, final_draft, row, common, facts)}
    if state["brandPreflight"]["reason"]:
        raise ValueError(state["brandPreflight"]["reason"])
    if before_submit:
        before_submit(source, "publish")
    if api.records(source) != records:
        state["stage"] = "reconcile_publish"
        return
    request = {"shopIds": [int(SHOP)], "detailIds": [int(detail)]}
    state.update(stage="reconcile_publish", submitIntent={"at": now(), "shopId": SHOP, "detailId": detail,
                                                         "factsHash": fingerprint, "request": request})
    save()
    state["submitReceipt"] = api.call("collect_box/save_move_collect_task", request, write=True)
    state["submittedAt"] = now()


def run_one(source, ui, api, buyer, before_submit=None):
    with source_lock(source):
        path = STATE / (source + ".json")
        state = read_json(path, {"sourceId": source, "shopId": SHOP, "stage": "collection_pending"})
        if str(state.get("sourceId")) != source or str(state.get("shopId")) != SHOP:
            raise ValueError("原回执与目标商品或店铺不符，已停止跨店操作")
        # The same entry handles hourly, manual and failed-publication resumes.
        # A separate owner instruction leaves collection and the original receipt intact.
        if (STATE / "collect-only" / (source + ".json")).is_file():
            return {**state, "stage": "collect_only", "reason": "使用者指定只采集，不上架"}
        if state["stage"] in ("already_published", "price_matched", "price_mismatch"):
            return state
        def save():
            state["checkedAt"] = now()
            write_json(path, state)
        state.pop("reason", None)
        try:
            authorized(ui)
            advance(ui, api, buyer, state, save, before_submit)
        except Exception as exc:
            state["reason"] = str(exc)[:360]
            if not state.get("submitIntent"):
                state["stage"] = "blocked"
        save()
        return state
