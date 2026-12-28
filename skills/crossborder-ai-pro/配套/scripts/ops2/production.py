"""Select approved script IDs exactly. One order can include several locales, never implicit publishing."""
import json, os, re, hashlib, subprocess
from pathlib import Path
from decimal import Decimal
from .core import amount,clean,digest,dump,exact,integer,load,money,need,site,tag,filehash,stamp,now
import pro

def bridge(name,msg,cfg,timeout=240):
    need(name in ('batch-engine.mjs','distribution.mjs'),'不支持的业务模块')
    r=subprocess.run([pro.need('node'),name],cwd=(pro.BIN/pro.DISP.name if name=='distribution.mjs' and msg.get('mode')=='plan' else pro.DISP),env=pro.environment(cfg),input=json.dumps(msg,ensure_ascii=False,allow_nan=False),
                     capture_output=True,text=True,encoding='utf-8',errors='replace',timeout=timeout)
    if r.returncode:
        raise ValueError((r.stderr.strip() or '分发助手未返回有效回执')[-460:])
    try:return json.loads(r.stdout)
    except ValueError:raise ValueError('分发助手返回格式异常，请按原任务核对') from None

def script_key(v):
    need(isinstance(v,str) and re.fullmatch('S[0-9]+-[a-f0-9]{10}',v),'请完整填写入库的 S 编号')
    return v

def selector(j,items):
    provider=j['provider']
    need(provider in ('kanhai','autonimbus'),'请选择本人在工作台配置的渠道')
    model=clean(j['model'],'模型',120)
    need(re.fullmatch(r'[\w./:+ -]+',model),'模型编号格式不符')
    seen=set()
    selected=[]
    for r in items:
        sid=script_key(r['id'])
        need(sid not in seen,'同一批不能重复使用同一份稿件')
        seen.add(sid)
        size=r.get('size','720x1280')
        need(size in ('720x1280','1080x1920'),'请按实际模型规格选择 9:16 画幅')
        selected.append({'id':sid,'market':site(r['market']),'size':size,'seconds':integer(r['seconds'],'时长',1,120)})
    need(1<=len(selected)<=100,'每批允许 1 到 100 个指定稿件')
    return {'request':tag(j['requestId']),'provider':provider,'model':model,'items':selected}

def cost_table(items,prices,budget,manual=False):
    lookup={r['id']:r for r in prices}
    need(len(lookup)==len(items)==len(prices),'报价数量不符')
    rows=[]
    total=Decimal(0)
    for row in items:
        quoted=lookup[row['id']]
        price=quoted.get('price')
        if price is None:
            need(manual and row.get('priceProof') and row.get('priceCheckedAt'),'没有可核实的单价。请核价，或用人工报价、凭据与核验时间')
            age=(stamp(now())-stamp(row['priceCheckedAt'])).total_seconds()
            need(0<=age<=1800,'人工报价已超出 30 分钟，请重新核价')
            price=row.get('confirmedPrice')
        price=amount(price,'每条最高估价',.01)
        need(price<=amount(row['maxPrice'],'单条上限',.01),'单条报价超限 '+row['id'])
        total+=price
        rows.append({'id':row['id'],'market':row['market'],'seconds':row['seconds'],'upper':money(price),
                     'source':'人工核价' if quoted.get('price') is None else '模型目录','detail':quoted.get('detail')})
    need(total<=amount(budget,'批次预算',.01),'合计估价超过批准预算')
    return total,rows

def generate(ctx):
    j=ctx.job
    op=j.get('operation','estimate')
    req=tag(j['requestId'])
    need(op in ('estimate','prepare','submit','status'),'请选估算、校验、下单或回查')
    if op=='status':
        need(not ctx.approval,'回查不提交订单')
        result=bridge('batch-engine.mjs',{'mode':'status','order':{'request':req},'online':ctx.online},ctx.config)
        ctx.export('原任务状态',result.get('entries',[]),True)
        return result
    items=ctx.rows('items')
    order=selector(j,items)
    if op=='estimate':
        need(not ctx.online and not ctx.approval,'估算不联网')
        prices=[{'id':r['id'],'price':r['maxPrice'],'detail':'基于任务单上限。本步骤未联系供应商'} for r in items]
        total,rows=cost_table(items,prices,j['budget'])
        for row in rows:row['source']='本地上限'
        ctx.export('出片预算',rows,True)
        return {'count':len(rows),'items':rows,'estimate':money(total),'unit':j.get('unit','积分'),
                'state':'仅作预算估算，未执行付费生成','realSubmission':False}
    need(not ctx.demo,'示例无法进入真实下单流程')
    if op=='submit':need(ctx.online,'下单前需用 --online 读取正式模型目录')
    msg={'mode':'inspect','order':order,'online':ctx.online}
    data=bridge('batch-engine.mjs',msg,ctx.config)
    output={'plan':data['plan'],'realSubmission':False,'published':False,'state':'已核对本机稿件，未下单'}
    overlap=data['plan'].get('overlap',[])
    if overlap:
        output['overlap']=overlap
        ctx.export('同批稿件文字复核',overlap,True)
    if not ctx.online:
        need(not ctx.approval,'本地预检无需授权')
        return output
    quote=data['quote']
    output.update(quote=quote)
    if op=='prepare':return output
    unit=clean(j.get('unit'),'预算单位')
    need(unit==ctx.config.get('预算单位')=='积分','现有视频接口以积分核价，请先核对渠道单位')
    total,prices=cost_table(items,quote['prices'],j['budget'],j.get('allowManualPrice') is True)
    need(total<=amount(ctx.config['单批预算'],'本机批次预算') and len(items)<=integer(ctx.config['单批最大条数'],'本机批次条数',1,100),
         '超过本机允许的批量条数或预算')
    need(quote.get('balance') is not None and Decimal(str(quote['balance']))>=total,'渠道余额不足或不可核验')
    ctx.export('出片预算',prices,True)
    approved={'plan':data['plan'],'prices':quote['prices'],'limits':[
         {'id':r['id'],'upper':r['upper'],'manualAt':items[i].get('priceCheckedAt') if r['source']=='人工核价' else None}
         for i,r in enumerate(prices)],'total':money(total)}
    output.update(upper=money(total),unit=unit,limits=prices)
    if ctx.authorize('允许批量生成',approved):
        need(ctx.config.get('允许付费出片') is True,'本机设置还未开启「允许付费出片」')
        for name in ('ffmpeg','ffprobe','bun'):pro.need(name)
        def submit():
            return bridge('batch-engine.mjs',{**msg,'mode':'submit','approved':approved},ctx.config,timeout=86400)
        result=ctx.once('generate',[req],approved,submit)
        ctx.export('出片回执',result['entries'],True)
        n=sum(r.get('approved') is True for r in result['entries'])
        unknown=[r['id'] for r in result['entries'] if not r.get('videoId')]
        output.update(realSubmission=any(r.get('videoId') for r in result['entries']),entries=result['entries'],
                      approvedFiles=n,unconfirmed=unknown,failed=len(items)-n,state='已按原单核对，停在发布之前')
    return output

def write_batch(ctx):
    """Use the same source-bound handoff and writer approval log as the single-script entry."""
    j=ctx.job
    tasks=ctx.rows('tasks')
    needs_trial=j.get('trial') is True
    need(1<=len(tasks)<=50 and (not needs_trial or len(tasks)==1),'首稿试写只允许一份任务，常规批次 1–50 份')
    root=(pro.LIB/'写稿任务').resolve()
    order_file=pro.DISP/'agy写稿模型顺序.json'
    order=load(order_file)
    need(order and isinstance(order,list),'请先设置工作区分发助手的 agy 写稿模型顺序')
    approved=pro.DISP/'runs/writing/approved.json'
    need(needs_trial or (approved.is_file() and load(approved).get(order[0])),'首个模型需要先试写和审核')
    entries=[]
    used=set()
    for row in tasks:
        path=(root/row['task']).resolve()
        need(path.is_relative_to(root) and path.name=='task.json','只接受本工作区写稿任务下的原始 task.json')
        task=load(path)
        refs=[task['rawProductFile'],*task['references']]
        need(task['references'],'缺少原始商品图片')
        for ref in refs:
            p=(pro.LIB/ref).resolve()
            need(p.is_relative_to(pro.LIB.resolve()) and filehash(p)==task['sourceHashes'][ref],'任务原件改变')
        need(site(row['market'])==site(task['market']) and task['outputFile'] not in used,'任务市场不符或重复')
        used.add(task['outputFile'])
        entries.append({'task':path.relative_to(root).as_posix(),'market':site(task['market']),'sha256':filehash(path),
                       'seconds':task['seconds'],'images':len(task['references']),'output':task['outputFile']})
    summary={'entries':entries,'order':order,'trial':needs_trial,'cost':'使用本机 agy，按实际供应商回执核对，未计入视频预算'}
    if not ctx.authorize('允许批量写稿',summary):return summary
    pro.need('agy')
    receipts=[]
    for x in entries:
        def submit():
            args=[pro.need('node'),'dispatch.mjs','write','--request',ctx.request,'--task',x['task']]
            if needs_trial:args+=['--trial']
            need(filehash(root/x['task'])==x['sha256'] and load(order_file)==order,'任务或模型顺序已变化')
            p=subprocess.run(args,cwd=pro.DISP,env=pro.environment(ctx.config),text=True,encoding='utf8',
                       errors='replace',capture_output=True,timeout=7200)
            need(p.returncode==0,'写稿未确认，请在 runs/writing 核实原任务 '+ctx.request)
            r=json.loads(p.stdout)
            need(r.get('scriptId') and r.get('actualModel'),'写稿回执缺少实际模型或稿件编号')
            return {k:r.get(k) for k in ['scriptId','authorCLI','actualModel','costUsd','elapsedMs','output','sha256']}
        receipt=ctx.once('writer',x['output'],x,submit)
        receipts.append({**receipt,'market':x['market'],'seconds':x['seconds']})
        ctx.export('写稿回执',receipts,True)
    return {**summary,'receipts':receipts,'state':'稿件已归档，未出片'}


def pricing(ctx):
    need(ctx.online and not ctx.approval,'模型和余额只读查询需要 --online')
    j=ctx.job
    durations=sorted(set(integer(s,'核价时长',1,120) for s in j.get('seconds',[10,15,30])))
    need(1<=len(durations)<=10 and j['size'] in ('720x1280','1080x1920'),'请提供 1–10 个时长和 9:16 尺寸')
    need(j['provider'] in ('kanhai','autonimbus'),'使用本人在工作台配置的渠道')
    report=bridge('batch-engine.mjs',{'mode':'prices','provider':j['provider'],'seconds':durations,'size':j['size'],'online':True},ctx.config)
    ctx.export('模型逐项报价',report['items'],True)
    return {k:v for k,v in report.items() if k!='items'}|{'state':'已查询当前渠道，未调用生成。空白报价需另行核价',
        'prices':len(report['items']),'unpriced':sum(r['upper'] is None for r in report['items']),'checkedAt':now()}

def handoff(ctx):
    """Copy all original bytes via the existing gateway. Actual writing is a different, metered step."""
    j=ctx.job
    need(not ctx.approval and not ctx.demo,'商品交接只生成本地任务，不接受提交参数')
    pro.check_workspace()
    pid=exact(j['productId'],'商品编号')
    need(len(pid)<=12 or len(pid)==19,'请使用采集箱编号或完整的 19 位商品号')
    stages=ctx.rows('targets')
    need(1<=len(stages)<=50,'每批交接 1–50 份指定任务')
    source=ctx.path(j['sourceJson']) if j.get('sourceJson') else None
    if not source:
        need(ctx.online,'从妙手取资料请在本人账号使用联网预检')
        pro.erp_identity()
    else:
        product=load(source)
        need(product.get('title'),'原始商品 JSON 缺少 title')
    images=[ctx.path(x) for x in j.get('images',[]) if x]
    need(all(x.suffix.lower() in ('.jpg','.jpeg','.webp','.png','.avif') for x in images),'请直接指定本地商品原图')
    need(j.get('imageRights') is True,'请确认有权使用这些商品资料')
    platform=clean(j.get('platform','TikTok Shop'),'平台')
    records=[]
    for index,t in enumerate(stages,1):
        market=site(t['market'])
        req=ctx.request+'-'+market+'-'+str(index)
        seconds=integer(t['seconds'],'时长',1,120)
        brief=t.get('requirements','')
        need(isinstance(brief,str) and len(brief)<=4000,'请保留完整制作要求，超过 4000 字时按项目拆分')
        argv=[*pro.PY,'dispatch_product.py',pid,'--request',req,'--platform',platform,'--market',market.upper(),'--seconds',str(seconds),'--requirements='+brief]
        if source:argv+=['--source-json',str(source)]
        if not ctx.online:argv+=['--local-only']
        for img in images:argv+=['--image',str(img)]
        p=subprocess.run(argv,cwd=pro.GATE,env=pro.environment(ctx.config),capture_output=True,text=True,encoding='utf8',errors='replace',timeout=1800)
        need(p.returncode==0,'交接未完成。'+(p.stderr.strip().splitlines() or ['请检查本机商品、图片和任务号'])[-1][:220])
        result=json.loads(p.stdout)
        rel=result['task']
        path=(pro.LIB/'写稿任务'/rel).resolve()
        need(path.is_relative_to((pro.LIB/'写稿任务').resolve()),'原件交接位置不符')
        body=load(path)
        need(body['references'] and body['market']==market.upper() and body['requirements']==brief,'缺少图片或交接要求不一致')
        need(all(filehash(pro.LIB/k)==v for k,v in body['sourceHashes'].items()),'交接后原件不一致')
        if source:need(body['sourceHashes'][body['rawProductFile']]==ctx.files[str(source)],'商品原文传递前后不一致')
        need([body['sourceHashes'][v['file']] for v in body['imageSources'] if v['field']=='attachment']==
             [ctx.files[str(v)] for v in images],'附图顺序或内容改变')
        records.append({'market':market,'task':rel,'photos':len(body['references']),'request':req,'seconds':seconds,'sha256':filehash(path)})
        ctx.export('原件交接清单',records,True)
    for suffix,tasks in [('首稿',records[:1]),('批次',records[1:])]:
        if not tasks:continue
        dump(ctx.out/(suffix+'写稿任务.json'),{'action':'write','requestId':(ctx.request[:58]+('-trial' if suffix=='首稿' else '-batch')),
          'trial':suffix=='首稿','tasks':[{'task':r['task'],'market':r['market']} for r in tasks]})
    return {'state':'本地原文和图片已经逐个比对。待分发助手写稿，尚未消耗生成额度','tasks':records,'count':len(records)}

def accept_trial(ctx):
    j=ctx.job
    need(ctx.online and j.get('reviewed') is True,'请先本人阅读并核准本次试稿')
    request=tag(j['trialRequest'])
    why=clean(j['reason'],'审核意见',800)
    path=pro.DISP/'runs/writing'/(hashlib.sha256(request.encode()).hexdigest()+'.json')
    batch=load(path)
    need(batch['request']==request and batch['trial'] is True and len(batch['items'])==1,'原始试稿批次不符')
    item=batch['items'][0]
    output=Path(item['output']).resolve()
    need(output.is_relative_to(pro.LIB.resolve()) and filehash(output)==item['sha256'],'原稿不一致')
    proof={'request':request,'scriptId':item['scriptId'],'model':item['actualModel'],'sha256':item['sha256'],'output':str(output),'reason':why}
    if not ctx.authorize('允许批量写稿',proof):return proof
    def submit():
        p=subprocess.run([pro.need('node'),'dispatch.mjs','approve-writer','--request',request,'--reason='+why],
             cwd=pro.DISP,env=pro.environment(ctx.config),text=True,encoding='utf8',capture_output=True,timeout=60)
        need(p.returncode==0,'审核记录未写入，请核对原批次与模型')
        result=json.loads(p.stdout)
        need(result['request']==request and result['sha256']==proof['sha256'],'模型审核回执不符')
        return {'verified':True,'at':result['at'],'model':result['model']}
    return {'state':'已核对试稿，不会启动付费写稿','receipt':ctx.once('approve',request,proof,submit)}
