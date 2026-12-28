"""Use the same four-tab template and the same write/readback functions as entry 07."""
from contextlib import redirect_stdout
from io import StringIO
import json,hashlib
from .core import need,clean,dump,load,now,digest,tag,site
import feishu

def sheet_stage(ctx,job):
    market=job.get('market')
    need(market in ('us','eu'),'利润表选 us 或 eu。eu 会为四个国家分别安排一行')
    rows=job['items'] if not isinstance(job.get('items'),str) else None
    if rows is None:
        path=ctx.path(job['items'])
        items=feishu.load_file(path)
    else:items=feishu.products(rows)
    source=job.get('photos')
    images=None
    if source:
        need(job.get('imageRights') is True,'只上传本人已授权的商品图片')
        if source=='prepared':
            need(rows is None,'请在 items 引用准备好的 JSON 文件')
            images=feishu.image_sources(path,items)
        elif source=='rows':
            need(rows and len(rows)==len(items),'需要每个规格的图片路径')
            images={key:ctx.path(row['image']) for (key,_),row in zip(items,rows)}
        else:raise ValueError('photos 仅支持 rows、prepared 或空白')
    if not ctx.online:
        name,countries,start,_=feishu.MARKETS[market]
        output=[{'sku':key,'name':name,'country':c,'photo':bool(images)} for key,name in items for c in countries]
        if images:
            for p in images.values():feishu.checked_image(p)
        ctx.export('利润表待填',output,True)
        return None,None,{'rows':output,'count':len(output),'state':'离线展开市场，尚未读取云表。第 '+str(start)+' 行起才放真实商品'}
    token=feishu.workbook_id(ctx.config.get('运营台飞书表链接',''))
    preview=feishu.preview(token,market,items)
    title,sid,plan,skip=preview
    if job.get('title'):need(job['title']==title,'目标工作簿名称已变化')
    proofs=feishu.photo_plan(images,plan)
    code=hashlib.sha256(json.dumps([token,market,preview,proofs],ensure_ascii=False).encode()).hexdigest()[:8]
    rows=[{'row':i,'sku':key,'name':name,'country':country,'imageHash':(proofs.get(key) or [''])[0]} for i,key,name,country in plan]
    ctx.export('飞书目标行',rows,True)
    summary={'document':title,'suffix':token[-5:],'sheet':feishu.MARKETS[market][0],'skipped':skip,'rows':rows,'count':len(rows),
             'state':'只追加新行，待授权' if rows else '目标已存在，未写入'}
    if not rows:return None,None,summary
    scope={'document':digest(token),'sheet':digest(sid),'rows':rows,'title':title,'skip':skip}
    def commit():
        def apply():
            with redirect_stdout(StringIO()):
                feishu.sync(token,market,items,approval=code,files=images)
            after=feishu.preview(token,market,items)
            need(after[1]==sid and not after[2],'飞书追加需核对，不会重复发起')
            return {'verified':True,'written':len(rows),'at':now()}
        result=ctx.once('sheet',[digest(token),sid,sorted((r['sku'],r['country']) for r in rows)],scope,apply)
        summary.update(state='已写入并回读商品与图片' if proofs else '已写入并回读商品',receipt=result)
        return summary
    return scope,commit,summary

def sheets(ctx):
    scope,commit,summary=sheet_stage(ctx,ctx.job)
    if scope and ctx.authorize('启用飞书同步',scope):return commit()
    return summary
