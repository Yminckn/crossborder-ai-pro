"""Offline inventory cross-check and fact-bound listing materials. Never creates credentials or compliance claims."""
from __future__ import annotations
from decimal import Decimal
from html import escape
from io import BytesIO
from pathlib import Path
import re,unicodedata
from .core import need,clean,stamp,number,money,safe_replace,dump,now
from .discovery import features,similarity,source_id
from .reports import html,table,href

BUCKETS=('在售','下架','草稿','采集箱','放弃库')
def words(s):
    return set(re.findall(r'[a-z0-9]{2,}|[\u4e00-\u9fff]',unicodedata.normalize('NFKC',s).casefold()))
def plain(s,brands):
    text=clean(s,'英文商品事实',240)
    for b in sorted(brands,key=len,reverse=True):
        text=re.sub(r'(?<!\w)'+re.escape(clean(b,'待移除品牌',80))+r'(?!\w)','',text,flags=re.I)
    text=' '.join(text.split()).strip('-,. /')
    need(text and not any(t in text.lower() for t in ('http://','https://','<script','javascript:')),'可核实的商品事实不足')
    need(not re.search(r'\b(best|number one|100% guaranteed|certified|cures?|guaranteed|no\. ?1)\b',text,re.I),'请移除无法从产品资料核对的绝对化或资质表述')
    return text

def inspect(ctx,q,items):
    matches=[]
    seed=source_id(q['url'])[:2] if q.get('url') else None
    features_ref=[features(ctx.path(p)) for p in q.get('images',[])]
    need(len(features_ref)<=4 and (seed or features_ref),'提供有效链接或一至四张图')
    terms=words(q.get('title',''))
    for r in items:
        b=clean(r['bucket'],'资料库',12)
        need(b in BUCKETS,'请按在售、下架、草稿、采集箱或放弃库归类')
        key=clean(r['id'],'记录编号',140)
        exact=bool(seed and r.get('url') and seed==source_id(r['url'])[:2])
        token=words(r.get('title',''))
        overlap=round(100*len(terms & token)/max(1,len(terms|token)),1)
        score=None
        if r.get('image') and features_ref:
            image=features(ctx.path(r['image']))
            score=round(max(similarity(f,image) for f in features_ref),2)
        if exact or (score is not None and score>=72) or overlap>=45:
            matches.append({'id':key,'bucket':b,'title':r.get('title',''),'sameSource':exact,
               'similarity':score,'titleOverlap':overlap,'evidence':'同来源号' if exact else '图片或标题接近，待核对','image':r.get('image','')})
    matches.sort(key=lambda r:(not r['sameSource'],-(r['similarity'] or 0),-r['titleOverlap']))
    return matches

def size_chart(ctx,rows):
    if not rows:return []
    records=[]
    for r in rows:
        uk=clean(r['uk'],'英国标码',22)
        eu=clean(r['eu'],'欧盟标码',22)
        metric=number(r['cm'],'实测厘米',.01,500)
        inches=money(metric/Decimal('2.54'))
        records.append({'UK':uk,'EU':eu,'cm':str(metric),'in':inches,'evidence':clean(r['evidence'],'尺码来源凭据',250)})
    need(len(set((r['UK'],r['EU']) for r in records))==len(records),'同一组英欧尺码重复')
    need(len(records)<=120,'请按商品拆分尺码表')
    ctx.export('英欧尺码核对',records,True)
    from PIL import Image,ImageDraw,ImageFont
    import os
    font=Path(os.environ.get('WINDIR',r'C:\Windows'))/'Fonts'/'arial.ttf'
    def face(n):
        try:return ImageFont.truetype(str(font),n)
        except OSError:return ImageFont.load_default(size=n)
    header,body=face(39),face(29)
    img=Image.new('RGB',(1080,248+68*len(records)),'white')
    draw=ImageDraw.Draw(img)
    draw.rectangle((0,0,1080,96),fill='#12353c')
    draw.text((45,23),'Size guide',font=header,fill='white')
    for i,k in enumerate(['UK','EU','cm','in']):
        x=44+i*255
        draw.text((x,119),k,font=body,fill='#006653')
    for i,row in enumerate(records):
        y=172+i*68
        if i%2==0:draw.rectangle((32,y,1048,y+68),fill='#edf5f3')
        for j,k in enumerate(['UK','EU','cm','in']):
            need(draw.textlength(row[k],font=body)<244,'尺码内容过长，请拆成短标码')
            draw.text((44+j*255,y+14),row[k],font=body,fill='#112d3a')
    draw.text((44,img.height-54),'Use the measurements for this item only.',font=face(23),fill='#647676')
    buf=BytesIO()
    img.save(buf,format='PNG')
    safe_replace(ctx.out/'Size-guide.png',buf.getvalue())
    return records

def sourcing(ctx):
    need(not ctx.online and not ctx.approval,'五库核对与资料整理在本机执行')
    j=ctx.job
    rows=ctx.rows('inventory',empty=True)
    scanned={}
    for s in j.get('snapshots',[]):
        b=s['bucket']
        need(b in BUCKETS and b not in scanned,'库名错误或重复')
        stamp(s['at'])
        total=sum(1 for v in rows if v['bucket']==b)
        need(str(total)==str(s['total']),'快照明细条数不匹配 '+b)
        scanned[b]={'at':s['at'],'total':total}
    missing=[b for b in BUCKETS if b not in scanned]
    materials_only=not rows and not scanned and bool(j.get('listing') or j.get('sizes') or j.get('documents'))
    matches=[] if materials_only else inspect(ctx,j['query'],rows)
    ctx.export('五库查重',matches,True)
    info=j.get('listing')
    document=None
    if info:
        brands=info.get('removeTerms',[])
        need(isinstance(brands,list),'列出确认可移除的品牌或营销词')
        need(info.get('unbrandedConfirmed') is True,'仅对已确认的无品牌商品整理中性文案，不得修改真实品牌归属')
        name=plain(info['product'],brands)
        features_en=[plain(s,brands) for s in info['facts']]
        need(1<=len(features_en)<=10,'提供一至十项核实后的英文商品事实')
        title=name
        for x in features_en:
            if len(title)+len(x)+3<=150 and x.casefold() not in title.casefold():title+=' - '+x
        need(len(title)<=150,'基础名称过长')
        desc='<p>'+escape(name)+'</p><ul>'+''.join('<li>'+escape(x)+'</li>' for x in features_en)+'</ul>'
        document={'title':title,'description':desc,'evidence':clean(info.get('evidence'),'商品事实来源',600),'state':'待人工复核'}
        dump(ctx.out/'英文商品资料.json',document)
    sizes=size_chart(ctx,ctx.rows('sizes',True) if 'sizes' in j else [])
    proofs=[]
    for r in j.get('documents',[]):
        path=ctx.path(r['file'])
        need(path.suffix.lower() in ('.jpg','.png','.pdf','.jpeg','.webp'),'请提供本人真实资质原件')
        proofs.append({'document':clean(r['name'],'资料名称'),'file':path.name,'sha256':ctx.files[str(path)],
                       'market':clean(r['market'],'适用站点',24),'state':'仅登记原件，需人工核实有效性和店铺资格'})
    if proofs:ctx.export('资质材料清单',proofs,True)
    state='发现同源记录，暂停新建' if any(m['sameSource'] for m in matches) else '存在相似候选，请对图' if matches else '本次资料中未命中'
    if materials_only:state='本次仅整理上架资料，未执行查重。'
    elif missing:state+='。缺少完整快照　'+'、'.join(missing)
    body='<p class="warn">'+escape(state)+'</p>'+table(matches,'bucket id title evidence similarity titleOverlap')
    if document:body+='<section><b>'+escape(document['title'])+'</b>'+document['description']+'</section>'
    if sizes:body+='<section><img alt="Size guide" src="Size-guide.png"></section>'
    safe_replace(ctx.out/'上架资料审阅.html',html('商品查重与资料核对','本地资料',body))
    return {'state':state,'scanned':scanned,'missing':missing,'matches':matches,'listing':document,'sizes':len(sizes),
            'documents':proofs,'allowAutoPublish':False}
