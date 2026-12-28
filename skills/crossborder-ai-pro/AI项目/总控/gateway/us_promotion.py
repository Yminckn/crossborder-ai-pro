"""One shop and one product per promotion, with readback before every retry."""

from datetime import datetime, timedelta
import json
import subprocess

from buyer_prices import cents, dimensions
from collect_skus import query

BASE = "/api/platform/tiktok/item/promotion/discount/"


def pages(ui, method, form, field):
    seen = set()
    page = 1
    while True:
        data = query(ui, BASE + method, {**form, "pageNo":page, "pageSize":20})
        previous = len(seen)
        for row in data[field]:
            key = (str(row["shopId"]),str(row.get("platformItemId") or row.get("platformPromotionId")))
            if key not in seen:
                seen.add(key)
                yield row
        if len(seen) >= int(data["total"]):
            return
        if len(seen) == previous:
            raise ValueError("促销分页不完整")
        page += 1


def write(ui, method, form):
    status, raw, _ = ui.post(BASE + method, form, retries=0)
    data = json.loads(raw)
    if status != 200 or data.get("result") != "success":
        raise ValueError(f"促销 {method} 原回执 {data.get('reason') or status}")
    return data


def same_price(plan, peer, ours, product, source, seller):
    if (peer["productId"], ours["productId"], ours["sellerId"]) != (source, product, seller):
        raise ValueError("买家价格比较商品或店铺身份不符")
    comparisons = []
    for p in plan.values():
        def match(page):
            rows = [s for s in page["skus"] if dimensions(s["attributes"]) == dimensions(p["attributes"])]
            if len(rows) != 1:
                raise ValueError("买家 SKU 未唯一匹配")
            return rows[0]
        a, b = match(peer), match(ours)
        target = cents(a["itemUSD"]) + cents(a["shippingUSD"]) - 50
        actual = cents(b["itemUSD"]) + cents(b["shippingUSD"])
        comparisons.append({"peerSku":a, "ownSku":b, "targetTotalCents":target,
                            "actualTotalCents":actual, "matched":target == actual})
    return comparisons


def advance(ui, buyer, state, save, platform_shop):
    shop, product, source = state["shopId"], state["platformItemId"], state["sourceId"]
    title = "US 50% " + product
    promo = state.setdefault("promotion", {"title": title})
    form = {"shopId":shop,"productType":"1"}
    if not promo.get("id"):
        matches = [r for r in pages(ui, "searchPromotionList", {"shopId":shop}, "promotionList")
                   if str(r["shopId"]) == shop and r["title"] == title]
        if len(matches) == 1:
            promo["id"] = str(matches[0]["platformPromotionId"])
        elif matches or promo.get("createIntent"):
            raise ValueError("原折扣活动创建回执待核对")
        else:
            found = [r for r in pages(ui,"searchWaitAddPromotionItemList",form,"itemList")
                     if str(r["shopId"]) == shop and str(r["platformItemId"]) == product]
            if len(found) != 1 or found[0]["currency"] != "USD" or found[0]["status"] != "onsale":
                raise ValueError("待加入活动的在售商品未唯一匹配")
            if any(int(found[0][k]) for k in ("hasJoinOtherFlashSalePromotionNum","hasJoinOtherDiscountPromotionNum")):
                raise ValueError("商品已有其他促销，需核对原活动")
            days = int(query(ui, BASE+"getOptions", {})["promotionTypeAndSiteAndMaxDayMap"]["2"]["US"])
            clock = subprocess.check_output(["powershell","-NoProfile","-Command",
                "[TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow,'Eastern Standard Time').ToString('yyyy-MM-dd HH:mm:ss')"],
                text=True).strip()
            start = datetime.fromisoformat(clock) + timedelta(minutes=15)
            promo.update(createIntent=True, start=str(start), end=str(start+timedelta(days=days)))
            save()
            created = write(ui,"addMultiShopPromotion",{"shopIds[0]":shop,"autoExtension":"0",
                "promotionInfo[productType]":"1","promotionInfo[promotionType]":"2","promotionInfo[title]":title,
                "promotionInfo[gmtLocalBegin]":promo["start"],"promotionInfo[gmtLocalEnd]":promo["end"]})
            if created.get("errorMap") or set(created.get("shopIdAndPlatformPromotionIdMap",{})) != {shop}:
                raise ValueError("原折扣活动创建回执未唯一对应授权店铺")
            promo["id"] = str(created["shopIdAndPlatformPromotionIdMap"][shop])
        save()
    ident = {"shopId":shop,"platformPromotionId":promo["id"]}
    activity = query(ui,BASE+"getPromotionInfo",ident)["promotion"]
    if (str(activity["shopId"]),str(activity["platformPromotionId"]),activity["title"],
            str(activity["productType"]),str(activity["promotionType"])) != (shop,promo["id"],title,"1","2"):
        raise ValueError("原活动身份或类型不符")
    def products():
        d = query(ui,BASE+"getPromotionItemList",{**ident,"cursor":0,"limit":20})
        if int(d["total"]) != len(d["promotionItemList"]) or int(d["total"]) > 1:
            raise ValueError("活动已含其他商品")
        return d["promotionItemList"]
    rows = products()
    if not rows:
        if promo.get("applyIntent"):
            raise ValueError("已提交原活动，等待商品回执")
        promo["applyIntent"] = True
        save()
        receipt = write(ui,"addOrUpdatePromotionDiscountProducts",{**ident,"productList":json.dumps([
            {"shopId":shop,"platformItemId":product,"discount":"50","promotionPrice":"",
             "numLimit":"","userLimit":"","skuList":[]}])})
        if receipt.get("errorProductList"):
            raise ValueError("单品折扣提交失败，请核原活动商品记录")
        rows = products()
    if len(rows) != 1 or (str(rows[0]["platformItemId"]),str(rows[0]["shopId"]),
            str(rows[0]["discount"]), rows[0]["status"]) != (product,shop,"50","effective"):
        state.update(stage="price_unverified", reason="价格未达标：50% 商品活动尚未核实")
        return
    if str(activity["status"]) != "2":
        state.update(stage="promotion_pending", reason="等待原活动生效")
        return
    state.update(stage="price_unverified", reason="价格未达标：等待同口径买家回读")
    save()
    peer, ours = buyer.read(source), buyer.read(product)
    comparisons = same_price(state["plan"], peer, ours, product, source, platform_shop)
    state.update(buyerReadback={"peer":peer,"ours":ours,"comparisons":comparisons},
                 stage="price_matched" if all(r["matched"] for r in comparisons) else "price_mismatch")
    state["reason"] = "买家含运价格已达标" if state["stage"] == "price_matched" else "价格未达标，保留原价和活动"
