"""Flash-sale workbooks, per-SKU bounds, non-destructive enrollment and remote read-back."""
import re
from collections import defaultdict
from .core import CENT
from .core import need,exact,clean,site,amount,money,integer,encode,digest,write_book
from .shops import connect,shop_info,verify_shops,FLASH,DETAIL
from .orders import first

def workbook(path,unit):
    """Read either a plain table or the SKU sheet embedded below a historical banner."""
    from .core import read_rows
    if path.suffix.lower()!='.xlsx':return read_rows(path)
    try:import openpyxl
    except ImportError:raise ValueError('Excel 导入需要 openpyxl') from None
    wb=openpyxl.load_workbook(path,read_only=True,data_only=False,keep_links=False)
    try:
        for sheet in wb.worksheets:
            sheet.reset_dimensions()
            it=iter(sheet.rows)
            for i,cs in enumerate(it):
                if i>=25:break
                labels=[str(c.value or '').strip() for c in cs]
                if not ({'平台SKU ID','skuId','platformSkuId'}&set(labels)):continue
                need(len(set(labels))==len(labels) and all(labels),'秒杀明细列名重复或为空')
                items=[]
                for row in it:
                    if all(c.value is None for c in row):continue
                    need(not any(c.data_type=='f' for c in row),'秒杀明细请使用已核实的数值')
                    record={k:c.value for k,c in zip(labels,row)}
                    for k,v in record.items():
                        if k in ('平台产品ID','平台SKU ID','skuId','productId','platformSkuId','platformItemId'):
                            need(isinstance(v,str),'请按文本保存原始平台编号，切勿用已舍入的数字')
                    items.append(record)
                return items
        raise ValueError('没找到含平台 SKU 编号的工作表')
    finally:wb.close()

def prepare(rows,market,limits=None,defaults=None):
    need(rows,'缺少秒杀明细')
    currency='USD' if market=='us' else 'EUR'
    seen=set()
    results=[]
    for row in rows:
        pid=exact(first(row,'productId','platformItemId','平台产品ID'),'商品号')
        sid=exact(first(row,'skuId','platformSkuId','平台SKU ID'),'SKU 编号')
        need(sid not in seen,'重复的 SKU 编号 '+sid)
        seen.add(sid)
        extra=(limits or {}).get(sid,{})
        need('productId' not in extra or extra['productId']==pid,'限价表的商品号与活动商品不匹配')
        r={**(defaults or {}),**{k:v for k,v in row.items() if v not in (None,'')},**extra}
        need(r.get('currency',currency)==currency and site(r.get('market',market))==market,'活动与价格清单币种或站点不一致')
        desired=first(r,'price','promotionPrice','秒杀价（'+currency+'）','表格秒杀价（'+currency+'）','目标价')
        reason=[]
        if first(r,'参与状态') in ['未参与','未加入','否']:reason.append('原表未参与，请单独核价')
        price=amount(desired,'目标价',0.01) if desired not in ('',None) else None
        if price is None:reason.append('缺目标价')
        floor=first(r,'floor','底价')
        if floor is None:reason.append('缺含税费和利润的底价')
        else:floor=amount(floor,'底价',0.01)
        bounds={}
        for name,k in [('cap','平台上限'),('lowest30','近30天低价'),('regular','常规成交价')]:
            v=first(r,name,k)
            if v is not None:bounds[name]=amount(v,k,0.01)
        if not bounds:reason.append('缺平台或历史价格依据')
        limit=min(bounds.values()) if bounds else price
        target=min(price,limit) if price and limit else price
        if target and floor and target<floor:reason.append('低于底价')
        if target and price!=target and r.get('acceptCap') is not True:reason.append('降价需明确接受')
        if not str(r.get('evidence') or '').strip():reason.append('缺核价凭据')
        results.append({'productId':pid,'skuId':sid,'name':str(first(r,'name','skuSubName','规格名称') or '')[:180],
                        'currency':currency,'requested':money(price) if price else None,
                        'lowest30':money(bounds['lowest30']) if 'lowest30' in bounds else None,
                        'cap':money(limit) if bounds else None,'floor':money(floor) if floor else None,
                        'suggested':money(target) if target else None,
                        'price':money(target) if target and not reason else None,'ready':not reason,'reason':'、'.join(reason)})
    need(not set(limits or {})-seen,'限价表包含本次以外的 SKU，请核对选取范围')
    return results

def get_campaign(erp,ident,name,region,live):
    data=erp.ui_call(FLASH+'getPromotionInfo',ident)['promotion']
    need(all(str(data.get(k))==v for k,v in ident.items()) and data['title']==name,'活动所属店铺、活动号或名称改变')
    need(str(data.get('productType'))=='2','当前只支持按 SKU 定价的秒杀活动')
    need(data.get('currency')==('USD' if region=='us' else 'EUR'),'活动结算币种不符')
    if live:need(str(data['status'])=='2','活动未处于已验证可报名状态')
    return data

def campaign_rows(erp,ident,product=None):
    rows=[]
    cursor='0'
    known=set()
    total=None
    for _ in range(500):
        query={**ident,'cursor':cursor,'limit':'100'}
        if product:query['platformItemIdKeyword']=product
        data=erp.ui_call(FLASH+'getPromotionItemList',query)
        items=data.get('promotionItemList')
        n=integer(data.get('total'),'秒杀总数')
        if total is None:total=n
        need(n==total and isinstance(items,list),'秒杀列表页数发生变化')
        for r in items:
            pid=exact(str(r['platformItemId']),'平台产品号')
            need(pid not in known and (not product or product==pid),'秒杀列表返回其他商品或重复页')
            need(all(str(r.get(k))==v for k,v in ident.items()),'秒杀店铺或活动身份不符')
            rows.append(r)
            known.add(pid)
        if len(rows)==total:return rows
        nxt=str(data.get('cursor') or '')
        need(not product and items and nxt and nxt!=cursor,'秒杀翻页未完成，请缩小范围或从后台导出 SKU 价格表')
        cursor=nxt
    raise ValueError('秒杀记录过多，请缩小范围')

def selected(rows):
    data={}
    for r in rows:
        need(r.get('status')=='effective','活动中含非生效记录，请先核对')
        for v in r['skuList']:
            if str(v.get('isSelect')).lower() not in ('1','true'):continue
            sid=exact(str(v['platformSkuId']))
            need(sid not in data,'已生效 SKU 重复')
            data[sid]={'platformSkuId':sid,'promotionPrice':money(amount(v['promotionPrice'],'现价',0.01)),
                       **{k:v.get(k,'') for k in ('numLimit','userLimit','skuSubName')}}
    return data

def selected_prices(d):
    return {k:v['promotionPrice'] for k,v in d.items()}

def reconcile(erp,ident,pid,wanted):
    rows=campaign_rows(erp,ident,pid)
    if any(r.get('status')!='effective' for r in rows):return {'state':'待核实','verified':False}
    actual=selected_prices(selected(rows))
    okay=bool(wanted) and actual==wanted
    return {'state':'逐个 SKU 核价通过' if okay else '价格或规格未核实','verified':okay,'prices':actual}

def enroll(ctx,erp,ident,pid,items,pre,expected,probe=None):
    identity=[ident['shopId'],ident['platformPromotionId'],pid]
    current=selected(campaign_rows(erp,ident,pid))
    if selected_prices(current)==expected:
        return {'productId':pid,'state':'已生效，无需重交','verified':True,'prices':expected}
    need(current==pre,'秒杀基线出现变动，请重新核价')
    info=erp.ui_call(DETAIL,{'shopId':ident['shopId'],'platformItemId':pid})['itemDetail']
    need(str(info['platformItemId'])==pid and str(info['shopId'])==ident['shopId'] and str(info['productStatus'])=='4',
         '商品不在目标店铺正常在售范围内')
    available={str(first(x,'platformSkuId','skuId','id')) for x in info['skus']}
    need(set(expected)<=available,'SKU 与最新在售详情不符')
    merged=dict(current)
    for r in items:
        sid=r['skuId']
        if sid not in merged:
            merged[sid]={'platformSkuId':sid,'promotionPrice':r['price'],'numLimit':'','userLimit':'','skuSubName':r['name']}
        else:
            need(merged[sid]['promotionPrice']==r['price'],'本入口不覆盖已生效 SKU 的活动价格')
    need(selected_prices(merged)==expected,'提交价格与核准单不同')
    payload={**ident,'productList':encode([{'shopId':ident['shopId'],'platformItemId':pid,'promotionPrice':'',
                    'numLimit':'','userLimit':'','skuList':list(merged.values())}])}
    def send():
        result=erp.ui_call(FLASH+'addOrUpdatePromotionDiscountProducts',payload,write=True)
        errors=result.get('errorProductList') or []
        ids=[str(x) for x in result.get('successProductIdList') or []]
        need(set(ids)<={pid} and all(str(e.get('platformItemId'))==pid for e in errors),'秒杀回执指向其他商品')
        check=reconcile(erp,ident,pid,expected)
        reasons=[str(x.get('reason') or '') for x in errors]
        codes=[str((e.get('result') or {}).get('code','')) for e in errors]
        sku_ids=set(re.findall(r'(?<!\d)\d{19}(?!\d)',reasons[0])) if len(reasons)==1 else set()
        rejected=(not ids and codes==['17029034'] and len(sku_ids)==1 and sku_ids<=set(expected)-set(pre)
                  and check.get('prices')==selected_prices(pre) and selected(campaign_rows(erp,ident,pid))==pre)
        return {'ack':pid in ids and not errors,'codes':codes,'reasons':[r[:220] for r in reasons],
                'explicitPriceRejection':rejected,'rejectedSKU':next(iter(sku_ids)) if rejected else None,**check}
    # A later supplement is possible only when the previously effective set has changed.
    key=identity+[digest(pre)]
    if probe:
        previous=ctx.receipt('flash',key)
        if previous:
            ack=previous.get('result') or {}
            need(ack.get('explicitPriceRejection') is True and ack.get('rejectedSKU')==probe[0],'上次报名未明确拒绝该规格的价格，请回查')
        key+=probe
    ack=ctx.once('flash',key,payload,send,guard=identity)
    if ack.get('verified') and selected_prices(selected(campaign_rows(erp,ident,pid)))!=expected:
        return {'productId':pid,**ack,'verified':False,'state':'已记录成功但当前状态改变，请先回查'}
    return {'productId':pid,**ack}

def ladder(items,checks,attempts):
    """Cent-by-cent only. A lower offer is never tested after acceptance or an ambiguous response."""
    steps={}
    for pid,rows in items.items():
        current=checks[pid]['current']
        targets=[r for r in rows if r['skuId'] not in current]
        need(len(targets)<=1,'同一商品一次只补一个受限规格，避免无法归因的部分成功')
        if targets:
            r=targets[0]
            start=amount(r['price'],'补报上限',.01)
            floor=amount(r['floor'],'逐分止损价',.01)
            steps[pid]={'skuId':r['skuId'],'prices':[money(start-i*CENT) for i in range(attempts) if start-i*CENT>=floor]}
    need(steps and sum(len(x['prices']) for x in steps.values())<=100,'没有待补规格或单批试价次数超过 100')
    return steps

def supplement(ctx,erp,ident,name,region,items,checks,steps):
    results=[]
    for pid,x in steps.items():
        sid=x['skuId']
        pre=checks[pid]['current']
        trace=[]
        result={}
        for price in x['prices']:
            get_campaign(erp,ident,name,region,True)
            revised=[dict(r,price=price) if r['skuId']==sid else r for r in items[pid]]
            expected={**checks[pid]['expected'],sid:price}
            result=enroll(ctx,erp,ident,pid,revised,pre,expected,probe=[sid,price])
            trace.append({'price':price,'verified':result['verified'],'code':result.get('codes',[])})
            if result['verified']:break
            # Only a specific rejection of THIS SKU and an unchanged, freshly read baseline allow a lower offer.
            reasons=result.get('reasons') or []
            if not result.get('explicitPriceRejection') or result.get('ack') is not False or result.get('codes')!=['17029034'] or len(reasons)!=1:break
            ids=set(re.findall(r'(?<!\d)\d{19}(?!\d)',reasons[0]))
            if ids!={sid} or result.get('prices')!=selected_prices(pre):break
            if selected(campaign_rows(erp,ident,pid))!=pre:break
        result.update(skuId=sid,attempts=trace,acceptedPrice=trace[-1]['price'] if result.get('verified') else None)
        results.append(result)
        ctx.export('补报回执',results,True)
        if not result['verified']:break
    return results

def diagnose(rows):
    result=[]
    for r in rows:
        code=str(r.get('code',''))
        reason=str(r.get('reason',''))[:500]
        need(code or reason,'请提供平台返回的错误码或原因')
        hint='请在原活动核对有效期、店铺和商品状态'
        if code=='17029034' or re.search('30天|30 天|30.day|lowest|限价|高于|价格上限',reason,re.I):hint='核对平台限价、近 30 天低价和当前优惠，用最低上限减去成本核算利润'
        elif re.search('库存|inventory|stock',reason,re.I):hint='核实在售规格、仓库可售量与活动库存'
        elif re.search('商品状态|下架|deleted|unavailable|sku.*(不存在|失效)',reason,re.I):hint='核对商品号和 SKU 号是否仍在本店正常在售'
        elif re.search('冲突|重叠|overlap|conflict',reason,re.I):hint='检查重叠的秒杀与单品折扣，不会自动退出原活动'
        result.append({'productId':r.get('productId'),'skuId':r.get('skuId'),'type':r.get('type','秒杀'),'code':code,'reason':reason,'next':hint})
    return result

def flash(ctx):
    j=ctx.job
    op=j.get('operation','plan')
    if op=='diagnose':
        need(not ctx.approval and not ctx.online,'活动诊断使用导入文件')
        findings=diagnose(ctx.rows('rows'))
        ctx.export('活动异常诊断',findings,True)
        return {'findings':findings,'state':'已按平台错误记录给出排查建议'}
    need(op in ('plan','enroll','supplement','check','export'),'只支持核价、报名、补报、回读、导出或诊断')
    region=site(j['market'])
    ident={'shopId':exact(j['shopId']),'platformPromotionId':exact(j['promotionId'])}
    name=clean(j['title'],'秒杀名称')
    if op=='export':
        need(ctx.online and not ctx.approval,'导出请只使用 --online')
        with connect(ctx) as erp:
            verify_shops(erp,[shop_info(ctx.config,ident['shopId'],region)])
            get_campaign(erp,ident,name,region,False)
            rows=campaign_rows(erp,ident)
        data=[{'productId':str(r['platformItemId']),'skuId':str(s['platformSkuId']),'name':s.get('skuSubName'),
               'price':s.get('promotionPrice'),'currency':r.get('currency'),'参与状态':'已参与' if str(s.get('isSelect')).lower() in ('1','true') else '未参与',
               'state':r.get('status'),'title':r.get('title')} for r in rows for s in r.get('skuList',[])]
        ctx.export('历史秒杀价格',data,True)
        return {'products':len(rows),'skus':len(data)}
    source=j['rows']
    data=workbook(ctx.path(source),region) if isinstance(source,str) else ctx.rows('rows')
    limits={}
    if 'limits' in j:
        for r in ctx.rows('limits'):
            sid=exact(r['skuId'])
            need(sid not in limits,'相同 SKU 有多条价格限制')
            limits[sid]=r
    planned=prepare(data,region,limits,j.get('defaults'))
    ctx.export('秒杀核价',planned,True)
    groups=defaultdict(list)
    for r in planned:groups[r['productId']].append(r)
    report={'items':planned,'ready':sum(x['ready'] for x in planned),'blocked':sum(not x['ready'] for x in planned)}
    if op=='plan':
        need(not ctx.approval,'纯核价不执行报名')
        return report
    need(ctx.online,'核对线上活动请指定 --online')
    need(op in ('enroll','supplement') or not ctx.approval,'只读回查不接受提交参数')
    with connect(ctx) as erp:
        shop=shop_info(ctx.config,j['shopId'],region)
        verify_shops(erp,[shop])
        get_campaign(erp,ident,name,region,op in ('enroll','supplement'))
        checks={}
        for pid,items in groups.items():
            pre=selected(campaign_rows(erp,ident,pid))
            expected={r['skuId']:r['price'] for r in items}
            conflict=any(sid in expected and expected[sid]!=r['promotionPrice'] for sid,r in pre.items())
            checks[pid]={'current':pre,'expected':{**selected_prices(pre),**expected},
                         'matches':not conflict and set(expected).issubset(pre),'conflict':conflict}
        report['checks']=checks
        if op=='check':return report
        need(not report['blocked'] and not any(r['conflict'] for r in checks.values()),
            '含低于底价、依据不足或已生效价格冲突的 SKU，整批未提交。请查看秒杀核价表')
        if op=='supplement':
            need(j.get('acceptStepDown') is True,'需明确核准逐分补报，含平台价格变更')
            report['steps']=ladder(groups,checks,integer(j['maxAttempts'],'每个商品最多尝试次数',1,10))
            if ctx.authorize('允许秒杀报名',{'shop':shop,'ident':ident,'checks':checks,'planned':planned,'steps':report['steps']}):
                report['results']=supplement(ctx,erp,ident,name,region,groups,checks,report['steps'])
            return report
        if ctx.authorize('允许秒杀报名',{'shop':shop,'ident':ident,'checks':checks,'planned':planned}):
            report['results']=[]
            for pid,items in groups.items():
                c=checks[pid]
                get_campaign(erp,ident,name,region,True)
                item=enroll(ctx,erp,ident,pid,items,c['current'],c['expected'])
                report['results'].append(item)
                ctx.export('报名回执',report['results'])
                if not item['verified']:break
    return report
