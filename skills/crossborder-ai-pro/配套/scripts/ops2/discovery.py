"""Offline multi-image matching and optional public metadata lookup. No media downloads."""
from collections import defaultdict
import hmac, ipaddress, json, os, re
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import build_opener,HTTPRedirectHandler,Request
from .core import need,site,https,clean,exact,now,integer,digest,dump
from .shops import link_id

def source_id(url):
    u=https(url)
    if u.hostname in ('detail.1688.com','m.1688.com','detail.m.1688.com'):
        m=re.fullmatch(r'/offer/(\d{6,22})\.html/?',u.path)
        need(m,'1688 请使用含完整商品号的详情链接')
        return '1688',m.group(1),'https://detail.1688.com/offer/'+m.group(1)+'.html'
    if u.hostname in ('www.tiktok.com','tiktok.com'):
        m=re.fullmatch(r'/shop/(?:[a-z]{2}/)?pdp/(?:[^/]+/)?(\d{15,22})/?',u.path)
        need(m,'请给出 TikTok Shop 详情页')
        return 'tiktok',m.group(1),'https://www.tiktok.com'+u.path
    market,i=link_id(url)
    return 'tiktok',i,'https://shop.tiktok.com/'+market+'/pdp/'+i

def features(p):
    try:
        from PIL import Image,ImageOps
    except ImportError:raise ValueError('图片匹配需要安装 Pillow') from None
    with Image.open(p) as im:
        need(im.width*im.height<=40000000,'请将单图控制在 4000 万像素以内')
        im=ImageOps.exif_transpose(im).convert('RGB')
        small=im.resize((9,8),Image.Resampling.LANCZOS).convert('L')
        pixels=list(small.get_flattened_data() if hasattr(small,'get_flattened_data') else small.getdata())
        bits=sum(int(pixels[y*9+x]>pixels[y*9+x+1])<<(y*8+x) for y in range(8) for x in range(8))
        rgb=im.resize((4,4),Image.Resampling.BOX).tobytes()
        return bits,rgb

def similarity(a,b):
    structure=(a[0]^b[0]).bit_count()/64
    color=sum(abs(i-j) for i,j in zip(a[1],b[1]))/(255*len(a[1]))
    return round(100*(1-0.52*structure-0.48*color),2)

def tier_quotes(rows,quantity,candidates):
    from .core import money,amount
    need(quantity>0,'请填写本次采购件数')
    grouped=defaultdict(list)
    for r in rows:
        kind,oid,link=source_id(r['url'])
        need(kind=='1688' and oid in candidates,'报价必须对应本次候选中的 1688 链接')
        sku=clean(r['sourceSkuId'],'来源规格号')
        name=clean(r['variant'],'规格名')
        minimum=integer(r['minQty'],'起订数量',1)
        unit=amount(r['priceCNY'],'阶梯单价',.01)
        freight=amount(r['freightCNY'],'当前数量的国内总运费')
        proof=clean(r['evidence'],'供应商报价或核价凭据',400)
        grouped[(oid,sku)].append((minimum,unit,freight,proof,name,link))
    result=[]
    for (oid,sku),tiers in grouped.items():
        need(len({v[0] for v in tiers})==len(tiers) and len({r[4] for r in tiers})==1,'同规格存在重叠阶梯或规格描述不一致')
        usable=sorted(x for x in tiers if x[0]<=quantity)
        m,price,fee,proof,name,url=usable[-1] if usable else min(tiers)
        total=price*quantity+fee
        result.append({'productId':oid,'sourceSkuId':sku,'variant':name,'url':url,'qty':quantity,'minQty':m,
            'unitCNY':money(price) if usable else None,'freightCNY':money(fee) if usable else None,
            'totalCNY':money(total) if usable else None,'averageCNY':money(total/quantity) if usable else None,
            'state':'待确认款式及库存' if usable else '未到起订量','evidence':proof})
    return sorted(result,key=lambda r:(r['totalCNY'] is None,amount(r['totalCNY'] or '0')))

def compare_photos(ctx,queries,matches,quotes):
    from .reports import html,e,href,table
    from .core import safe_replace
    from PIL import Image
    from pathlib import Path
    def image(path):
        p=ctx.path(path)
        with Image.open(p) as im: ext={'PNG':'.png','JPEG':'.jpg','WEBP':'.webp','GIF':'.gif'}.get(im.format)
        if not ext or p.stat().st_size>12*1024**2:return '<span>请打开原始图片核对</span>'
        target=ctx.out/'对照原图'/(ctx.files[str(p)]+ext)
        if not target.exists():safe_replace(target,p.read_bytes())
        rel=href(target.relative_to(ctx.out))
        return '<a href="'+rel+'"><img style="width:180px;height:165px;object-fit:contain;background:white" loading="lazy" src="'+rel+'" alt="商品对照"></a>'
    info='<p class="warn">下方图片只用于人工核对。打分不代表同款，也不证明供应商有货或允许使用图片。报价以导入的凭据为准。</p>'
    info+='<section><b>目标商品</b><div>'+''.join(image(q) for q in queries)+'</div></section>'
    if quotes:
        info+='<h2>指定数量的采购价对比</h2>'+table(quotes,'productId variant qty minQty unitCNY freightCNY totalCNY averageCNY state')
    for i,r in enumerate(matches[:20],1):
        info+='<section><b>'+str(i)+'　'+e(r['title'])+'</b><p>'+e(r['platform'])+'　相似分 '+e(r['score'])+'　'
        if not ctx.demo:info+='<a href="'+e(r['url'])+'" rel="noreferrer noopener" target="_blank">查看商品来源</a>'
        else:info+='模拟商品 '+e(r['productId'])
        info+='</p><div>'+''.join(image(v) for v in r['candidateImages'][:4])+'</div></section>'
    safe_replace(ctx.out/'图片货源对照.html',html('货源对照与采购核价','本地核对',info))

def photos(ctx):
    j=ctx.job
    need(not ctx.online and not ctx.approval,'本地找图无需联网或提交')
    photos=j['images']
    need(isinstance(photos,list) and 1<=len(photos)<=4,'指定 1–4 张本机图片')
    queries=[features(ctx.path(x)) for x in photos]
    groups=defaultdict(list)
    for r in ctx.rows('catalog'):
        kind,oid,link=source_id(r['url'])
        samples=r.get('images') or [r.get('image')]
        need(isinstance(samples,list),'每行 image 写一张图片路径，images 写路径数组')
        for f in samples:
            ref=features(ctx.path(f))
            groups[kind,oid,link].append((r,ref,f))
    matches=[]
    for (kind,oid,link),entries in groups.items():
        scores=[max(similarity(q,f) for _,f,_ in entries) for q in queries]
        matches.append({'platform':kind,'productId':oid,'url':link,'title':entries[0][0].get('title',''),
            'score':round(sum(scores)/len(scores),2),'byImage':scores,'variants':len(entries),
            'candidateImages':[f for _,_,f in entries],'state':'待人工核对款式、材质和规格'})
    matches.sort(key=lambda r:(-r['score'],r['url']))
    prices=[]
    if j.get('quotes'):
        prices=tier_quotes(ctx.rows('quotes'),integer(j['quantity'],'采购件数',1),{x['productId'] for x in matches if x['platform']=='1688'})
        ctx.export('阶梯询价对比',prices,True)
    matches=matches[:integer(j.get('limit',20),'候选数',1,200)]
    compare_photos(ctx,photos,matches,prices)
    ctx.export('图片货源候选',matches,True)
    return {'matches':matches,'quotes':prices,'method':'本机结构与颜色特征排序，相似分不是同款概率，不会自动认领'}

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None

def get_json(base,params,env):
    key=os.environ.get(env,'').strip()
    need(key,env+' 尚未配置。请仅在本机设置，不要写入任务单')
    auth='api_key' if env=='SERPAPI_KEY' else 'key'
    url=base+'?'+urlencode({**params,auth:key})
    try:
        with build_opener(NoRedirect).open(Request(url,headers={'Accept':'application/json'}),timeout=40) as r:
            raw=r.read(8*1024*1024+1)
            need(len(raw)<=8*1024*1024,'结果过大')
            data=json.loads(raw)
    except Exception:
        raise ValueError('检索未返回可解析结果，请在服务商核对权限、配额和本次请求') from None
    need(isinstance(data,dict) and 'error' not in data,'检索服务返回错误，请核对权限或额度')
    return data

def film_id(url):
    u=https(url)
    if u.hostname in ('www.tiktok.com','tiktok.com','m.tiktok.com'):
        m=re.fullmatch(r'/@[^/]+/video/([0-9]{12,25})/?',u.path)
        need(m,'请使用含作者与视频号的 TikTok 链接')
        return 'tiktok',m.group(1)
    if u.hostname in ('www.youtube.com','m.youtube.com','youtube.com','youtu.be'):
        code=(parse_qs(u.query).get('v') or [''])[0] if u.path=='/watch' else u.path.rstrip('/').split('/')[-1]
        need(re.fullmatch(r'[a-zA-Z0-9_-]{11}',code),'请提供完整 YouTube 视频链接')
        return 'youtube',code
    raise ValueError('仅接收 TikTok 或 YouTube 的作品页')

def public_picture(s):
    u=https(s)
    need('.' in u.hostname and not u.hostname.endswith(('.local','.localhost','.internal','.lan','.home'))
         and not u.query and not u.fragment,'请使用已公开且无临时签名的图片地址')
    try:ipaddress.ip_address(u.hostname)
    except ValueError:return s
    raise ValueError('请使用公开域名')

def extract_search(data,mode):
    out=[]
    field='visual_matches' if mode=='image' else 'video_results'
    for row in data.get(field,[]):
        link=row.get('link','')
        try:
            if mode=='image':
                kind,i,link=source_id(link)
                out.append({'platform':kind,'productId':i,'url':link,'title':row.get('title','')[:180],
                    'state':'候选，待核对','observedAt':now()})
            else:
                kind,i=film_id(link)
                out.append({'platform':kind,'videoId':i,'url':link,'title':row.get('title','')[:240],
                    'creator':row.get('channel') or row.get('author') or '', 'publishedLabel':row.get('date'),
                    'observedAt':now(),'views':None,'scope':'待核实','rights':'仅供查阅'})
        except (TypeError,ValueError):continue
    return out

def youtube(query,market,limit,hours=0):
    from datetime import datetime,timedelta,timezone
    since={'publishedAfter':(datetime.now(timezone.utc)-timedelta(hours=hours)).isoformat(timespec='seconds').replace('+00:00','Z')} if hours else {}
    base='https://youtube.googleapis.com/youtube/v3/'
    response=get_json(base+'search',dict(part='snippet',type='video',regionCode=market.upper(),
                       maxResults=limit,order='viewCount',q=query,**since),'YOUTUBE_DATA_API_KEY')
    ids=[r['id']['videoId'] for r in response.get('items',[])]
    if not ids:return []
    details=get_json(base+'videos',dict(part='snippet,statistics',id=','.join(ids)),'YOUTUBE_DATA_API_KEY')
    results=[]
    for r in details.get('items',[]):
        s=r['snippet']
        if r.get('id') not in ids:continue
        views=r.get('statistics',{}).get('viewCount')
        results.append({'platform':'youtube','videoId':r['id'],'url':'https://www.youtube.com/watch?v='+r['id'],
            'creator':s.get('channelTitle'),'title':s.get('title'),'publishedAt':s.get('publishedAt'),
            'views':int(views) if views is not None else None,'observedAt':now(),'scope':'待核实','rights':'仅供查阅'})
    return results

def discover(ctx):
    j=ctx.job
    mode=j['kind']
    need(mode in ('image','video','youtube'),'搜索类型为 image、video 或 youtube')
    region=site(j.get('market','us'))
    limit=integer(j.get('limit',20),'条数',1,50)
    hours=integer(j.get('sinceHours',0),'回看小时数',0,24*365)
    need(not hours or mode=='youtube','精确按发布时间检索仅限 youtube，其他来源可导入带时区的发布时间再筛选')
    env='YOUTUBE_DATA_API_KEY' if mode=='youtube' else 'SERPAPI_KEY'
    if mode=='image':
        qs=[public_picture(x) for x in j['imageUrls']]
        need(1<=len(qs)<=4 and len(set(qs))==len(qs),'需要一至四个不重复的公开图片地址')
        need(j.get('ownsImages') is True,'仅可发送经授权的公开图链接')
    else:qs=[clean(j['query'],'关键词',200)]
    plan={'provider':'YouTube Data API' if mode=='youtube' else 'SerpApi','mode':mode,'maxCalls':2 if mode=='youtube' else len(qs),
          'queries':qs,'sinceHours':hours,'market':region,'quota':'需本人的服务配额，可能计费。仅取元数据'}
    if not ctx.authorize('允许联网检索',plan):return plan
    need(os.environ.get(env,'').strip(),'本机需配置 '+env)
    matches={}
    for i,q in enumerate(qs):
        def search():
            if mode=='youtube':return {'rows':youtube(q,region,limit,hours)}
            params={'engine':'google_lens','url':q,'type':'visual_matches'} if mode=='image' else {
                'engine':'google_videos','q':q+' (site:tiktok.com OR site:youtube.com)','gl':region,'hl':'en'}
            return {'rows':extract_search(get_json('https://serpapi.com/search.json',params,env),mode)}
        data=ctx.once('web',[ctx.request,i],plan,search)
        for v in data['rows']:matches[v['platform'],v.get('videoId') or v['productId']]=v
    rows=list(matches.values())[:limit]
    ctx.export('检索候选',rows,True)
    return {**plan,'matches':rows}
