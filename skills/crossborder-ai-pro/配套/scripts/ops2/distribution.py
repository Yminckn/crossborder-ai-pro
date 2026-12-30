"""Five-site native distribution, read-only receipts and native/local performance cohorts."""
from __future__ import annotations
from collections import defaultdict
from datetime import datetime,timezone
from html.parser import HTMLParser
from urllib.request import build_opener, HTTPRedirectHandler, Request
from urllib.parse import urlsplit,unquote
from statistics import median
import json,re,time
from .core import clean,integer,need,now,site,stamp,tag,digest,dump,load,exact
from .production import bridge
import pro

def call(ctx,mode,**kw):
    return bridge('distribution.mjs',{'mode':mode,'online':ctx.online,**kw},ctx.config,timeout=3600)

def clean_handle(v):
    need(isinstance(v,str) and re.fullmatch('@?[A-Za-z0-9._]{1,64}',v),'请核对用户名')
    return v.lstrip('@').lower()

def post_url(username,vid):
    return 'https://www.tiktok.com/@'+clean_handle(username)+'/video/'+exact(vid,'作品编号')

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None

class BuyerView(HTMLParser):
    """Accept only actual links in the article for the target video, never a number in a script or related feed."""
    def __init__(self):
        super().__init__()
        self.canonical=''
        self.article=None
        self.groups=[]
        self.blocked=0
    def handle_starttag(self,tag,attrs):
        a=dict(attrs)
        if tag in ('template','noscript','script','style'):self.blocked+=1
        if self.blocked:return
        if tag=='link' and a.get('rel')=='canonical':self.canonical=(a.get('href') or '').split('?')[0].rstrip('/')
        if tag=='article':
            self.article=[]
            self.groups.append(self.article)
        if tag=='a' and self.article is not None and a.get('href') and 'hidden' not in a and a.get('aria-hidden')!='true':
            self.article.append(a['href'].split('?')[0].rstrip('/'))
    def handle_endtag(self,tag):
        if tag=='article':self.article=None
        if tag in ('template','noscript','script','style'):self.blocked=max(self.blocked-1,0)

def public_check(row,vid,html=None):
    url=post_url(row['username'],vid)
    out={'url':url,'public':'待核实','card':'待核实' if row.get('productId') else '未挂车','checkedAt':now()}
    if html is None:
        try:
            req=Request(url,headers={'Accept':'text/html','User-Agent':'CrossborderAI/2.1.3 public-link-check'})
            with build_opener(NoRedirect()).open(req,timeout=15) as r:
                need(r.status==200 and r.headers.get_content_type()=='text/html','未读取公开页面')
                raw=r.read(3000001)
                need(len(raw)<=3000000,'页面过大')
                html=raw.decode('utf-8','replace')
        except (OSError,ValueError):return out
    page=BuyerView()
    page.feed(html)
    if page.canonical.lower()!=url:return out
    out['public']='公开页地址吻合'
    matches=[g for g in page.groups if any(a.lower() in (url,urlsplit(url).path) for a in g)]
    if len(matches)!=1:return out
    if not row.get('productId'):return out
    for link in matches[0]:
        u=urlsplit(link)
        if u.scheme=='https' and u.hostname in ('shop.tiktok.com','www.tiktok.com') and not u.username and re.fullmatch(
                r'/(?:shop/)?'+re.escape(row['market'])+r'/pdp/(?:[^/]+/)?'+re.escape(row['productId']),u.path,re.I):
            out['card']='同作品页面存在同站商品链接'
            out['productUrl']=link
            break
    return out

def buyer_evidence(row,vid,proof):
    expected=post_url(row['username'],vid)
    need(proof['url'].split('?')[0].rstrip('/').lower()==expected and site(proof['market'])==row['market'],'买家端凭据与作品或市场不符')
    when=stamp(proof['checkedAt'])
    need(when<=stamp(now()) and when.timestamp()*1000>=row['scheduledAt'],'凭据时间不在有效范围')
    label=clean(proof['evidence'],'买家端凭据')
    result={'url':expected,'public':'人工核对','checkedAt':proof['checkedAt'],'evidence':label,'card':'未挂车'}
    if row.get('productId'):
        result['card']='人工核对一致' if proof.get('productId')==row['productId'] else '未见匹配商品，请复核'
    return result

def reconcile(ctx):
    j=ctx.job
    need(ctx.online and not ctx.approval,'回查只读，需要 --online')
    receipt=load(ctx.path(j['receipts']))
    need(receipt.get('version')==2 and receipt.get('jobs'),'需要首轮提交保存的发布核对单')
    proofs=ctx.rows('evidence') if j.get('evidence') else []
    wait=integer(j.get('waitMinutes',0),'前台等待分钟',0,1440)
    until=time.monotonic()+wait*60
    result=[]
    for job in sorted(receipt['jobs'],key=lambda j:j['row']['scheduledAt']):
        row,d=job['row'],job['draft']
        need(d['videoId']==row['videoId'] and row['username']==d['username'] and d['scheduledAt']==row['scheduledAt'],'核对单与草稿不一致')
        original=ctx.receipt('schedule',row['videoId'])
        need(original and original['hash']==digest(job),'没有找到同一成片和发布核对单的提交记录')
        delay=d['scheduledAt']/1000+30-time.time()
        if 0<delay<=until-time.monotonic():time.sleep(delay)
        checked=call(ctx,'check',draft=d)
        rec=checked.get('record') or {}
        vid=checked.get('platformPostId') or rec.get('platformPostId')
        item={**row,'state':checked['state'],'postId':rec.get('postId'),'platformPostId':vid,'reason':checked.get('reason'),
              'public':'待核实','card':'待核实' if row['productId'] else '未挂车','checkedAt':now()}
        if checked.get('published') and vid:
            item['url']=post_url(row['username'],vid)
            if j.get('verifyPublic') is True:item.update(public_check(row,vid))
            supplied=[r for r in proofs if r.get('videoId')==row['videoId']]
            need(len(supplied)<=1,'同一成片的人工核对凭据重复')
            if supplied:item.update(buyer_evidence(row,vid,supplied[0]))
        result.append(item)
        dump(ctx.out/'逐条回查.json',result)
    ctx.export('原单回查',result,True)
    return {'state':'已回查原任务，未重新提交','rows':result,'count':len(result),
            'platformPublished':sum(i['state']=='published' for i in result),'buyerConfirmed':sum(i['card']=='人工核对一致' for i in result)}

def schedule(ctx):
    j=ctx.job
    op=j.get('operation','plan')
    need(op in ('plan','inventory','publish','check'),'排期操作未识别')
    if op=='inventory':
        need(ctx.online and not ctx.approval,'盘点需要联网只读模式')
        r=call(ctx,'snapshot')
        ctx.export('授权账号',r['accounts'],True)
        ctx.export('已审核成片',r['videos'],True)
        return {'state':'已读取工作台，未排期',**r}
    if op=='check':return reconcile(ctx)
    data={k:j[k] for k in ('requestId','hours','minGapMin','latestMinute','globalDailyCap','date','rollover') if k in j}
    data.update(accounts=ctx.rows('accounts'),items=ctx.rows('items'))
    if op=='plan':
        need(not ctx.online and not ctx.approval,'本地排期不需要联网')
        if 'history' in j:data['history']=ctx.rows('history',True)
        as_of=int(stamp(j.get('asOf',now())).timestamp()*1000)
        result=call(ctx,'plan',input=data,asOf=as_of)
        rows=result['rows']
        ctx.export('排期预览',rows,True)
        return {'count':len(rows),'state':'本地推演，未下发排期','rows':rows,'submitted':0}
    need(ctx.online and not ctx.demo and not any(k in j for k in ('history','asOf')),'正式排期需要实时读取工作台，移除示例时钟和历史')
    for i in data['items']:
        need(not ctx.receipt('schedule',i['videoId']),'已有本机提交记录，请用原核对单回查 '+i['videoId'])
        need(re.fullmatch('[a-f0-9]{64}',str(i.get('sha256',''))),'请使用盘点给出的已审核文件 SHA-256')
    jobs=call(ctx,'prepare',input=data)['jobs']
    need(len(jobs)==len(data['items']) and jobs,'排期条数不一致')
    rows=[job['row'] for job in jobs]
    ctx.export('排期预览',rows,True)
    result={'state':'已进行原生校验，尚未提交','rows':rows,'submitted':0,'count':len(rows)}
    if not ctx.authorize('允许平台发布',jobs):return result
    receipt={'version':2,'requestId':ctx.request,'jobs':[]}
    sent=[]
    for job in jobs:
        row=job['row']
        receipt['jobs'].append(job)
        dump(ctx.out/'发布核对单.json',receipt)
        ret=ctx.once('schedule',row['videoId'],job,lambda:call(ctx,'send',job=job,confirm=True))
        sent.append({**row,'draftId':job['draft']['id'],**ret['record'],'newSubmission':ret['submitted']})
        dump(ctx.out/'逐条回执.json',sent)
    ctx.export('发布回执',sent,True)
    result.update(submitted=sum(x['newSubmission'] for x in sent),items=sent,state='已取得发布任务回执，公开作品与商品卡待核实')
    return result

def traces():
    lookup=defaultdict(set)
    for path in (pro.BASE/'对话记录'/'成片关联').glob('EXT-*.json'):
        info=load(path)
        if info['videoId']==path.stem:
            from .core import filehash
            clip=pro.VIDEO/'output'/(path.stem+'.mp4')
            if clip.is_file() and filehash(clip)==info['sha256']:lookup[path.stem].add(info['scriptId'])
    for path in (pro.DISP/'runs'/'live').glob('LT-*/record.json'):
        try:
            item=load(path)
            vid=(item.get('production') or {}).get('videoId')
            if vid and item.get('scriptId'):lookup[vid].add(item['scriptId'])
        except (OSError,ValueError,AttributeError):continue
    return {k:next(iter(v)) for k,v in lookup.items() if len(v)==1}

def timestamp(v):
    if not v:return 0
    if isinstance(v,str) and not v.isdigit():return int(stamp(v).timestamp()*1000)
    n=integer(v,'记录时间',0,9999999999999)
    return n*1000 if n<100000000000 else n

def aggregate(data,mapping=None):
    mapping=mapping or {}
    latest={}
    aliases={}
    by_asset=defaultdict(set)
    for row in data:
        m=site(row['market'])
        user=clean_handle(row['username'])
        vid=tag(row['videoId'])
        local=row.get('postId')
        public=row.get('platformPostId')
        if local:clean(local,'发布任务号')
        if public:clean(public,'平台作品号')
        if local and public:need(aliases.setdefault((m,local),public)==public,'同一发布任务关联多个作品号')
    for row in data:
        m=site(row['market'])
        link=row.get('postId')
        post=row.get('platformPostId') or aliases.get((m,link)) or link
        if post:by_asset[(m,clean_handle(row['username']),row['videoId'])].add(post)
    for row in data:
        market=site(row['market'])
        video=tag(row['videoId'])
        user=clean_handle(row['username'])
        local=row.get('postId')
        post=row.get('platformPostId') or aliases.get((market,local)) or local
        if not post:
            known=by_asset.get((market,user,video),set())
            need(len(known)<=1,'同一成片有多个发布号，缺编号的记录无法归属')
            if known:post=next(iter(known))
        if post:need(isinstance(post,str),'发布编号请保留为文本')
        script=row.get('scriptId') or mapping.get(video) or row.get('promptKey')
        if row.get('scriptId') and mapping.get(video):need(script==mapping[video],'脚本与发布回执不一致')
        if script:script=clean(script,'脚本编号',150)
        fetched=timestamp(row.get('fetchedAt'))
        status=str(row.get('remoteStatus') or row.get('status') or '').upper()
        valid=status in ('PUBLISHED','COMPLETED','SUCCESS')
        value=row.get('play')
        play=integer(value,'播放量',0,10**12) if valid and value not in (None,'') and not row.get('error') else None
        level='待核实' if play is None else '600+' if play>=600 else '400–599' if play>=400 else '低于400'
        item={'market':market,'videoId':video,'username':user,'postId':post or '','scriptId':script or '',
              'status':status,'fetchedAt':fetched,'play':play,'level':level,
              'source':'任务单' if row.get('scriptId') else '分发回执' if mapping.get(video) else '工作台内容指纹' if script else '未归因'}
        key=(market,post) if post else (market,user,video)
        if key in latest:
            prev=latest[key]
            need((prev['username'],prev['videoId'],prev['scriptId'])==(user,video,script or ''),'同一作品归属冲突')
            need(fetched!=prev['fetchedAt'] or prev==item,'同一作品同时间存在冲突数据')
            if fetched<=prev['fetchedAt']:continue
        latest[key]=item
    rows=sorted(latest.values(),key=lambda r:(r['play'] is None,-(r['play'] or 0),r['videoId']))
    groups=defaultdict(list)
    for r in rows:
        if r['scriptId']:groups[(r['market'],r['scriptId'])].append(r['play'])
    scripts=[]
    for (market,k),v in groups.items():
        a=[n for n in v if n is not None]
        scripts.append({'market':market,'scriptId':k,'total':len(v),'verified':len(a),'unknown':len(v)-len(a),
                        'high600':sum(n>=600 for n in a),'over400':sum(n>=400 for n in a),
                        'median':median(a) if a else None,'max':max(a) if a else None,
                        'suggestion':'优先复刻' if any(n>=600 for n in a) else '保留观察' if any(n>=400 for n in a) else '待补数据' if not a else '继续测试'})
    scripts.sort(key=lambda r:(-r['high600'],-r['over400'],-(r['median'] or 0),r['scriptId']))
    return rows,scripts

def stats(ctx):
    j=ctx.job
    mode=j.get('operation','import')
    need(mode in ('import','cache','refresh'),'复盘方式无效')
    refreshed=None
    if mode=='import':
        need(not ctx.online and not ctx.approval,'导入统计不联网')
        data=ctx.rows('rows')
    else:
        need(ctx.online,'请使用 --online 连接本人工作台')
        market='all' if j.get('market')=='all' else site(j.get('market'))
        if mode=='refresh':
            order=j.get('order','recent')
            need(order in ('play','oldest','recent'),'刷新顺序错误')
            scope={'market':market,'limit':integer(j['limit'],'刷新条数',1,60),'order':order}
            if not ctx.authorize('允许复盘刷新',scope):
                return {'state':'外部查询可能计费，待核对刷新范围','scope':scope}
            refreshed=ctx.once('stats',ctx.request,scope,lambda:call(ctx,'refresh',confirm=True,**scope))
        data=call(ctx,'stats',market=market)['rows']
    rows,scripts=aggregate(data,{} if mode=='import' else traces())
    ctx.export('作品分级',rows,True)
    ctx.export('脚本复盘',scripts,True)
    ctx.export('复刻候选',[r for r in rows if r['scriptId'] and r['play'] is not None and r['play']>=400],True)
    return {'state':'已按作品去重，分市场统计','count':len(rows),'scripts':scripts,'source':mode,'refresh':refreshed,
            'high600':sum(r['level']=='600+' for r in rows),'unknown':sum(r['play'] is None for r in rows),
            'over400':sum((r['play'] or 0)>=400 for r in rows),'unattributed':sum(not r['scriptId'] for r in rows)}
