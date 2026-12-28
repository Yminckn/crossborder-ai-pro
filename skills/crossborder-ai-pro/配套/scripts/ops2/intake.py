"""Transfer verified edits into this user's local workbench, without approving or scheduling them."""
import re
import pro
from .core import need,site,clean,tag,load,dump,filehash
from .production import bridge
from .research import inspect_media

def intake(ctx):
    need(not ctx.demo,'示例成片不可导入正式工作台')
    j=ctx.job
    items=ctx.rows('items')
    need(1<=len(items)<=100,'每批 1–100 条本地成片')
    records=[]
    seen=set()
    for row in items:
        movie=ctx.path(row['video'])
        need(movie.suffix.lower()=='.mp4' and 0<movie.stat().st_size<=120*1024*1024,'本入口只接收 120 MiB 以内的 MP4')
        sha=ctx.files[str(movie)]
        need(sha==row['sha256'],'成片与精剪回执摘要不符，停止入库')
        need(sha not in seen,'同一批重复成片，请核对')
        seen.add(sha)
        script=tag(row['scriptId'])
        name=clean(row['product'],'商品名称',200)
        need(name not in ('未命名产品','未分类') and not any(c in name for c in '\r\n\t'),'请填写真实商品名')
        need(row.get('authorized') is True and row.get('musicCleared') is True,'请先核实视频与音频的使用权')
        inspect_media(movie)
        records.append({'video':str(movie),'market':site(row['market']),'sha256':sha,'scriptId':script,'product':name})
    result={'count':len(records),'state':'本机入库预览，导入后仍需人工审片，不发往平台','items':records,'published':False}
    if not ctx.online:
        need(not ctx.approval,'预览不需要核对码')
        return result
    if not ctx.authorize('允许成片入库',records):return result
    receipts=[]
    for r in records:
        def send():
            return bridge('distribution.mjs',{'mode':'import','online':True,'confirm':True,'clip':r},ctx.config,timeout=1260)
        ret=ctx.once('intake',[r['market'],r['product'],r['sha256']],{k:v for k,v in r.items() if k!='video'},send)
        key=ret['videoId']
        need(re.fullmatch('EXT-[A-F0-9]{12}',key),'返回了未知的外部成片编号')
        meta=load(pro.VIDEO/'meta'/(key+'.json'))
        target=pro.VIDEO/'output'/(key+'.mp4')
        need(meta.get('id')==key and meta.get('source')=='external_upload' and
             meta.get('source_sha256')==r['sha256'] and meta.get('market')==r['market'] and
             meta.get('product')==r['product'] and filehash(target)==ret['sha256'],'入库记录或成片已变化，请重新审片')
        rec={**ret,'scriptId':r['scriptId'],'market':r['market'],'product':r['product'],'verified':True,
             'sourceHash':r['sha256'],'video':str(target),'state':'已有成片，保留原审核标记' if ret.get('alreadyApproved') else '本地待审，未发布'}
        origin=ctx.base/'成片关联'/(key+'.json')
        binding={k:rec[k] for k in ('videoId','scriptId','market','sha256','sourceHash')}
        if origin.exists():need(load(origin)==binding,'同一成片已有不同脚本关联，请核对原回执')
        else:dump(origin,binding)
        receipts.append(rec)
        ctx.export('本地入库回执',receipts,True)
    draft={'action':'schedule','operation':'plan','requestId':ctx.request[:60]+'-review','template':True,
         'note':'在视频工作台逐个播放并批准需要发布的成片，填写账号与标题。需要挂车时补全对应站点的 product。',
         'accounts':[],'items':[{**{k:x[k] for k in ('videoId','market','scriptId','sha256')},'channel':'','title':''} for x in receipts]}
    dump(ctx.out/'排期待填.json',draft)
    return {**result,'state':'已写入本机工作台，未批准或发布。请在视频工作台查看原片与入库结果','items':receipts}
