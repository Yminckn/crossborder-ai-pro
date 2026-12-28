"""US TikTok product pages. Keep both sides of a comparison in one buyer session."""

from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from http.cookiejar import CookieJar
import json
import re
from urllib.parse import urlsplit
from urllib.request import HTTPCookieProcessor, Request, build_opener


def cents(value):
    try:
        amount = Decimal(str(value))
    except InvalidOperation:
        raise ValueError("缺少有效的美元金额") from None
    if not amount.is_finite() or amount < 0 or amount != amount.quantize(Decimal(".01")):
        raise ValueError("金额必须为非负且精确至美分")
    return int(amount * 100)


def calculate(item, shipping, own_shipping):
    total = cents(item) + cents(shipping) - 50
    sale = total - cents(own_shipping)
    if sale <= 0:
        raise ValueError("扣除买家运费后目标商品价不为正")
    return {"peerItemCents": cents(item), "peerShippingCents": cents(shipping),
            "ownShippingCents": cents(own_shipping), "targetTotalCents": total,
            "saleCents": sale, "displayCents": 2 * sale, "discountPercent": 50}


def dimensions(pairs):
    return tuple(sorted((" ".join(k.split()).casefold(), " ".join(v.split()).casefold())
                        for k, v in pairs))


def pdp_id(url):
    p = urlsplit(url)
    if p.scheme != "https" or p.hostname not in {"shop.tiktok.com", "www.tiktok.com"} or p.username or p.port:
        return None
    pattern = (r"/us/pdp/(?:[^/]+/)?([0-9]{19})/?" if p.hostname == "shop.tiktok.com"
               else r"/shop/(?:us/)?pdp/(?:[^/]+/)?([0-9]{19})/?")
    match = re.fullmatch(pattern, p.path)
    return match[1] if match else None


def product_nodes(node, product):
    if isinstance(node, list):
        for value in node:
            yield from product_nodes(value, product)
    if isinstance(node, dict):
        info = node.get("product_info")
        if isinstance(info, dict) and str(info.get("product_id")) == product and info.get("skus"):
            yield info
        for value in node.values():
            if isinstance(value, (dict, list)):
                yield from product_nodes(value, product)


def pdp_categories(data):
    """Use a single coherent PDP breadcrumb; other category menus lack this unique chain."""
    chains={}
    def visit(node):
        if isinstance(node,dict):
            chain=node.get("categories")
            if (isinstance(chain,list) and chain and all(isinstance(c,dict) and c.get("category_id")
                    and c.get("category_name") for c in chain) and str(chain[0].get("parent_id"))=="0"
                    and chain[-1].get("is_leaf") is True and all(str(child.get("parent_id"))==str(parent["category_id"])
                    for parent,child in zip(chain,chain[1:]))):
                chains[tuple(c["category_id"] for c in chain)]=chain
            for child in node.values():
                if isinstance(child,(list,dict)):
                    visit(child)
        elif isinstance(node,list):
            for child in node:
                visit(child)
    visit(data)
    return next(iter(chains.values())) if len(chains)==1 else []


def shipping_for_sku(info, sku):
    logistic = sku.get("logistic")
    if not logistic and len(info["skus"]) == 1:
        logistic = info.get("logistic")
    if not logistic or logistic.get("reachable") is False:
        raise ValueError(f"缺少美区 SKU {sku['sku_id']} 的买家运费")
    fee = logistic.get("shipping_fee") or {}
    if fee.get("currency") != "USD":
        raise ValueError("SKU 买家运费的币种或金额不完整")
    cents(fee.get("price_val"))
    return str(fee["price_val"])


class Buyer:
    def __init__(self):
        self.opener = build_opener(HTTPCookieProcessor(CookieJar()))

    def read(self, product, *, identity_only=False, style_only=False):
        url = "https://shop.tiktok.com/us/pdp/" + product
        req = Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept-Language": "en-US"})
        with self.opener.open(req, timeout=20) as response:
            if pdp_id(response.geturl()) != product:
                raise ValueError("买家链接跳转后商品或市场不符")
            html = response.read(12_000_000).decode("utf-8")
        match = re.search(r"""<script\b[^>]*\bid\s*=\s*["']__MODERN_ROUTER_DATA__["'][^>]*>(.*?)</script>""",
                          html, re.S | re.I)
        if not match:
            raise ValueError("买家页面未返回可核对的 SKU 价格")
        observations = []
        data=json.loads(match[1])
        for info in product_nodes(data, product):
            if not info.get("seller_id"):
                raise ValueError("缺少可核实的同行店铺编号")
            identity = {"productId": product, "sellerId": str(info["seller_id"]), "url": url,
                        "title": info["title"], "currency": "USD", "country": "US"}
            if style_only:
                images = info.get("images") or []
                categories = pdp_categories(data)
                profile = {**identity, "imageUrl":next(iter(images[0].get("url_list") or []),"") if images else "",
                           "category":str(info.get("category_id") or (categories[-1]["category_id"] if categories else "")),
                           "breadcrumbs":[c["category_name"] for c in categories],
                           "attrs":{v["name"]:v["value"] for v in info.get("specifications") or []
                                    if v.get("name") and v.get("value")},
                           "variants":[[(p["prop_name"],p["prop_value"]) for p in sku.get("sku_sale_props") or []]
                                       for sku in info["skus"]]}
                if profile not in observations:
                    observations.append(profile)
                continue
            if identity_only:
                return identity
            rows = []
            for sku in info["skus"]:
                money = sku["price"]
                if money.get("currency_name") != "USD":
                    raise ValueError("SKU 价格币种不符")
                value = money["sale_price_decimal"]
                cents(value)
                attrs = [(v["prop_name"], v["prop_value"]) for v in sku.get("sku_sale_props") or []]
                rows.append({"skuId": str(sku["sku_id"]), "attributes": attrs,
                             "itemUSD": str(value), "shippingUSD": shipping_for_sku(info, sku)})
            sample = {**identity, "skus": rows}
            if sample not in observations:
                observations.append(sample)
        if len(observations) != 1:
            raise ValueError("买家页商品信息缺失或多个报价互相冲突")
        return {**observations[0], "capturedAt": datetime.now(timezone.utc).isoformat()}
