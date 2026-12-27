"""Collect confirmed US products, then reconcile listings and Feishu SKU rows."""

import argparse
import os
from datetime import datetime, timezone
import json
import msvcrt
from pathlib import Path
import re
import sys
import time
from uuid import uuid4

from buyer_prices import Buyer, pdp_id
from collect_skus import ROOT, TIKTOK, UIClient, query, sku_rows
import sheet_skus
from sku_images import prepare_candidates
import us_listing as listing
import style_guard


CACHE = ROOT / ".sync-cache"
SELECTION = ROOT.parent / "选品程序" / "data"


def confirmed():
    data = listing.read_json(SELECTION / "targets.json")
    return {str(row["productId"]) for row in data["confirmations"]}


def confirmed_identity(source):
    groups = {str(row["groupId"]) for row in listing.read_json(SELECTION / "targets.json")["confirmations"]
              if str(row["productId"]) == source}
    if not groups:
        return None
    live = listing.read_json(SELECTION / "live.json", {})
    for group in sorted(groups):
        for sample in reversed(live.get(group, {}).get("samples", [])):
            for row in sample.get("products", []):
                if str(row.get("id")) != source or not sample.get("observedAt"):
                    continue
                seller = str(row.get("storeId") or group)
                if (not seller.isdigit() or pdp_id(row.get("url") or "") != source
                        or row.get("soldExact") is None or not row.get("name")):
                    continue
                return {"title": row["name"], "sellerId": seller, "url": row["url"],
                        "observedAt": sample["observedAt"], "origin": "选品程序已确认商品的销量实测记录"}
    return None


def collect_if_missing(source, ui, api, buyer, allow_new, before_write=None):
    path = listing.STATE / "collection" / (source + ".json")
    with listing.source_lock(source):
        common, platform = listing.boxes(ui, source)
        record = listing.read_json(path, {})
        if not common and not platform and allow_new and not record.get("submitIntent"):
            if source in listing.AUCTION_IDS:
                raise ValueError("已知拍卖占位商品")
            peer = confirmed_identity(source) or buyer.read(source, identity_only=True)
            title = peer.get("title") or ""
            if not title or listing.AUCTION.search(title) or peer["sellerId"] == listing.PLATFORM_SHOP:
                raise ValueError("无真实同行商品、拍卖占位或本店商品")
            if before_write:
                before_write(source,"collect")
            record = {"sourceId": source, "url": peer["url"], "identity": peer, "submitIntent": listing.now()}
            listing.write_json(path, record)
            api.common_write("fetch_item", {"collectLinks":[peer["url"]]})
            common, platform = listing.boxes(ui, source)
        candidates = [r for r in common if r.get("status") == "success" and r.get("title")
                      and r.get("sourceSite") == "US" and r.get("source") == "tiktok"
                      and pdp_id(r.get("sourceItemUrl") or "") == source and not listing.AUCTION.search(r["title"])]
        if (not platform and len(candidates) == 1
                and not record.get("claimIntent") and "tiktok" not in (candidates[0].get("platformList") or [])):
            if before_write:
                before_write(source,"claim")
            record["claimIntent"] = listing.now()
            listing.write_json(path,record)
            api.common_write("claimed", {"detailSerialNumberPlatformList":[{
                "detailId":int(candidates[0]["commonCollectBoxDetailId"]), "platform":"tiktok","serialNumber":0}]})
            common,platform = listing.boxes(ui,source)
        # A skip/failure row is evidence of prior submission too. Never create another here.
        try:
            row = listing.collected(source, common, platform)
        except ValueError as exc:
            record = {**record, "sourceId": source, "checkedAt": listing.now(), "reason": str(exc),
                      "common": [{k:r.get(k) for k in ("commonCollectBoxDetailId","status","reason")} for r in common],
                      "platform": [{k:r.get(k) for k in ("collectBoxDetailId","status","reason")} for r in platform]}
            listing.write_json(path, record)
            processing = bool(not platform and (candidates or record.get("submitIntent") and not common)) or any(
                r.get("status") in ("processing","waiting","pending") for r in common + platform)
            return {"sourceId": source, "processing": processing, "reason": str(exc)}
        detail = str(row["collectBoxDetailId"])
        if record.get("detailId") != detail:
            listing.write_json(path, {**record, "sourceId": source, "detailId": detail,
                                      "confirmedAt": listing.now()})
        original = next((r for r in common if r.get("status") == "success"
                         and str(r.get("commonCollectBoxDetailId")) == str(row.get("commonCollectBoxDetailId"))
                         and r.get("title")), row)
        return {"sourceId": source, "complete": True, "detailId": detail, "sourceTitle": original["title"]}


def prepare_sheet(ui, source, detail, stem, source_title):
    data = query(ui, TIKTOK + "getCollectItemInfo", {"detailId": detail})["shopCollectItemInfo"]
    if str(data.get("sourceItemId")) != source:
        raise ValueError("写表前采集箱来源号不符")
    rows, pending = sku_rows({"sourceId":source, "detailId":detail}, {**data, "title": source_title})
    names = listing.read_json(CACHE / "sku-names.json", {})
    receipts = listing.read_json(sheet_skus.RECEIPTS, {"records":{}})["records"]
    todo = []
    for row in rows:
        receipt = receipts.get(row["key"], {})
        if receipt.get("verified"):
            continue
        name = names.get(row["key"])
        if not name:
            pending.append({"key": row["key"], "title": row["title"], "variant": row["variant"],
                            "reason":"待按本规格补中文名称映射"})
        else:
            todo.append({**row, "name":name})
    prepared = prepare_candidates({"rows":todo,"pending":pending}, CACHE / "images")
    listing.write_json(stem / (source + "-prepared.json"), prepared)
    return prepared


def apply_sheet(prepared, source=None):
    with (CACHE / "sheet.lock").open("a+b") as f:
        f.seek(0)
        msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        receipts = listing.read_json(sheet_skus.RECEIPTS, {
            "spreadsheet": sheet_skus.BOOK, "sheet": sheet_skus.TAB, "records": {}, "images": {}})
        if (receipts["spreadsheet"], receipts["sheet"]) != (sheet_skus.BOOK,sheet_skus.TAB):
            raise ValueError("飞书回执的工作簿或子表不符")
        if not prepared["rows"] and not any(r.get("costStatusPending") for r in receipts["records"].values()):
            return {"verified":0, "conflicts":[], "costStatus":[]}
        return sheet_skus.sync(prepared,receipts,True,status_sources={source} if source else None)


def process(sources, allow_new, wait_seconds, review_only=False):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:8]
    run = listing.STATE / "runs" / stamp
    run.mkdir(parents=True)
    buyer, ui, api = Buyer(), UIClient(timeout=25), listing.Official()
    report = {"started":listing.now(),"products":{}, "directory":str(run)}
    pending = list(sources)
    guard = style_guard.Guard(ui,api,buyer)
    sheet_pending = []
    report["sheet"] = {"verified":0,"conflicts":[],"costStatus":[]}
    deadline = time.monotonic() + wait_seconds
    try:
        while pending:
            waiting = []
            for source in pending:
                item = report["products"].setdefault(source,{})
                try:
                    with style_guard.shop_lock():
                        decision = guard.assess(source,"entry")
                        grant = style_guard.catalog.ROOT/"requested"/(source+".json")
                        if not review_only and decision["stage"]=="style_review" and source in allow_new:
                            listing.write_json(grant,{"source":source,"at":listing.now()})
                        if decision["stage"]!="new_style" or review_only:
                            previous=listing.read_json(listing.STATE/(source+".json"),{})
                            if (previous.get("submitIntent") and decision["stage"]!="abandoned"
                                    and not review_only):
                                item["originalRecords"]=api.records(source)
                            continue
                        resumed_new = bool(grant.is_file() and decision.get("humanConfirmed"))
                        collect = collect_if_missing(source,ui,api,buyer,source in allow_new or resumed_new,guard.require)
                        item["collection"] = collect
                        if not collect.get("complete"):
                            if collect.get("processing"):
                                waiting.append(source)
                            continue
                        if os.environ.get("CB_COLLECT_ONLY") == "1":
                            item["listing"] = {"stage":"collect_only","reason":"本次仅采集"}
                            continue
                        try:
                            state = listing.run_one(source, ui, api, buyer,guard.require)
                            item["listing"] = {k: state[k] for k in (
                                "stage", "reason", "detailId", "platformItemId", "audit", "shopStatus", "checkedAt"
                            ) if k in state}
                        except Exception as exc:
                            item["listing"] = {"stage": "blocked", "reason": str(exc)[:360]}
                        if os.environ.get("CB_SHEET") != "1":
                            item["sheet"] = "disabled"
                            continue
                        try:
                            sheet = prepare_sheet(ui, source, collect["detailId"], run, collect["sourceTitle"])
                            sheet_pending.extend(sheet["pending"])
                            receipts=listing.read_json(sheet_skus.RECEIPTS,{"records":{}})["records"]
                            if sheet["rows"] or any(k.startswith(source+":") and v.get("costStatusPending")
                                                    for k,v in receipts.items()):
                                guard.require(source,"sheet")
                                result=apply_sheet(sheet,source)
                                report["sheet"]["verified"]+=result["verified"]
                                for field in ("conflicts","costStatus"):
                                    report["sheet"][field].extend(result.get(field,[]))
                        except Exception as exc:
                            sheet_pending.append({"sourceId": source, "detailId": collect["detailId"], "reason": str(exc)[:360]})
                except Exception as exc:
                    item["error"] = str(exc)[:360]
                finally:
                    if source in guard.results:
                        item["style"]=guard.results[source]
                    listing.write_json(run / "report.json",report)
            if not waiting or time.monotonic() >= deadline:
                break
            time.sleep(min(8,max(0,deadline-time.monotonic())))
            pending = waiting
        report["sheetPending"] = sheet_pending
        report["catalog"]=guard.stats
    except Exception as exc:
        report["batchError"] = str(exc)[:360]
    finally:
        ui.close()
        api.client.close()
        report["ended"] = listing.now()
        listing.write_json(run / "report.json",report)
    return report


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--link",action="append",default=[],help="明确授权的美国来源链接")
    p.add_argument("--resume",action="append",default=[],help="只续原采集和下游，不新采")
    p.add_argument("--wait-seconds",type=int,default=150)
    p.add_argument("--review-only",action="store_true",help="只读比对及生成实图材料")
    p.add_argument("--confirm-new",metavar="SOURCE",help="记录使用者对指定比对结果的明确新品决定")
    p.add_argument("--confirm-same",nargs=2,metavar=("SOURCE","SHOP_PRODUCT"),help="记录使用者对原候选及本店对照品的同款决定")
    p.add_argument("--review-id")
    p.add_argument("--reply-ref")
    import os
    args = p.parse_args(argv)
    if not listing.SHOP.isdigit() or not listing.PLATFORM_SHOP.isdigit():
        p.error("请先配置目标店铺")
    if not args.review_only and not (args.confirm_same or args.confirm_new):
        if os.environ.get("CB_COMMIT")!="1" or (os.environ.get("CB_SHEET")=="1" and (not sheet_skus.BOOK or not sheet_skus.TAB)):
            p.error("请从商业版总控确认店铺与表格后执行")
    if not (args.link or args.resume or args.confirm_same or args.confirm_new):
        p.error("请指定单个商品")
    if args.confirm_new or args.confirm_same:
        source=args.confirm_new or args.confirm_same[0]
        if (args.confirm_new and args.confirm_same) or not re.fullmatch(r"[0-9]{19}",source) or not args.review_id or not args.reply_ref:
            p.error("需来源号、审核编号及使用者答复出处")
        style_guard.confirm(source,args.review_id,args.reply_ref,args.confirm_same[1] if args.confirm_same else None)
        return 0
    sources = {pdp_id(link) for link in args.link}
    if None in sources:
        p.error("美国 TikTok 商品链接无效")
    if not sources and not args.resume:
        sources = confirmed()
        resume = {f.stem for f in listing.STATE.glob("[0-9]*.json")}
        resume.update(f.stem for f in (listing.STATE / "collection").glob("[0-9]*.json"))
    else:
        resume = set(args.resume)
    if any(not re.fullmatch(r"[0-9]{19}", s) for s in sources | resume):
        p.error("来源商品编号无效")
    result = process(sorted(sources | resume), sources, max(0,args.wait_seconds), args.review_only)
    summary = {s:{**{k:v for k,v in item.items() if k!="style"},
                  "style":{k:v for k,v in item.get("style",{}).items() if k in ("stage","reason","report","ids","id")}}
               for s,item in result["products"].items()}
    print(json.dumps({"products":summary,"report":result["directory"],
                      "batchError":result.get("batchError"),"sheetPending":len(result.get("sheetPending",[]))},
                     ensure_ascii=False))
    pending = result.get("batchError") or result.get("sheetPending") or result.get("sheet", {}).get("conflicts")
    completed = {"already_published", "price_matched", "collect_only"}
    return 2 if pending or any(x.get("style",{}).get("stage") not in ("abandoned","same_style","already_listed")
                               and not (args.review_only and x.get("style",{}).get("stage")=="new_style")
                               and x.get("listing", {}).get("stage") not in completed
                               for x in result["products"].values()) else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
