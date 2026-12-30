"""Shared, narrowly scoped Miaoshou operations. Do not export shop sessions or buyer fields."""
from __future__ import annotations
from contextlib import contextmanager
from datetime import timedelta
import json, os, re, subprocess, sys
import pro
from .core import (need,tag,site,clean,https,exact,now,stamp,integer,number,amount,money,digest,dump,load,filehash)

SHOP_LIST='/api/auth/shop/getShopList'
DETAIL='/api/platform/tiktok/item/item/getItemDetail'
BOX='/api/platform/tiktok/move/collect_box/'
COMMON='/api/move/common_collect_box/searchDetailList'
FLASH='/api/platform/tiktok/item/promotion/flash_sale/'

def shop_info(config,key,market):
    key=exact(key,'妙手店铺号')
    region=site(market)
    stores=list(config.get('店铺清单',[]))
    if config.get('妙手店铺编号') and not any(s.get('shopId')==config['妙手店铺编号'] for s in stores):
        stores.append({'shopId':config['妙手店铺编号'],'platformShopId':config.get('平台店铺编号'),
                       'name':config.get('平台店铺名称'),'market':'us'})
    matches=[s for s in stores if s.get('shopId')==key]
    need(len(matches)==1 and site(matches[0]['market'])==region,'请在本机设置中唯一绑定该店铺和站点')
    r=matches[0]
    return {'shopId':key,'market':region,'platformShopId':exact(r['platformShopId'],'平台店铺号'),'name':clean(r['name'],'店名')}

class ERP:
    def __init__(self):
        pro.check_workspace()
        for f in (pro.ERP,pro.ERP/'scripts',pro.GATE):
            if str(f) not in sys.path:sys.path.insert(0,str(f))
        import ui_api
        self.ui=ui_api.UIClient(timeout=35)
        self.order_form=ui_api.ORDER_FORM
        self.order_path=ui_api.SEARCH_PATH
        self._api=None
    def ui_call(self,path,form,write=False):
        status,raw,_=self.ui.post(path,form,retries=0 if write else 1)
        need(status==200,'妙手接口未返回成功，请核实登录及原操作')
        try: data=json.loads(raw)
        except Exception:raise ValueError('妙手响应无法解析，请查看原任务，核对本人登录') from None
        need(isinstance(data,dict) and data.get('result')=='success','妙手未确认请求成功，请查本人授权与平台记录')
        return data
    def official(self,route,params,write=False,common=False):
        if not self._api:
            from us_listing import Official
            self._api=Official()
        if common:
            need(route in ('fetch_item','claimed') and write,'不支持该采集操作')
            return self._api.common_write(route,params)
        return self._api.call(route,params,write=write)
    def close(self):
        self.ui.close()
        if self._api:self._api.client.close()

@contextmanager
def connect(ctx):
    need(ctx.online and not ctx.demo,'需要指定真实账号和 --online')
    erp=ERP()
    try:yield erp
    finally:erp.close()

def pages(get,body,key,uid,page='pageNo',size='pageSize',limit=100):
    result=[]
    seen=set()
    total=None
    for n in range(1,501):
        data=get({**body,page:n,size:limit})
        count=integer(data.get('total'),'平台总数')
        if total is None:total=count
        batch=data.get(key)
        need(count==total and isinstance(batch,list),'平台清单变化或分页格式异常，请重新只读核对')
        for row in batch:
            k=uid(row)
            need(k not in seen and k not in (None,'','None'),'分页重复或缺少唯一标识')
            seen.add(k)
            result.append(row)
        if len(result)==total:return result
        need(batch and len(result)<total,'平台记录不完整，已停止')
    raise ValueError('超过分页上限，缩小查询范围')

def verify_shops(erp,targets):
    rows=pages(lambda form:erp.ui_call(SHOP_LIST,form),{'platform':'tiktok'},'shopList',lambda r:str(r['shopId']))
    for t in targets:
        found=[r for r in rows if str(r.get('shopId'))==t['shopId']]
        need(len(found)==1,'找不到唯一授权的目标店铺')
        r=found[0]
        expected=(t['platformShopId'],t['name'],t['market'].upper(),'valid','normal','tiktok')
        need(tuple(str(r.get(k)) for k in ('platformShopId','platformShopName','site','authStatus','status','platform'))==expected
             and str(r.get('isAccessTokenInvalid')).lower() not in ('1','true'),'店铺名称、编号、国家或授权不匹配')

def link_id(value):
    u=https(value)
    m=re.fullmatch(r'/(us|de|fr|it|es)/pdp/(?:[^/]+/)?(\d{15,22})/?',u.path)
    need(u.hostname=='shop.tiktok.com' and m,'请提供五站之一的 TikTok Shop 商品详情链接')
    return m.group(1),m.group(2)

DEFAULT_SALES_THRESHOLD = 10

def rank(rows,at,threshold=DEFAULT_SALES_THRESHOLD):
    by={}
    endtime=stamp(at)
    for r in rows:
        k=link_id(r['url'])
        if r.get('productId'):need(k[1]==r['productId'],'销量样本链接与商品号不同')
        if r.get('market'):need(k[0]==site(r['market']),'销量样本市场冲突')
        d=stamp(r['observedAt'])
        if not endtime-timedelta(hours=6)<=d<=endtime:continue
        item=by.setdefault(k,{'market':k[0],'productId':k[1],'url':r['url'],'points':{}})
        if not re.fullmatch('[0-9]+',str(r.get('soldExact',''))):continue
        units=integer(r['soldExact'],'销量',high=10**12)
        need(d not in item['points'] or item['points'][d]==units,'同一时刻存在冲突的销量读数')
        item['points'][d]=units
    result=[]
    for r in by.values():
        points=sorted(r.pop('points').items())
        seq=[]
        for dt,sold in points:
            if seq and sold<seq[-1][1]:seq=[]
            seq.append((dt,sold))
        diff=seq[-1][1]-seq[0][1] if len(seq)>=2 else None
        r.update(samples=len(seq),increment=diff,eligible=diff is not None and diff>threshold,
                 fromTime=seq[0][0].isoformat() if seq else None,toTime=seq[-1][0].isoformat() if seq else None)
        result.append(r)
    return sorted(result,key=lambda r:-(r['increment'] if r['increment'] is not None else -1))

def confirmed_pool():
    targets=pro.WATCH/'data/targets.json'
    if not targets.is_file():return []
    t=load(targets)
    if not t.get('confirmations'):return []
    source=pro.WATCH/'data/live.json'
    need(source.is_file(),'已有确认记录，但缺少采样文件，请先打开选品观察台重新采样')
    live=load(source)
    confirmed={}
    for s in t.get('confirmations',[]):
        group,product=s['groupId'],s['productId']
        if group+':'+product in t.get('autoConfirmationPolicy',{}).get('excluded',[]):continue
        for sample in reversed(live.get(group,{}).get('samples',[])):
            row=next((item for item in sample.get('products',[]) if item.get('id')==product and item.get('url')),None)
            if not row:continue
            region,pid=link_id(row['url'])
            need(pid==product and region==s.get('market',region),'确认池来源与采样记录不符')
            confirmed[region,product]={'market':region,'productId':pid,'url':row['url'],'source':s.get('source'),
                    'confirmedAt':s['confirmedAt'],'increment':(s.get('metric') or {}).get('diff'),'eligible':True}
            break
    return list(confirmed.values())

def _dispatch_us(ctx,rows,shop,operation):
    config=dict(ctx.config)
    config.update({'妙手店铺编号':shop['shopId'],'平台店铺编号':shop['platformShopId'],'平台店铺名称':shop['name'],'启用飞书同步':False})
    env=pro.environment(config)
    env.update(CB_COLLECT_ONLY='1' if operation=='collect' else '0',CB_COMMIT='0' if operation=='review' else '1',CB_SHEET='0')
    options=[]
    if operation=='review':options.append('--review-only')
    if operation=='list':
        env['CB_MIN_MARGIN_USD']=money(amount(ctx.job['minMarginUSD'],'最低单件利润'))
        env['CB_REQUIRE_COST']='1'
    for row in rows:
        options+=['--link','https://shop.tiktok.com/us/pdp/'+row['productId']]
    res=subprocess.run([*pro.PY,'confirmed_batch.py',*options],cwd=pro.GATE,env=env,text=True,encoding='utf8',capture_output=True)
    try:r=json.loads(res.stdout)
    except (ValueError,TypeError):
        raise ValueError('未收到完整上架回执，请查工作区总控/.sync-cache/us-listing/runs。不要重交') from None
    need(set(r['products'])=={x['productId'] for x in rows},'实际核对的商品与批准范围不符')
    return {'report':r['report'],'products':r['products'],'batchError':r.get('batchError'),'code':res.returncode}

def monitor(ctx):
    j=ctx.job
    use_pool=j.get('source')=='confirmed'
    if use_pool:
        pro.check_workspace()
        ranked=confirmed_pool()
    else:
        ranked=rank(ctx.rows('observations'),j.get('asOf') or now(),integer(j.get('threshold',DEFAULT_SALES_THRESHOLD),'阈值'))
    prices=[]
    for r in j.get('prices',[]):
        net=amount(r['peerUSD'])+amount(r['peerShippingUSD'])-amount(r['shippingUSD'])-amount('0.50')
        profit=net-amount(r['costUSD'])-amount(r.get('feeUSD','0'))
        prices.append({'sku':r['sku'],'saleUSD':money(net),'displayUSD':money(net*2),'marginUSD':money(profit),
                       'sufficient':net>0 and profit>=amount(j.get('minMarginUSD','0'))})
    ctx.export('销量窗口',ranked,True)
    if prices:ctx.export('核价',prices,True)
    out={'observations':ranked,'qualified':sum(r['eligible'] for r in ranked),'prices':prices}
    op=j.get('operation','rank')
    if op=='rank':
        if use_pool and not ranked:out['state']='确认池暂无可用商品，请在 选品观察台（open watch）添加链接、采样并确认。'
        return out
    need(op in ('review','collect','list'),'operation 仅用 rank、review、collect 或 list')
    need(use_pool,'真实下游仅处理本机选品观察台已确认的商品，请先在看板添加链接并确认')
    ids=j['productIds']
    need(isinstance(ids,list) and 1<=len(ids)<=50 and len(set(ids))==len(ids),'一次 1–50 个不重复来源号')
    hours=integer(j.get('watchHours',1),'前台检查轮数',1,24)
    need(hours==1 or op in ('collect','list'),'仅授权采集或上架可以按小时在前台回查')
    picks=[r for r in ranked if r['market']=='us' and r['productId'] in ids]
    if hours>1:
        targets=load(pro.WATCH/'data/targets.json').get('targets',[])
        watched={link_id(t['url'])[1] for t in targets if t.get('type')=='product' and link_id(t['url'])[0]=='us'}
        need(set(ids)<=(watched|{r['productId'] for r in picks}),'仅可等待本机已监控或已确认的美区商品')
    need((hours>1 or len(picks)==len(ids)) and all(exact(i,'美区来源号',True) for i in ids),'来源号缺失、未确认或不是美区，欧洲请使用欧盟合款')
    if op!='review':
        for r in ranked:
            if r['productId'] in ids:need(r['market']=='us','确认池存在同号跨国记录，已阻止自动操作')
    shop=shop_info(ctx.config,j['shopId'],'us')
    loc=pro.GATE.parent/'.sync-cache/us-listing/fulfillment'
    if op=='list':
        for k in ids:
            f=loc/(k+'.json')
            need(f.is_file(),'请先核实仓库、运费与成本，补齐 '+k+'.json')
            ctx.files[str(f)]=filehash(f)
            facts=load(f)
            need(facts['sourceId']==k and facts['shopId']==shop['shopId'] and facts['skus'],'履约表目标不符')
            for sku in facts['skus'].values():
                amount(sku['costUSD'],'含履约成本',0.01)
                amount(sku['feeUSD'],'其他费用')
                clean(sku.get('costEvidence'),'成本依据',600)
                integer(sku['stock'],'可售库存',1)
        need(amount(j['minMarginUSD'],'最低单件利润')>=amount(ctx.config.get('最低单件利润USD','0')),'低于本机设置中的最低单件利润')
    plan={'shop':shop,'operation':op,'ids':sorted(ids),'maxChecks':hours,'stop':str(ctx.out/'STOP')}
    sheet=None
    if j.get('profitSheet'):
        need(op=='list','仅随上架按指定范围同步飞书')
        scope,sheet,summary=sync_after(ctx,j['profitSheet'])
        out['sheet']=summary
        plan['sheet']=scope
    out['plan']=plan
    if op=='review':
        need(not ctx.approval,'只读核对无需提交核对码')
        if ctx.online:out['receipt']=_dispatch_us(ctx,picks,shop,op)
    elif ctx.authorize('允许采集到妙手' if op=='collect' else '允许真实上架和促销',plan):
        if sheet:need(ctx.config.get('启用飞书同步') is True,'本机设置未开启飞书同步')
        results,todo=inventory_loop(ctx,shop,picks,op,ids,hours)
        out.update(receipts=results,unconfirmed=todo)
        if sheet:
            ok=not todo and len(results)==len(ids) and all(r['code']==0 and not r.get('batchError') and
                   all((p.get('listing') or {}).get('stage') in ('price_matched','already_published') for p in r['products'].values()) for r in results)
            if ok:
                need(pro.read(pro.CFG).get('启用飞书同步') is True,'飞书开关已改变，暂停写回')
                out['sheet']=sheet()
            else:out['sheet']['state']='尚未逐个确认上架，飞书未写入'
    return out

def inventory_loop(ctx,shop,picks,op,target_ids,hours):
    """One owner-started foreground session. No future items, background service or scheduled tasks."""
    import time
    from .core import filehash
    result=[]
    todo=set(target_ids)
    end=now()
    for n in range(hours):
        if n:
            for _ in range(360):
                if (ctx.out/'STOP').exists():break
                time.sleep(10)
        if (ctx.out/'STOP').exists():break
        pro.check_workspace()
        config=pro.read(pro.CFG)
        switch='允许采集到妙手' if op=='collect' else '允许真实上架和促销'
        need(config.get(switch) is True and shop_info(config,shop['shopId'],'us')==shop,'本机开关或店铺已改变，停止处理')
        for file,h in ctx.files.items():
            from pathlib import Path
            need(filehash(Path(file))==h,'已批准文件发生改变，停止本轮')
        current=confirmed_pool()
        need(not any(x['productId'] in todo and x['market']!='us' for x in current),'来源号已跨市场')
        ids={r['productId'] for r in current if r['market']=='us'}
        active=sorted(todo&ids)
        if active:
            with connect(ctx) as erp:verify_shops(erp,[shop])
        for pid in active:
            entry=next(x for x in current if x['productId']==pid and x['market']=='us')
            obj=[shop['shopId'],pid]
            payload={'object':obj,'operation':op,'shop':shop}
            if op=='list':
                fact=pro.GATE.parent/'.sync-cache/us-listing/fulfillment'/(pid+'.json')
                payload.update(facts=ctx.files[str(fact)],margin=money(amount(ctx.job['minMarginUSD'])))
            delivered=ctx.once('us-'+op,obj,payload,lambda:_dispatch_us(ctx,[entry],shop,op))
            result.append(delivered)
            todo.discard(pid)
            dump(ctx.out/'逐商品回执.json',result)
            if delivered.get('batchError') or delivered['code']:return result,sorted(todo)
        end=now()
        dump(ctx.out/'前台检查.json',{'checkedAt':end,'round':n+1,'remaining':sorted(todo),'maxRounds':hours})
        if not todo:break
    return result,sorted(todo)

def sync_after(ctx,items):
    from .sheets import sheet_stage
    need(isinstance(items,list) and items,'飞书需要每个目标商品的规格明细')
    need(all(r.get('image') for r in items),'随上架写表需逐个规格提供授权原图')
    entries={s.split(':',1)[0] for s in [str(v.get('key','')) for v in items] if ':' in s}
    need(entries==set(ctx.job['productIds']) and all(':' in str(row.get('key','')) and row['key'].split(':',1)[0] in entries for row in items),
         '飞书规格键需使用本批来源号:规格，且覆盖全部已核对商品')
    need(ctx.job.get('imageRights') is True and ctx.online,'带图写回需提供图片授权并在线预检')
    return sheet_stage(ctx,{'market':'us','items':items,'imageRights':True,'photos':'rows'})
