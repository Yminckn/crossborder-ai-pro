"""从当前账号的 TikTok 店铺在售商品或采集箱读取图文素材。"""
from collect_detail import DetailError, get_detail, image_url, make_client, read_result


SHOP_LIST_PATH = '/api/platform/tiktok/item/item/searchItemList'
SHOP_DETAIL_PATH = '/api/platform/tiktok/item/item/getItemDetail'


def visible_shop_ids(client):
    shops = set()
    page = 1
    while True:
        data = read_result(client, '/api/auth/shop/getShopList', {
            'platform': 'tiktok', 'pageNo': page, 'pageSize': 100,
            'includeShopeeGlobal': 0, 'excludeShopeeCnscShop': 0})
        rows = data.get('shopList')
        if not isinstance(rows, list) or not str(data.get('total', '')).isdigit():
            raise DetailError(502, 'upstream_fail', '妙手店铺列表格式异常。')
        previous = len(shops)
        for row in rows:
            if not isinstance(row, dict) or row.get('platform') != 'tiktok' or not row.get('shopId'):
                raise DetailError(502, 'upstream_fail', '妙手返回了无效的 TikTok 店铺记录。')
            shops.add(str(row['shopId']))
        if len(shops) >= int(data['total']):
            return sorted(shops)
        if len(shops) == previous:
            raise DetailError(502, 'upstream_fail', '妙手店铺分页发生变化，请重试。')
        page += 1


def format_shop_detail(product_id, row, info):
    attrs = {}
    for attr in info.get('productAttributes') or []:
        values = [v['valueName'] for v in attr.get('attributeValues') or [] if v.get('valueName')]
        if attr.get('attributeName') and values:
            attrs[attr['attributeName']] = values
    skus = []
    for sku in info.get('skus') or []:
        dimensions = sku.get('salesAttributes') or []
        names = [v['valueName'] for v in dimensions if v.get('valueName')]
        name = ' / '.join(names) or str(sku.get('sellerSku') or sku.get('id') or '').strip()
        if name:
            entry = {'name': name}
            photo = image_url([v.get('skuImg') for v in dimensions])
            if photo:
                entry['image'] = photo
            skus.append(entry)
    return {'ok': True, 'source': 'shop', 'detailId': product_id,
            'shopName': (row.get('shopInfo') or {}).get('platformShopName') or '',
            'title': info['productName'], 'description': info.get('description') or '',
            'images': info.get('imgUrls') or [], 'attrs': attrs, 'skus': skus}


def find_shop_product(client, product_id):
    shops = visible_shop_ids(client)
    if not shops:
        return None
    form = {f'shopId[{index}]': shop for index, shop in enumerate(shops)}
    form.update(status='onsale', publishShopStatus='published', platformItemId=product_id, pageSize=50)
    seen = set()
    matches = {}
    page = 1
    while True:
        result = read_result(client, SHOP_LIST_PATH, {**form, 'pageNo': page})
        rows = result.get('itemList')
        if not isinstance(rows, list) or not str(result.get('total', '')).isdigit():
            raise DetailError(502, 'upstream_fail', '妙手在售商品列表格式异常。')
        previous = len(seen)
        for row in rows:
            if not isinstance(row, dict) or not row.get('platformItemId') or not row.get('shopId'):
                raise DetailError(502, 'upstream_fail', '妙手在售商品列表缺少商品号或店铺编号。')
            key = (str(row['platformItemId']), str(row['shopId']))
            seen.add(key)
            if key[0] == product_id and key[1] in shops and row.get('status') == 'onsale':
                matches[key[1]] = row
        if len(seen) >= int(result['total']):
            break
        if len(seen) == previous:
            raise DetailError(502, 'upstream_fail', '在售商品分页发生变化，请重试。')
        page += 1
    if not matches:
        return None
    if len(matches) != 1:
        raise DetailError(409, 'ambiguous_id', '多个店铺返回相同的在售商品号，请核对店铺记录。')
    shop_id, row = matches.popitem()
    data = read_result(client, SHOP_DETAIL_PATH, {'shopId': shop_id, 'platformItemId': product_id})
    info = data.get('itemDetail')
    if (not isinstance(info, dict) or str(info.get('platformItemId')) != product_id
            or str(info.get('shopId')) != shop_id or not info.get('productName')):
        raise DetailError(502, 'upstream_fail', '妙手在售详情缺少商品资料或与所查商品不符。')
    return format_shop_detail(product_id, row, info)


def get_product(product_id, client=None):
    product_id = (product_id or '').strip()
    if len(product_id) != 19 or not (product_id.isascii() and product_id.isdigit()):
        return {**get_detail(product_id, client), 'source': 'collect'}

    own = client is None
    if own:
        client = make_client()
    try:
        shop = find_shop_product(client, product_id)
        if shop is not None:
            return shop
        try:
            return {**get_detail(product_id, client), 'source': 'collect'}
        except DetailError as exc:
            if exc.code != 'not_found':
                raise
            raise DetailError(404, 'not_found', '店铺在售商品和 TikTok 采集箱中均未找到这个商品号。') from exc
    finally:
        if own:
            client.close()
