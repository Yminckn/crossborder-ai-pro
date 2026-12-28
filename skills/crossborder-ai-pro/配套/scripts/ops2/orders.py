"""Count unique orders, not packages. Snapshots have an explicit account scope."""
from datetime import datetime,timezone,timedelta
import re
from collections import Counter
from .core import need,clean,exact,site,now,stamp,dump,load,integer,tag,digest
from .shops import connect,verify_shops,shop_info,pages

def first(r,*keys):
    return next((r[k] for k in keys if r.get(k) not in ('',None)),None)

def order_time(value,offset=''):
    if value in ('',None):return None
    s=str(value).strip()
    try:
        if re.fullmatch(r'\d{10}|\d{13}',s):
            return datetime.fromtimestamp(int(s)/(1000 if len(s)==13 else 1),timezone.utc).isoformat()
        if not re.match(r'^\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}',s):return None
        parsed=datetime.fromisoformat(s.replace('/','-').replace('Z','+00:00'))
        if parsed.utcoffset() is None:
            if not offset:return None
            parsed=datetime.fromisoformat(parsed.isoformat()+offset)
        return parsed.astimezone(timezone.utc).isoformat()
    except (OSError,ValueError,OverflowError):return None

def normalize(rows,targets,offset=''):
    need(isinstance(offset,str) and (not offset or re.fullmatch(r'[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00',offset)),'无时区下单时间可填 orderOffset，例如 +08:00')
    orders={}
    for row in rows:
        # Only the selected shops contribute to the snapshot. Never persist recipients or addresses.
        sid=first(row,'shopId','店铺编号','妙手店铺编号')
        if sid is not None:sid=str(sid)
        need(sid,'缺少店铺编号')
        if sid not in targets:continue
        platform=str(first(row,'platform','平台') or '').lower()
        if platform not in ('tiktok','tiktokshop','tiktok shop'):continue
        region=site(first(row,'site','market','站点','国家'))
        need(region==targets[sid],'订单归属与店铺国家不同')
        order=first(row,'platformOrderSn','orderId','平台订单号','订单号')
        if type(order)==int:order=str(order)
        order=clean(order,'订单号',60)
        need(re.fullmatch('[a-zA-Z0-9_-]{3,60}',order),'订单号须保留原始文本')
        k='tiktok:'+sid+':'+order
        d=orders.setdefault(k,{'market':region,'shopId':sid,'orderId':order,'status':set(),'products':set(),'packages':set()})
        value=first(row,'gmtOrderStart','orderedAt','platformOrderTime','下单时间','平台下单时间')
        if value is not None:d.setdefault('originTimes',set()).add(order_time(value,offset))
        d['status'].add(str(first(row,'orderStatusText','orderStatus','status','appPackageStatusText','订单状态') or '未知'))
        d['packages'].add(str(first(row,'opOrderPackageId','appPackageNo','packageId','包裹号') or order))
        items=first(row,'itemList','goodsList','appPackageDetailList','orderItemList','packageDetailList','itemInfoList','skuList') or []
        for product in [row]+(items if isinstance(items,list) else []):
            if not isinstance(product,dict):continue
            item=first(product,'platformItemId','productId','商品号','平台商品号')
            if item is not None:d['products'].add(exact(str(item),'平台商品号'))
    for row in orders.values():
        times=row.pop('originTimes',set())
        row['orderedAt']=next(iter(times)) if len(times)==1 else None
        for k in ('status','products','packages'):row[k]=sorted(row[k])
    return orders

def fetch(erp):
    # Recheck the first row so a new order between pages cannot silently shift the pagination.
    form={**erp.order_form,'appPackageTab':'all','page':1,'pageSize':200}
    def call(body):return erp.ui_call(erp.order_path,body)
    def key(r):return str(first(r,'opOrderPackageId','appPackageNo'))
    rows=pages(call,form,'packageList',key,page='page',limit=200)
    firstpage=call(form)
    need(integer(firstpage['total'],'总包裹数')==len(rows) and
         [key(r) for r in firstpage['packageList']]==[key(r) for r in rows[:len(firstpage['packageList'])]] and
         (not rows or firstpage['packageList']),'翻页期间订单发生变化，未前移基准')
    return rows

def compare(current,prior):
    if prior is None:return [],[],[]
    new=[v for k,v in current.items() if k not in prior]
    changes=[dict(v,previous=prior[k]['status']) for k,v in current.items() if k in prior and v['status']!=prior[k]['status']]
    missing=[v for k,v in prior.items() if k not in current]
    return new,changes,missing

def orders(ctx):
    j=ctx.job
    need(not ctx.approval,'订单功能只读，不需要写入核对码')
    targets={exact(s['shopId'],'店铺编号'):site(s['market']) for s in j['stores']}
    need(targets and len(targets)==len(j['stores']),'店铺清单为空或编号重复')
    online=j.get('source')=='miaoshou'
    scope={'source':'miaoshou' if online else 'import','stores':targets,'name':tag(j.get('baseline','default'))}
    if online:
        need(ctx.online,'从妙手读取时加 --online，仅查询已授权范围')
        with connect(ctx) as erp:
            verify_shops(erp,[shop_info(ctx.config,k,v) for k,v in targets.items()])
            rows=fetch(erp)
        captured=now()
    else:
        rows=ctx.rows('orders',empty=True)
        captured=j.get('capturedAt') or now()
    end=stamp(captured)
    source='妙手读取时间' if online else ('使用任务提供的采集时间' if j.get('capturedAt') else '原始采集时间未知，暂用本机导入时间')
    cur=normalize(rows,targets,j.get('orderOffset',''))
    need(not rows or cur or j.get('allowEmpty') is True,'没有匹配目标店铺的有效订单，请核对导出范围')
    mode=j.get('mode','compare')
    need(mode in ('compare','save','advance'),'订单模式只能是 compare、save 或 advance')
    key=digest(scope)
    con=ctx.db()
    try:
        import json
        from .core import encode
        con.execute('CREATE TABLE IF NOT EXISTS snapshots (scope TEXT PRIMARY KEY, captured TEXT, body TEXT)')
        con.execute('BEGIN IMMEDIATE')
        row=con.execute('SELECT captured,body FROM snapshots WHERE scope=?',(key,)).fetchone()
        prior=json.loads(row[1]) if row else None
        base_at=row[0] if row else None
        if 'before' in j:
            need(mode=='compare' and not online,'外部两份订单仅支持本地比较')
            original=ctx.rows('before',empty=True)
            prior=normalize(original,targets,j.get('orderOffset',''))
            need(not original or prior or j.get('allowEmpty') is True,'上次订单没有匹配目标店铺的记录，请核对导出范围')
            base_at=j.get('beforeAt')
        if base_at:
            need(stamp(captured)>=stamp(base_at),'当前快照早于基准')
        if mode=='save':
            need(row is None,'本组已有基准，使用 compare 比较，或为新基准命名')
        if mode=='advance':
            need(row and stamp(captured)>stamp(base_at),'前移时需要已有基准和更晚快照')
        added,updated,missing=compare(cur,prior)
        if mode in ('save','advance'):
            need(cur and not missing,'空快照或历史订单不完整，未移动基准')
            # Keep historical identities even across changes of order status.
            con.execute('INSERT OR REPLACE INTO snapshots VALUES(?,?,?)',(key,captured,encode(cur)))
        con.execute('COMMIT')
    finally:con.close()
    def summarize(data):
        grouped=Counter((o['market'],o['shopId'],p) for o in data for p in o['products'])
        return [{'market':m,'shopId':s,'productId':p,'orders':qty} for (m,s,p),qty in grouped.most_common()]
    def public(o):
        return {k:v for k,v in o.items() if k!='packages'}|{'packageCount':len(o['packages'])}
    known=[]
    unknown=[]
    for order in cur.values():
        when=stamp(order['orderedAt']) if order.get('orderedAt') else None
        if not when or when>end:
            unknown.append(dict(public(order),timeIssue='时间晚于快照' if when else '缺少可核实的下单时间或同单冲突'))
        else:known.append((when,order))
    recent={'unknownTimeOrders':len(unknown),'timeSource':source}
    ctx.export('下单时间待核',unknown,True)
    for hours,title in [(48,'近两日出单品'),(168,'近七日出单品')]:
        data=[o for when,o in known if end-timedelta(hours=hours)<when<=end]
        name='last'+str(hours)+'h'
        recent[name]=summarize(data)
        recent[name+'Orders']=len(data)
        ctx.export(title,recent[name],True)
    ctx.export('新增出单品',summarize(added),True)
    ctx.export('新订单',[public(x) for x in added],True)
    ctx.export('状态变化',[public(x) for x in updated])
    ctx.export('出单品',summarize(cur.values()),True)
    return {**recent,'orders':len(cur),'packages':sum(len(o['packages']) for o in cur.values()),
            'hasBaseline':prior is not None,'newOrders':len(added) if prior is not None else None,
            'statusChanges':len(updated),'missingFromSnapshot':len(missing),'baselineChanged':mode!='compare',
            'capturedAt':captured,'baselineAt':base_at,'newProducts':summarize(added),
            'topProducts':summarize(cur.values()),'unknownProductOrders':sum(not x['products'] for x in cur.values()),
            'byShop':dict(Counter(r['shopId'] for r in added)),'state':'已比较' if prior is not None else
            ('已建立基准' if mode=='save' else '尚无基准，未把存量算成新增')}
