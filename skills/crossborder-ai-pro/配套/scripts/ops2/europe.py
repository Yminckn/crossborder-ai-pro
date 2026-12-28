"""Merge vendor SKUs into one verified parent, then prepare each market independently."""
import copy,html,json,re,unicodedata
from collections import defaultdict
from .core import need,site,EU,exact,amount,integer,number,money,digest,dump,clean,https,now,write_table
from .shops import connect,pages,shop_info,verify_shops,BOX,COMMON,DETAIL
from .discovery import source_id

DIMS=('weight','packageLength','packageWidth','packageHeight')

def name_key(s):
    return ' '.join(unicodedata.normalize('NFKC',s).casefold().split())

def object_value(r,k):
    obj=r[k]
    if isinstance(obj,str):obj=json.loads(obj)
    need(isinstance(obj,dict) and obj,k+' 应为非空对象')
    return obj

def offer(r):
    src,i,url=source_id(r['url'])
    need(src=='1688','欧盟合款需逐条提供 1688 货源链接')
    return i,url

def make_plan(ctx):
    j=ctx.job
    markets=[site(t['market']) for t in j['sites']]
    need(markets and set(markets)<=set(EU) and len(markets)==len(set(markets)),'欧洲目标站点不可重复')
    need(len(set(exact(t['shopId']) for t in j['sites']))==len(markets),'每站需对应独立的妙手店铺身份')
    parent=clean(j['parent'],'合款货号',72)
    links={}
    seen=set()
    matrix={}
    feed=[]
    rows=ctx.rows('variants')
    need(1<=len(rows)<=500,'每个合款允许 1 到 500 个来源 SKU')
    schema=None
    source_ids=set()
    detail_ids={}
    for index,r in enumerate(rows):
        oid,url=offer(r)
        links[oid]=url
        sk=clean(r.get('sku'),'本店 SKU',72)
        source=clean(r.get('sourceSkuId'),'1688 SKU 编号',64)
        need((oid,source) not in seen and sk.casefold() not in seen,'重复的来源规格或本店 SKU 编号')
        seen.update([(oid,source),sk.casefold()])
        need(source not in source_ids,'两条货源有相同的来源 SKU 编号，无法在平台唯一识别')
        source_ids.add(source)
        detail=str(r.get('detailId') or '')
        need(detail_ids.setdefault(oid,detail)==detail and (not detail or
             all(i==oid or code!=detail for i,code in detail_ids.items())),'采集箱记录与来源未能一一对应')
        source_attrs={}
        mapping=''
        if r.get('sourceAttributes'):
            source_attrs={clean(k,'来源属性',60):clean(v,'来源属性值',90) for k,v in object_value(r,'sourceAttributes').items()}
            mapping=clean(r.get('attributeEvidence'),'跨语言规格映射依据',500)
        attrs={clean(k,'属性',60):clean(v,'属性值',90) for k,v in object_value(r,'attributes').items()}
        need(len(attrs)<=3 and len(set(map(name_key,attrs)))==len(attrs),'同一款需要明确的属性名')
        if schema is None:schema=list(attrs)
        need(set(attrs)==set(schema),'多条货源的规格维度需一致，请先统一颜色、尺码等属性名称')
        key=tuple(name_key(attrs[k]) for k in schema)
        need(key not in matrix,'合款后会产生重复颜色或尺码组合，请先决定唯一货源')
        matrix[key]=sk
        qty=integer(r['stock'],'总库存',1)
        stock=object_value(r,'allocation') if r.get('allocation') else {m:r.get(m+'Stock') for m in markets}
        need(set(stock)==set(markets),'每站都要填写库存分配')
        stock={m:integer(stock[m],m+' 库存',1) for m in markets}
        need(sum(stock.values())<=qty,'四站分配超过实际库存 '+sk)
        cost=amount(r['costEUR'],'含运费和税费的成本',0.01)
        floor=amount(j['minProfitEUR'],'最低利润')
        size={k:str(number(r[k],k,0.0001,1000000)) for k in DIMS}
        for m in markets:
            value=r.get(m+'PriceEUR') or r.get('priceEUR')
            price=amount(value,'站点含税价',0.01)
            need(price-cost>=floor,'低于利润底线 '+m+' / '+sk)
            feed.append({'market':m,'parent':parent,'sku':sk,'offerId':oid,'url':url,'sourceSkuId':source,
                'detailId':detail,'sourceAttributes':source_attrs,'attributeEvidence':mapping,'attributes':{k:attrs[k] for k in schema},
                'stock':stock[m],'priceEUR':money(price),'marginEUR':money(price-cost),
                'evidence':clean(r.get('evidence'),'货源与库存依据',600),**size})
    need(len(links)<=50,'一次最多合并 50 个货源链接')
    if j.get('masterOfferId'):need(j['masterOfferId'] in links,'主货源不在明细中')
    lead=j.get('masterOfferId') or next(iter(links))
    plans=[]
    for r in j['sites']:
        m=site(r['market'])
        title=clean(r.get('title'),'本站标题',200)
        desc=clean(r.get('description'),'本站商品说明',4000)
        need(not any(t in title+desc for t in ('<script','javascript:','\x00')),'请用纯文本商品介绍')
        plans.append({'market':m,'shopId':r['shopId'],'title':title,'description':'<p>'+html.escape(desc).replace('\n','</p><p>')+'</p>',
                      'warehouseId':exact(r['warehouseId'],'发货仓库号'),'masterOfferId':lead,
                      'variants':[v for v in feed if v['market']==m]})
    sync=[{'key':v['sku'],'name':parent+' · '+' / '.join(v['attributes'].values())} for v in plans[0]['variants']]
    dump(ctx.out/'07欧盟SKU.json',sync)
    return plans,links

def boxes(erp,oid):
    common=pages(lambda form:erp.ui_call(COMMON,form),
        {'filter[tabPaneName]':'all','filter[sourceItemIdKeyword]':oid},'detailList',lambda r:str(r['commonCollectBoxDetailId']))
    tk=pages(lambda form:erp.ui_call(BOX+'searchCollectBoxDetail',form),
        {'sourceItemIdKeyword':oid},'detailList',lambda r:str(r['collectBoxDetailId']))
    def match(row):
        if str(row.get('sourceItemId'))!=oid:return False
        url=row.get('sourceItemUrl') or ''
        if url:
            kind,num,_=source_id(url)
            need(kind=='1688' and num==oid,'货源编号与采集记录的原始链接不符')
        else:
            need(str(row.get('source')).lower() in ('1688','ali1688','alibaba','alibaba1688'),'采集记录没有足够的 1688 来源证据')
        return True
    a,b=[r for r in common if match(r)],[r for r in tk if match(r)]
    need(len(a)<=1 and len(b)<=1,'采集箱有多条同号记录，请先核对')
    return a[0] if a else {},b[0] if b else {}

def box_state(common,tk):
    return {'commonId':str(common.get('commonCollectBoxDetailId') or ''),'commonStatus':common.get('status'),
            'detailId':str(tk.get('collectBoxDetailId') or ''),'status':tk.get('status'),
            'claimedShops':sorted(str(r['shopId']) for r in tk.get('collectBoxDetailShopList') or [])}

def collect(ctx,erp,links,plans):
    op=ctx.job['operation']
    state={oid:box_state(*boxes(erp,oid)) for oid in links}
    lead=plans[0]['masterOfferId']
    pending=[]
    for oid,x in state.items():
        if op=='fetch' and not (x['commonId'] or x['detailId']):pending.append(oid)
        if op=='transfer' and not x['detailId']:
            need(x['commonId'] and x['commonStatus']=='success','货源尚未进入公共采集箱')
            pending.append(oid)
        if op=='claim':
            need(x['detailId'] and x['status']=='success','请等所有来源完成采集再认领主款')
    if op=='claim':pending=[p['shopId'] for p in plans if p['shopId'] not in state[lead]['claimedShops']]
    output={'before':state,'step':op,'pending':pending}
    if op=='inspect' or not pending:return output
    if ctx.authorize('允许采集到妙手',output):
        for item in pending:
            is_claim=op=='claim'
            oid=lead if is_claim else item
            current=box_state(*boxes(erp,oid))
            if is_claim:
                need(current['detailId']==state[lead]['detailId'] and item not in current['claimedShops'],'主款草稿或认领店铺已变化')
            else:need(state[oid]==current,'采集箱内容已变化，请重新核对')
            if op=='fetch':
                action='fetch_item'
                form={'collectLinks':[links[oid]]}
            elif op=='transfer':
                action='claimed'
                form={'detailSerialNumberPlatformList':[{'detailId':int(exact(current['commonId'])),'platform':'tiktok','serialNumber':0}]}
            else:
                action='collect_box/claim_to_shop'
                form={'detailIds':[int(exact(current['detailId']))],'shopIds':[int(item)]}
            def send():
                erp.official(action,form,write=True,common=not is_claim)
                return {'state':'已受理，待回查','at':now()}
            ctx.once('eu-'+op,[oid,item],form,send)
        output['after']={oid:box_state(*boxes(erp,oid)) for oid in links}
        output['state']='请求已返回，按最新采集箱记录核对，未上架'
    return output

def sources(erp,plans,links):
    result={}
    for oid in links:
        common,row=boxes(erp,oid)
        need(row.get('status')=='success' and common.get('status')=='success','请先核实每条货源的采集与认领结果')
        detail=exact(str(row['collectBoxDetailId']))
        original=erp.ui_call(BOX+'getCollectItemInfo',{'detailId':detail})['shopCollectItemInfo']
        need(str(original['sourceItemId'])==oid and str(original.get('detailId',detail))==detail,'采集箱原始货源详情不符')
        result[oid]=(row,original)
    return result

def draft(erp,shop,detail,lead):
    identity={'shopId':int(shop),'detailId':int(detail)}
    data=erp.official('collect_box/get_shop_collect_item_info',identity)
    info=data['shopCollectItemInfo']
    rev=clean(data['ossMd5'],'草稿版本')
    need(str(info['shopId'])==shop and str(info['detailId'])==detail,'草稿目标店铺或编号不同')
    ui=erp.ui_call(BOX+'getCollectItemInfo',identity)
    need(ui['ossMd5']==rev and str(ui['shopCollectItemInfo']['sourceItemId'])==lead,'界面与 API 的草稿版本或来源不一致')
    return info,rev

def get_sku(info,sku):
    rows=[(k,v) for k,v in info['skuMap'].items()
          if str(v.get('sourceSkuId') or v.get('platformSkuId') or '')==sku and str(v.get('isDelete',0)).lower() not in ('1','true')]
    need(len(rows)==1,'来源 SKU 不存在或有歧义 '+sku)
    return rows[0]

def assets_for(ctx,site_spec,plan):
    need(all(site_spec.get(k) is True for k in ('checkedBrand','checkedImages','checkedCompliance','checkedDuplicate')),
         '请在目标店铺复核品牌、图片使用权、产品合规材料及同款查重')
    evidence=clean(site_spec.get('reviewRef'),'审核依据',400)
    ids=site_spec.get('compliance')
    need(isinstance(ids,dict) and ids,'请列出本店真实合规字段及核对值')
    for field,value in ids.items():
        need(re.fullmatch('[a-zA-Z][a-zA-Z0-9_]{1,80}',field) and value not in (None,'',False,'0',[],{}),'合规核对字段缺失')
    return evidence

def attr_index(info):
    out={}
    for p in info['skuPropertyList']:
        key=name_key(p['attrName'])
        for v in p['attrValueList']:
            i=str(v['attrValueId'])
            need(i not in out,'原草稿属性值编号重复')
            out[i]=(key,v)
    return out

def attr_values(info,key):
    index=attr_index(info)
    entries=[index[v] for v in key.split(';') if v]
    need(entries and len(dict(entries))==len(entries)==len(info['skuPropertyList']),'来源 SKU 属性缺漏或重复')
    return dict(entries)

def market_verify(info,plan,spec):
    need(str(info['site']).lower()==plan['market'] and str(info['shopId'])==plan['shopId'],'草稿国家或店铺不匹配')
    currency=info.get('currency') or spec.get('verifiedCurrency')
    need(currency=='EUR','草稿缺少欧元币种依据，请核对本站币种并填写 verifiedCurrency')
    if not info.get('currency'):clean(spec.get('currencyEvidence'),'欧元币种核对依据',400)
    need(str(info.get('cid','')).isdigit() and int(info['cid'])>0,'先在店铺草稿核实类目')
    need(str(info.get('brandId',''))==str(spec['brandId']),'草稿品牌编号与核实值不符')
    for field,value in spec['compliance'].items():
        need(field in info and info[field]==value,'目标店铺草稿合规字段不符 '+field)
    warehouses={str(x) for x in (info.get('shopIdAndDefaultWarehouseIdsMap') or {}).get(plan['shopId'],[])}
    if info.get('warehouseId'):warehouses.add(str(info['warehouseId']))
    need(plan['warehouseId'] in warehouses,'目标仓库没有绑定至该店铺')
    need(info.get('imgUrls'),'先核对草稿商品图')

def merge(info,plan,spec,by_offer):
    """Use real input attribute IDs or explicit mappings. Never manufacture attribute/brand IDs."""
    market_verify(info,plan,spec)
    target=copy.deepcopy(info)
    shop=plan['shopId']
    props=target['skuPropertyList']
    names=[name_key(p['attrName']) for p in props]
    need(len(set(names))==len(names) and props,'目标规格名重复，或草稿只有单规格，请先设置规格维度')
    choice={name_key(k):v for k,v in (spec.get('valueIds') or {}).items()}
    available=attr_index(target)
    for p in props:p['attrValueList']=[]
    new_map={}
    existing={str(v.get('sourceSkuId')) for v in info['skuMap'].values() if str(v.get('isDelete',0)).lower() not in ('1','true')}
    keep={v['sourceSkuId'] for v in plan['variants']}
    need(existing<=keep,'原草稿含计划外的 SKU，请单独准备合款草稿，避免覆盖其他规格')
    key_examples=list(info['skuMap'])
    need(key_examples and all(k.lstrip(';') for k in key_examples),'目标草稿缺少可用的规格键')
    prefix=';' if key_examples[0].startswith(';') else ''
    suffix=';' if key_examples[0].endswith(';') else ''
    packages=set()
    used={}
    inputs={}
    for r in plan['variants']:
        link_row,src=by_offer[r['offerId']]
        need(str(link_row['collectBoxDetailId'])==exact(r['detailId'],'采集箱号'),'货源的采集箱号已经变化')
        rawkey,raw=get_sku(src,r['sourceSkuId'])
        rawattrs=attr_values(src,rawkey)
        if raw.get('sourceItemId') is not None:
            need(str(raw['sourceItemId'])==r['offerId'],'来源 SKU 的货源商品编号不符')
        expected_attrs=r.get('sourceAttributes') or r['attributes']
        normalized={name_key(k):name_key(v) for k,v in expected_attrs.items()}
        need(len(normalized)==len(expected_attrs)==len(names) and
             {k:name_key(v['attrValue']) for k,v in rawattrs.items()}==normalized,
             '来源 SKU 实际属性与计划不符，请核对颜色、尺码和料号')
        if r.get('sourceAttributes'):clean(r.get('attributeEvidence'),'跨语言规格映射依据',500)
        fields={name_key(k):v for k,v in r['attributes'].items()}
        need(set(names)==set(fields),'属性名需与店铺草稿的全部规格维度一致')
        ids=[]
        for prop,key in zip(props,names):
            label=fields[key]
            explicit=choice.get(key,{}).get(label)
            pool=[(i,v) for i,(k,v) in available.items() if k==key and name_key(v['attrValue'])==name_key(label)]
            if explicit is not None:pool=[(i,v) for i,v in pool if i==str(explicit)]
            if pool:
                need(len(pool)==1,'属性值名称重复，需指定唯一的 valueIds')
                attr_id,val=pool[0]
            else:
                val=rawattrs.get(key)
                need(val and name_key(val['attrValue'])==name_key(label),'来源和主草稿没有对应的属性，请先在妙手主草稿建立 '+label)
                attr_id=str(val['attrValueId'])
                need((explicit is None or str(explicit)==attr_id) and attr_id not in available,'来源规格号冲突，请在主草稿建立独立规格并复核')
            need(';' not in attr_id and attr_id,'规格编号无效')
            pair=(key,name_key(label))
            need(used.get(attr_id,pair)==pair,'不同规格复用了同一属性编号')
            used[attr_id]=pair
            if pair in inputs:attr_id=inputs[pair]
            else:
                prop['attrValueList'].append(copy.deepcopy(val))
                inputs[pair]=attr_id
            ids.append(attr_id)
        key=prefix+';'.join(ids)+suffix
        need(key not in new_map,'目标组合重复')
        template=info['skuMap'].get(key,raw)
        if key in info['skuMap']:
            need(str(template.get('sourceSkuId'))==r['sourceSkuId'],'已有规格键对应另一来源，不可覆盖')
            if template.get('sourceItemId'):
                need(str(template['sourceItemId'])==r['offerId'],'已有规格绑定不同的货源链接')
            for f in ('sellerSku','skuOuterId'):
                code=str(template.get(f) or '')
                if code and code!=r['sku']:
                    mapping=spec.get('previousSkuCodes',{})
                    need(mapping.get(r['sku'],{}).get(f)==code,'原商家编码不同，请核实 previousSkuCodes 中原始编码')
        sku=copy.deepcopy(template)
        # Copy only the current shop's stock binding, using the units already configured in the ERP.
        for k in ('platformSkuId','shopId','platformItemId','skuId'):
            if key not in info['skuMap'] and str(sku.get(k) or '') not in ('','0'):
                raise ValueError('来源规格已绑定其他平台对象，请改用空白预发布规格')
        sku.update(sourceSkuId=r['sourceSkuId'],priceIncludeVat=r['priceEUR'],stock=r['stock'],isDelete='0',
                   shopIdToWarehouseIdAndStockMap={shop:{plan['warehouseId']:str(r['stock'])}})
        if 'sourceItemId' in sku:sku['sourceItemId']=r['offerId']
        if 'skuOuterId' in sku:sku['skuOuterId']=r['sku']
        if 'sellerSku' in sku:sku['sellerSku']=r['sku']
        for k in DIMS:sku[k]=r[k]
        packages.add(tuple(r[k] for k in DIMS))
        if raw.get('imgUrl'):
            https(raw['imgUrl'])
            sku['imgUrl']=raw['imgUrl']
        new_map[key]=sku
    if len(packages)==1:target.update(dict(zip(DIMS,next(iter(packages)))))
    else:
        package=spec.get('productPackage') or {}
        clean(package.get('evidence'),'商品级包裹实证',300)
        target.update({k:str(number(package[k],k,0.0001)) for k in DIMS})
    target.update(skuMap=new_map,title=plan['title'],description=plan['description'])
    return target

def project(info):
    # Check critical read-back fields even when the ERP reformats unrelated metadata.
    return {'title':info.get('title'),'description':info.get('description'),'gallery':info.get('imgUrls'),
            'labels':sorted((key,dim,str(v['attrValue'])) for key,(dim,v) in attr_index(info).items()),
            'package':{k:str(number(info[k],k,0.0001).normalize()) for k in DIMS},
            'skus':{k:{'source':str(v['sourceSkuId']),'codes':{s:str(v[s]) for s in ('sourceItemId','skuOuterId','sellerSku') if v.get(s)},'stock':integer(v['stock'],'库存'),
                       'price':money(amount(v['priceIncludeVat'])),'img':v.get('imgUrl'),
                       'package':{x:str(number(v[x],x,0.0001).normalize()) for x in DIMS},
                       'binding':{str(shop):{str(w):str(n) for w,n in stock.items()} for shop,stock in v['shopIdToWarehouseIdAndStockMap'].items()}}
                    for k,v in info['skuMap'].items() if str(v.get('isDelete',0)).lower() not in ('1','true')}}

def history(erp,p,detail):
    oid=p['masterOfferId']
    def call(body):
        return erp.official('move_collect/search_move_collect_list',{**body,'filter':{'sourceItemId':oid}})
    rows=pages(call,{},'moveCollectDetailList',lambda r:str(r['moveCollectTaskDetailId']),limit=20)
    return [{k:str(r.get(k) or '') for k in ('platformItemId','status','moveCollectTaskDetailId','collectBoxDetailId','reason')}
            for r in rows if str(r.get('shopId'))==p['shopId'] and str(r.get('sourceItemId'))==oid]

def verify_result(erp,p,detail):
    hist=history(erp,p,detail)
    out={'market':p['market'],'shopId':p['shopId'],'history':hist,'state':'暂无可核实的在售记录','verified':False}
    published={r['platformItemId'] for r in hist if r['status']=='success' and r['collectBoxDetailId']==detail and r['platformItemId'] not in ('','0')}
    need(len(published)<=1,'多个上架结果，请人工核实')
    if not published:return out
    item=exact(published.pop())
    data=erp.ui_call(DETAIL,{'shopId':p['shopId'],'platformItemId':item})['itemDetail']
    need((str(data['shopId']),str(data['platformItemId']),str(data['site']).lower())==(p['shopId'],item,p['market']),'商品详情与目标站点不一致')
    audit=(data.get('audit') or {}).get('status')
    out.update(productId=item,audit=audit,status=data['productStatus'])
    if audit!='APPROVED' or str(data['productStatus'])!='4':
        out.update(state='平台审核失败' if audit=='FAILED' else '未确认在售')
        return out
    def attrs(m):return tuple(sorted((name_key(k),name_key(v)) for k,v in m.items()))
    expected={attrs(r['attributes']):r['priceEUR'] for r in p['variants']}
    result={}
    for sku in data['skus']:
        pair=attrs({a['name']:a['valueName'] for a in sku['salesAttributes']})
        need(pair not in result and sku['price']['currency']=='EUR','线上规格重复或币种不符')
        result[pair]=money(amount(sku['price']['priceIncludeVat']))
    ok=expected==result
    out.update(verified=ok,state='已核实在售、规格及价格' if ok else '线上规格或售价不符')
    return out

def prepare(erp,p,spec,raw,op):
    master=p['masterOfferId']
    row=raw[master][0]
    detail=exact(str(row['collectBoxDetailId']))
    need(p['shopId'] in {str(r['shopId']) for r in row.get('collectBoxDetailShopList') or []},'尚未在目标站认领主款')
    current,rev=draft(erp,p['shopId'],detail,master)
    assembled=merge(current,p,spec,raw)
    if op=='publish':
        need(project(current)==project(assembled),'待发布草稿与本次方案不一致，请先保存并逐站核实')
    for oid,(source_row,original) in raw.items():
        need(not history(erp,{**p,'masterOfferId':oid},str(source_row['collectBoxDetailId'])),'货源在本店已有发布历史，请先核对原任务，避免重复铺货')
    need(not row.get('hasProcessingPublishTask') and not row.get('hasTimingPublishTask'),'有进行中的发布任务')
    return {'market':p['market'],'shopId':p['shopId'],'detailId':detail,
            'revision':rev,'draftHash':digest(assembled),'variantCount':len(p['variants'])},assembled

def totals(ctx,plans):
    from decimal import Decimal
    by_market,by_variant,by_color={},{},{}
    for plan in plans:
        for v in plan['variants']:
            attributed=v['attributes']
            line=amount(v['marginEUR'])*v['stock']
            v['projectedEUR']=money(line)
            color=next((value for k,value in attributed.items() if name_key(k) in ('color','colour','颜色','色系','颜色分类','farbe','colore','couleur')),None)
            groups=[(by_market,plan['market'],{'market':plan['market'],'shopId':plan['shopId']}),
                    (by_variant,v['sku'],{'sku':v['sku'],'variant':' / '.join(attributed.values())})]
            if color:groups.append((by_color,name_key(color),{'color':color}))
            for bucket,key,fields in groups:
                row=bucket.setdefault(key,dict(fields,stock=0,projectedEUR=Decimal(0)))
                row['stock']+=v['stock']
                row['projectedEUR']+=line
    result={'totalStock':sum(r['stock'] for r in by_market.values()),
            'projectedEUR':money(sum(r['projectedEUR'] for r in by_market.values())),
            'projectionNote':'按各站分配的库存全部售出估算，取决于填入的售价和成本，未计入未填写的支出。'}
    for key,label,group in [('byMarket','各站库存与利润',by_market),('byVariant','各规格库存与利润',by_variant),('byColor','各颜色库存与利润',by_color)]:
        if not group:continue
        result[key]=[dict(row,projectedEUR=money(row['projectedEUR'])) for row in group.values()]
        ctx.export(label,result[key],True)
    return result

def europe(ctx):
    j=ctx.job
    op=j.get('operation','plan')
    need(op in ('plan','inspect','fetch','transfer','claim','save','publish','verify'),'欧盟操作名不正确')
    plans,links=make_plan(ctx)
    out={'products':len(links),'markets':len(plans),'skus':len(plans[0]['variants']),'plans':plans}
    out.update(totals(ctx,plans))
    ctx.export('四站合款与利润',[v for p in plans for v in p['variants']],True)
    if op=='plan':
        need(not ctx.approval,'合款预览没有平台写入')
        return out
    stores=[shop_info(ctx.config,p['shopId'],p['market']) for p in plans]
    with connect(ctx) as erp:
        verify_shops(erp,stores)
        if op in ('fetch','transfer','inspect','claim'):
            return {**out,**collect(ctx,erp,links,plans)}
        if op=='verify':
            need(not ctx.approval,'回查不带写入核对码')
            checks=[]
            for p in plans:
                lead=next(r for r in p['variants'] if r['offerId']==p['masterOfferId'])
                checks.append(verify_result(erp,p,exact(lead['detailId'])))
            ctx.export('四站在售核验',checks,True)
            return {'results':checks,'verified':sum(r['verified'] for r in checks),'total':len(plans)}
        raw=sources(erp,plans,links)
        previews=[]
        for p,spec in zip(plans,j['sites']):
            assets_for(ctx,spec,p)
            info,doc=prepare(erp,p,spec,raw,op)
            previews.append(info)
            dump(ctx.out/(p['market']+'-待核草稿.json'),doc)
        out['preflight']=previews
        switch='允许欧盟草稿' if op=='save' else '允许欧盟发布'
        if not ctx.authorize(switch,{'stores':stores,'preflight':previews}):return out
        receipts=[]
        for p,spec,preview in zip(plans,j['sites'],previews):
            verify_shops(erp,[shop_info(ctx.config,p['shopId'],p['market'])])
            fresh,doc=prepare(erp,p,spec,sources(erp,[p],links),op)
            need(fresh==preview,'草稿版本变更，其余站点停止执行')
            sid=p['shopId']
            detail=fresh['detailId']
            key=[sid,detail]
            if op=='save':
                form={'shopId':int(sid),'detailId':int(detail),'ossMd5':fresh['revision'],'shopCollectItemInfo':doc}
                def save():
                    erp.official('collect_box/save_shop_collect_item_info',form,write=True)
                    latest,revision=draft(erp,sid,detail,p['masterOfferId'])
                    market_verify(latest,p,spec)
                    need(project(doc)==project(latest),'保存回读不一致，请检查原草稿')
                    return {'verified':True,'revision':revision,'state':'草稿已回读','at':now()}
                result=ctx.once('eu-save',key+[fresh['revision']],form,save)
            else:
                form={'shopIds':[int(sid)],'detailIds':[int(detail)]}
                def publish():
                    receipt=erp.official('collect_box/save_move_collect_task',form,write=True)
                    return {'submitted':True,'taskId':str(receipt.get('moveCollectTaskId') or receipt.get('taskId') or ''),
                            'state':'已提交，等待店铺回读','at':now()}
                result=ctx.once('eu-publish',key,{'form':form,'version':fresh},publish)
            receipts.append({'market':p['market'],'shopId':sid,**result})
            ctx.export('四站操作回执',receipts)
        out['receipts']=receipts
    return out
