"""Check explicit product brand evidence against the destination shop's brand directory."""

import re
from urllib.parse import urlsplit

UNBRANDED = {"", "无品牌", "no brand", "unbranded"}
BRAND_LABELS = {"brand", "brand name", "品牌", "品牌名称"}


def evidence_names(draft, sources, facts):
    names = {}

    def add(name, origin):
        if isinstance(name, str) and name.strip().casefold() not in UNBRANDED:
            names.setdefault(name.strip(), []).append(origin)

    for key, val in (draft.get("sourceAttrs") or {}).items():
        if key.strip().casefold() in BRAND_LABELS:
            add(val, "来源属性 " + key)
    add((draft.get("sourceItemMetaInfo") or {}).get("brandName"), "来源商品品牌字段")
    for prop in draft.get("productAttributes") or []:
        if (prop.get("attributeName") or "").strip().casefold() in BRAND_LABELS:
            for val in prop.get("attributeValues") or []:
                add(val.get("valueName"), "商品品牌属性")
    for src in sources:
        title = (src.get("title") or "").strip()
        # A matching official store and product-title prefix jointly identify the brand.
        prefix = re.match(r"^(?:\s*(?:【[^】]+】|\[[^\]]+\]))+\s*", title)
        if prefix:
            for label in re.findall(r"[\[【]\s*(?:brand|品牌)\s*[:：]\s*([^\]】]+)[\]】]", prefix[0], re.I):
                add(label, "标题明确标注品牌")
            title = title[prefix.end():]
        store = re.fullmatch(r"(.+?)\s+Official(?:\s+Store)?", (src.get("sourceShopName") or "").strip(), re.I)
        if store and re.match(re.escape(store[1]) + r"\s+Official\b", title, re.I):
            add(store[1], "来源店名与商品标题：" + store[0])
        label = re.match(r"(?i)(?:brand|品牌)\s*[:：]\s*([^|;；,，]+)(?:[|;；,，]|$)", title)
        if label:
            add(label[1], "标题明确标注品牌")
        mark = re.match(r"^([\w&'’-]+)\s*[®™](?:\s|$)", title)
        if mark:
            add(mark[1], "标题明确标注商标")
    for key, sku in facts.get("skus", {}).items():
        checked = sku.get("brandImageEvidence")
        if checked is None:
            continue
        # Accept a previously inspected product/variant image, never a CDN filename as a brand.
        images = [*(draft.get("imgUrls") or []), draft["skuMap"][key].get("imgUrl")]
        for prop in draft.get("skuPropertyList") or []:
            for val in prop.get("attrValueList") or []:
                if str(val["attrValueId"]) in key.split(";"):
                    images.extend([val.get("imgUrl"), *(val.get("imgUrls") or [])])
        asset = urlsplit(checked.get("imageUrl") or "")
        if (asset.scheme != "https" or not asset.hostname or not asset.path or
                not any(urlsplit(u)._replace(fragment="") == asset._replace(fragment="")
                        for u in images if isinstance(u, str)) or
                not isinstance(checked.get("brandName"), str) or not checked["brandName"].strip()):
            raise ValueError(f"{key} 品牌图片依据未匹配本商品或本规格")
        add(checked["brandName"], f"已核图片 {key} {asset.hostname}{asset.path}")
    return names


def directory_matches(api, shop, cid, name):
    request = {"shopId": int(shop), "site": "US", "cid": int(cid), "keyword": name,
               "brandName": name, "pageNo": 1, "pageSize": 40}
    matches, seen, ids = [], set(), set()
    while True:
        page = api.call("collect_box/get_brand_list", request.copy())
        for row in page["brandList"]:
            if str(row["brandId"]) == "0":
                continue
            ids.add(str(row["brandId"]))
            if row["brandName"].strip().casefold() == name.casefold():
                matches.append({k: row.get(k) for k in ("brandId", "brandName", "authorizedStatus")})
        token = page.get("nextPageToken")
        if not token:
            if int(page.get("totalCount") or 0) > len(ids):
                raise ValueError("品牌目录结果不完整")
            return matches
        if token in seen:
            raise ValueError("品牌目录分页不完整")
        seen.add(token)
        request.update(pageToken=token, pageNo=request["pageNo"] + 1)


def check(api, shop, draft, row, common, facts):
    related = [r for r in common if str(r.get("sourceItemId")) == str(row["sourceItemId"])
               and r.get("status") == "success" and str(r.get("commonCollectBoxDetailId") or "") not in ("", "0")
               and str(r["commonCollectBoxDetailId"]) == str(row.get("commonCollectBoxDetailId"))]
    evidence = evidence_names(draft, [row, draft, *related], facts)
    name = str(draft.get("brandName") or "").strip()
    brand_id = str(draft.get("brandId") or "0")
    result = {"shopId": shop, "cid": draft.get("cid"), "brandId": brand_id,
              "brandName": name, "evidence": evidence, "matches": [], "reason": ""}
    candidates = {n.casefold() for n in evidence}
    if len(candidates) > 1:
        result["reason"] = "商品品牌依据互相冲突：" + " / ".join(evidence)
        return result
    candidate = next(iter(evidence), name)
    if candidate.casefold() in UNBRANDED:
        if brand_id != "0":
            result["reason"] = f"草稿品牌编号 {brand_id} 缺可核实的品牌名称"
        return result
    reasons = []
    if brand_id == "0" or (name and name.casefold() != candidate.casefold()):
        reasons.append(f"商品标示 {candidate}，草稿品牌为 {name or '空'}（{brand_id}）")
    try:
        matches = directory_matches(api, shop, draft["cid"], candidate)
    except Exception as exc:
        reasons.append(f"{candidate} 本店授权未核实：品牌目录查询失败（{type(exc).__name__}）")
    else:
        result["matches"] = matches
        explicit_names = set(evidence)
        exact_ids = {str(r["brandId"]) for r in matches if r["brandName"].strip() in explicit_names}
        if len(exact_ids) > 1:
            result["reason"] = "商品品牌依据匹配到多个官方品牌编号：" + " / ".join(sorted(exact_ids))
            return result
        exact = [r for r in matches if r["brandName"].strip() == candidate]
        eligible = exact or (matches if len({r["brandId"] for r in matches}) == 1 else [])
        selected = [r for r in eligible if str(r["brandId"]) == brand_id] if brand_id != "0" else eligible
        statuses = {r["authorizedStatus"] for r in selected}
        if selected and statuses <= {"UNAUTHORIZED", "UNAUTHORIEZD"}:
            reasons.append(f"{candidate} 本店未获授权")
        elif not selected or (brand_id != "0" and statuses != {"AUTHORIZED"}) or "AUTHORIZED" not in statuses:
            reasons.append(f"{candidate} 本店品牌编号或授权状态未核实")
    result["reason"] = "；".join(reasons)
    return result
