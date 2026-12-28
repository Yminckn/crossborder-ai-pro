'''妙手采集箱商品详情（只读）。

给本地服务用：用已保存的页面登录态取一个采集箱商品的详情，只挑出需要的字段。
不返回 cookie，不碰保存、认领、发布这类写接口。
页面内部接口不是官方契约，妙手改版即失效。
'''
import http.client
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
DETAIL_PATH = '/api/platform/tiktok/move/collect_box/getCollectItemInfo'
LIST_PATH = '/api/platform/tiktok/move/collect_box/searchCollectBoxDetail'
MAX_ID_LEN = 12
SYNC_HINT = '先在妙手项目目录运行 python scripts/ui_api.py sync（需要先开带调试端口的 Chrome 并登录妙手）'


class DetailError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def load_ui_api():
    scripts = str(ROOT / 'scripts')
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    import ui_api
    return ui_api


def make_client():
    api = load_ui_api()
    try:
        return api.UIClient()
    except SystemExit as exc:
        raise DetailError(401, 'login_expired', (str(exc) or '还没有保存登录态') + '；' + SYNC_HINT)
    except (OSError, ValueError):
        raise DetailError(500, 'credential_unreadable', '无法读取本机登录态，请确认使用保存时的 Windows 用户。')


def parse(raw):
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def post(client, path, form):
    try:
        return client.post(path, form, retries=0)[1]
    except (OSError, http.client.HTTPException):
        raise DetailError(503, 'unreachable', '连不上妙手，请检查网络后重试。')


def login_ok(client):
    api = load_ui_api()
    data = parse(post(client, api.SEARCH_PATH, dict(api.ORDER_FORM, pageSize='1')))
    return bool(data) and (data.get('result') == 'success' or 'packageList' in data)


def read_result(client, path, form):
    data = parse(post(client, path, form))
    if data and data.get('result') == 'success':
        return data
    if not login_ok(client):
        raise DetailError(401, 'login_expired', '妙手没有认可登录态；' + SYNC_HINT)
    reason = ' '.join(str(data.get('reason') or '').split())[:200] if data else ''
    raise DetailError(502, 'upstream_fail', reason or '妙手未返回有效结果。')


def find_detail_id(client, source_id):
    page = 1
    seen = set()
    matches = set()
    while True:
        data = read_result(client, LIST_PATH, {
            'sourceItemIdKeyword': source_id, 'pageNo': page, 'pageSize': 100,
        })
        rows = data.get('detailList')
        if not isinstance(rows, list) or not str(data.get('total', '')).isdigit():
            raise DetailError(502, 'upstream_fail', '妙手采集箱列表格式异常。')
        previous = len(seen)
        for row in rows:
            actual_id = str(row.get('collectBoxDetailId') or '')
            if not (actual_id.isascii() and actual_id.isdigit() and len(actual_id) <= MAX_ID_LEN):
                raise DetailError(502, 'upstream_fail', '妙手采集箱列表缺少有效的采集箱 ID。')
            seen.add(actual_id)
            if str(row.get('sourceItemId')) == source_id:
                matches.add(actual_id)
        if len(seen) >= int(data['total']):
            break
        if len(seen) == previous:
            raise DetailError(502, 'upstream_fail', '采集箱分页发生变化，请重试。')
        page += 1
    if len(matches) > 1:
        raise DetailError(409, 'ambiguous_id', '这个 TikTok 商品匹配多条采集记录，请输入其中一条采集箱 ID。')
    if not matches:
        raise DetailError(404, 'not_found', 'TikTok 采集箱里没有找到这个商品号。')
    return matches.pop()


def image_url(urls):
    for url in urls:
        if isinstance(url, str) and url.startswith(('https://', 'http://')):
            if urlsplit(url).hostname:
                return url
    return None


def get_skus(info):
    choices = {}
    for order, prop in enumerate(info.get('skuPropertyList') or []):
        for value in prop.get('attrValueList') or []:
            name = str(value.get('attrValue') or '').strip()
            if name and value.get('attrValueId') is not None:
                choices[str(value['attrValueId'])] = (order, name, image_url(
                    [value.get('imgUrl'), *(value.get('imgUrls') or [])]))
    result = []
    for key, sku in (info.get('skuMap') or {}).items():
        if str(sku.get('isDelete')).lower() in ('1', 'true'):
            continue
        ids = [keypart for keypart in key.split(';') if keypart]
        if not ids or any(attr not in choices for attr in ids):
            continue
        values = sorted((choices[attr] for attr in ids), key=lambda choice: choice[0])
        entry = {'name': ' / '.join(value[1] for value in values)}
        image = image_url([sku.get('imgUrl'), *(value[2] for value in values)])
        if image:
            entry['image'] = image
        result.append(entry)
    return result


def get_detail(detail_id, client=None):
    detail_id = (detail_id or '').strip()
    if not (detail_id.isascii() and detail_id.isdigit() and (len(detail_id) <= MAX_ID_LEN or len(detail_id) == 19)):
        raise DetailError(400, 'bad_id', '请输入妙手采集箱 ID 或 19 位 TikTok 商品号。')
    own = client is None
    if own:
        client = make_client()
    try:
        if len(detail_id) == 19:
            detail_id = find_detail_id(client, detail_id)
        info = read_result(client, DETAIL_PATH, {'detailId': detail_id}).get('shopCollectItemInfo')
        if not isinstance(info, dict):
            raise DetailError(502, 'upstream_fail', '妙手未返回商品详情。')
        return {
            'ok': True,
            'detailId': detail_id,
            'title': info.get('title') or '',
            'images': info.get('imgUrls') or [],
            'description': info.get('notes') or '',
            'attrs': info.get('sourceAttrs') or {},
            'skus': get_skus(info),
        }
    finally:
        if own:
            client.close()
