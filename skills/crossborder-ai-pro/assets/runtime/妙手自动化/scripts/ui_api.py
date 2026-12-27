"""妙手工作区会话客户端，仅供当前使用者登录自己的账号。"""
import argparse
import gzip
import http.client
import json
from pathlib import Path
from urllib.parse import urlencode
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from miaoshou import windows_crypt  # noqa: E402

BASE = "https://erp.91miaoshou.com"
COOKIE_FILE = ROOT / "data" / "ui_cookies.bin"
SEARCH_PATH = "/api/order/package/render_list/searchOrderPackageList"
HEADERS = {
    "Accept": "application/json, text/plain, */*",
    "Content-Type": "application/x-www-form-urlencoded",
    "Accept-Encoding": "gzip",
    "x-referer": BASE + "/order/package/index",
    "x-front-version": "1795675414217",
    "bx-v": "2.5.11",
}
ORDER_FORM = {
    "pageSize": "500", "page": "1",
    "goodsSkuOuterIdRp": "ss", "platformOuterSkuIdRp": "ss", "purchaseLogisticsKeywordRp": "eq",
    "logisticsKeywordRp": "eq", "platformOrderSnsRp": "eq", "appPackageNosRp": "eq", "appPackageNos": "",
    "purchaseOrderSnRp": "eq", "platformItemNumRp": "eq", "warehouseShelfCellCodeRp": "ss",
    "priceType": "profit", "remarkRp": "ss", "skuSubNameRp": "ss", "packageWeighingWeightRp": "g",
    "itemTitleRp": "ss", "consigneeZipCodeRp": "ss", "sourceItemIdsRp": "eq", "platformOrderSns": "",
    "gmtLastDeliveryFrom": "", "gmtLastDeliveryTo": "", "orderTagsRp": "includeAll",
    "logisticsGroupType": "cascader", "source": "orderProcess", "appPackageTab": "waitShip",
    "sortField": "gmtOrderStart", "sortType": "desc", "waitProcessTab": "all",
    "supplierProcessStatus": "all", "isLogisticsCompanyGroupMode": "1",
}
TABS = {"待打单发货": "waitShip", "待处理": "waitProcess"}


def sync_cookies():
    sys.path.insert(0, str(ROOT / "scripts"))
    import cdp_browser as cb

    cdp = cb.connect()
    try:
        cookies = cdp.call("Network.getCookies", urls=[BASE + "/order/package/index"]).get("cookies", [])
    finally:
        cdp.close()
    if len(cookies) < 5:
        raise SystemExit("cookie 太少，先确认浏览器已经登录。")
    jar = {item["name"]: item["value"] for item in cookies}
    COOKIE_FILE.parent.mkdir(parents=True, exist_ok=True)
    COOKIE_FILE.write_bytes(windows_crypt(json.dumps(jar).encode()))
    return jar


def load_cookies():
    if not COOKIE_FILE.exists():
        raise SystemExit("还没有保存 cookie，先跑 python scripts/ui_api.py sync")
    return json.loads(windows_crypt(COOKIE_FILE.read_bytes(), decrypt=True))


class UIClient:
    """复用一条连接，省掉每次请求的 TLS 握手。"""

    def __init__(self, host="erp.91miaoshou.com", timeout=20):
        self.host = host
        self.timeout = timeout
        self.cookies = load_cookies()
        self.connection = None

    def _connect(self):
        if self.connection is None:
            self.connection = http.client.HTTPSConnection(self.host, timeout=self.timeout)
        return self.connection

    def close(self):
        if self.connection is not None:
            self.connection.close()
            self.connection = None

    def post(self, path, form, *, retries=1):
        body = urlencode(form, safe="[]").encode()
        headers = dict(HEADERS)
        headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
        for attempt in range(retries + 1):
            connection = self._connect()
            started = time.perf_counter()
            try:
                connection.request("POST", path, body=body, headers=headers)
                response = connection.getresponse()
                raw = response.read()
            except (OSError, http.client.HTTPException):
                connection.close()
                self.connection = None
                if attempt >= retries:
                    raise
                continue
            elapsed = (time.perf_counter() - started) * 1000
            if response.getheader("Content-Encoding", "").lower() == "gzip":
                raw = gzip.decompress(raw)
            return response.status, raw, elapsed
        raise RuntimeError("请求失败")


if __name__ == "__main__":
    if sys.argv[1:] != ["sync"]:
        sys.exit("只支持在自己的妙手专用登录窗口同步")
    sync_cookies()
