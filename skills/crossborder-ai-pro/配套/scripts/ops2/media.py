"""Opt-in transfer from an owner's direct HTTPS URL, then auditable local frame sheets."""
import hashlib, http.client, ipaddress, os, socket, ssl, tempfile, re, time, urllib.parse, subprocess
from pathlib import Path
from .core import need,https,tag,integer,clean,number,now,filehash,dump,load,digest,safe_replace
from .research import inspect_media,breakdown
from .editor import ff

def direct_link(url,allowed):
    u=https(url)
    name=u.hostname.lower()
    need(re.fullmatch('[a-z0-9][a-z0-9.-]{1,230}',name) and '.' in name and not name.endswith('.') and name in allowed,
         '只允许本机列表中明确指定的本人素材域名')
    need(not u.fragment and not u.query and re.fullmatch(r'/[A-Za-z0-9/_%.+-]+\.mp4',u.path,re.I),
         '请提供本人无需登录、无参数的原始 MP4 链接，平台作品页请先换成有权使用的本地原片')
    need(not name.endswith(('.local','.internal','.test','.invalid','.onion','.localhost','.lan')) and
         not any(name==s or name.endswith('.'+s) for s in ('tiktok.com','youtube.com','youtu.be','douyin.com','googlevideo.com')),'仅对本人素材站提供直链导入')
    return u

def download(u,destination,limit,expected):
    infos=socket.getaddrinfo(u.hostname,443,type=socket.SOCK_STREAM)
    ips=[ipaddress.ip_address(r[4][0]) for r in infos]
    need(ips and all(a.is_global and not a.is_multicast and not a.is_reserved and not a.is_unspecified and
            not getattr(a,'ipv4_mapped',None) for a in ips),'素材站点需为公共 HTTPS 服务')
    class FixedHost(http.client.HTTPSConnection):
        def connect(self):
            conn=socket.create_connection((str(ips[0]),443),timeout=25)
            try:self.sock=ssl.create_default_context().wrap_socket(conn,server_hostname=u.hostname)
            except Exception:
                conn.close()
                raise
    client=FixedHost(u.hostname,443,timeout=25)
    need(not destination.exists(),'保留原文件，请核对已有回执')
    temp=None
    try:
        client.request('GET',u.path,headers={'Accept':'video/mp4','User-Agent':'CrossborderAI/2.1.2 owner-media'})
        data=client.getresponse()
        need(data.status==200 and data.headers.get_content_type() in ('video/mp4','application/octet-stream'),'请使用无需重定向的授权原文件')
        n=int(data.getheader('Content-Length','0'))
        need(0<=n<=limit,'素材超过单文件上限')
        size=0
        until=time.monotonic()+1200
        h=hashlib.sha256()
        with tempfile.NamedTemporaryFile(suffix='.mp4',dir=destination.parent,delete=False) as out:
            temp=Path(out.name)
            while True:
                buf=data.read(1024*1024)
                if not buf:break
                size+=len(buf)
                need(size<=limit and time.monotonic()<=until,'文件过大或处理超时')
                if size==len(buf):need(buf[4:8]==b'ftyp','资源未识别为 MP4')
                out.write(buf)
                h.update(buf)
        need(size>0 and (n==0 or n==size) and (not expected or h.hexdigest()==expected),'原片长度或摘要不符')
        info=inspect_media(temp)
        temp.rename(destination)
        return {'sha256':h.hexdigest(),'bytes':size,'file':str(destination),'at':now(),**info}
    finally:
        client.close()
        if temp and temp.is_file():temp.unlink()

def media(ctx):
    items=ctx.rows('items')
    need(1<=len(items)<=25,'每次导入 1–25 个自有原片')
    allowed=ctx.config.get('允许原片域名') or []
    need(isinstance(allowed,list),'请在本机设置中填写允许的本人素材域名')
    size=integer(ctx.job.get('limitMB',128),'单文件大小上限',1,500)
    targets=[]
    for r in items:
        need(r.get('authorized') is True and r.get('musicCleared') is True,'请确认属于本人、原声有权使用且不包含受保护音乐')
        proof=clean(r.get('evidence'),'授权依据',600)
        u=direct_link(r['url'],allowed)
        expected=r.get('sha256','')
        need(not expected or re.fullmatch('[0-9a-f]{64}',expected),'请输入完整小写 SHA-256 或留空')
        targets.append({'id':tag(r['id']),'url':u.geturl(),'sha256':expected,'evidence':proof})
    need(len({r['id'].lower() for r in targets})==len({r['url'] for r in targets})==len(items),'同批文件名或直链重复')
    plan={'items':targets,'perFileMB':size,'state':'仅使用获授权的自有原片，不处理平台水印'}
    if not ctx.authorize('允许导入原片',plan):return plan
    import pro
    for tool in ('ffmpeg','ffprobe'):pro.need(tool)
    files=[]
    for t in targets:
        u=direct_link(t['url'],allowed)
        path=ctx.out/('media-'+t['id']+'.mp4')
        if not path.exists():data=download(u,path,size*1024*1024,t['sha256'])
        else:
            prior=load(ctx.out/(t['id']+'-原片.json'))
            need(filehash(path)==prior['sha256'] and prior['url']==t['url'],'文件已变更，请核实原片')
            data=prior
        entry={**data,'url':t['url'],'id':t['id']}
        dump(ctx.out/(t['id']+'-原片.json'),entry)
        story=breakdown(path,ctx.out/('shots-'+t['id']),[])
        files.append({**entry,'storyboard':story['directory']})
        ctx.export('自有原片清单',files,True)
    return {'count':len(files),'files':files,'state':'原始字节、摘要和逐秒联系表已保留'}

def review(ctx):
    """100 samples are not a certification. Mark suggested exclusions with timecodes and reasons."""
    need(not ctx.online and not ctx.approval,'审片只读本地视频')
    j=ctx.job
    need(j.get('authorized') is True,'仅处理获准使用的本地视频')
    source=ctx.path(j['file'])
    need(source.suffix.lower() in ('.mp4','.mov','.webm','.mkv','.m4v'),'请选择本人可使用的视频原片')
    info=inspect_media(source)
    dur=info['duration']
    n=integer(j.get('frames',100),'审片画面数',10,400)
    need(dur<=1800,'长视频请先按 30 分钟分段')
    fd=ctx.out/'review'
    fd.mkdir(exist_ok=True)
    ff(['-v','error','-i',source,'-map','0:v:0','-an','-vf',f'fps={n/dur:.10f}:start_time=0:round=up,scale=160:234:force_original_aspect_ratio=decrease,pad=160:234:(ow-iw)/2:(oh-ih)/2',
        '-frames:v',str(n),'-fps_mode','vfr','shot-%04d.png'],fd)
    from PIL import Image,ImageDraw
    frames=[]
    for i in range(n):
        if i%20==0:
            page=Image.new('RGB',(850,1064),'#122a33')
            draw=ImageDraw.Draw(page)
        name=fd/('shot-%04d.png'%(i+1))
        need(name.exists(),'未取得全部抽样画面，请减小抽帧数或核对媒体')
        left=i%5*170+5
        top=(i%20)//5*266+5
        with Image.open(name) as img:page.paste(img,(left,top))
        ts=round((i+.5)*dur/n,3)
        draw.text((left+4,top+239),f'{i+1:03}     {ts:07.3f} s',fill='white')
        if (i+1)%20==0 or i==n-1:page.save(ctx.out/('审片-%02d.jpg'%(i//20+1)),quality=93)
        frames.append({'sample':i+1,'approxSeconds':ts,'page':i//20+1,'cell':i%20+1,'decision':'待目视','note':''})
    ctx.export('目视检查单',frames,True)
    keys=[]
    for i,value in enumerate(j.get('keySeconds',[])):
        need(i<24,'最多 24 张商品结构参考帧')
        sec=float(number(value,'结构参考秒数',0,max(0,dur-.05)))
        output=ctx.out/f'结构原帧-{i+1:02d}.png'
        ff(['-v','error','-ss',str(sec),'-i',source,'-frames:v','1','-map','0:v:0','-an',output],ctx.out)
        need(output.is_file(),'原比例结构帧提取失败')
        keys.append({'at':sec,'file':str(output),'sha256':filehash(output)})
    exclude=sorted(j.get('exclude',[]),key=lambda x:float(x['start']))
    keep=[]
    start=0.0
    for cut in exclude:
        a,b=float(cut['start']),float(cut['end'])
        need(start<=a<b<=dur and clean(cut.get('reason'),'剔除理由'),'剔除区间重叠或超界')
        if a>start:keep.append({'start':start,'end':a})
        start=b
    if start<dur:keep.append({'start':start,'end':dur})
    need(keep,'剔除后没有片段')
    dump(ctx.out/'保留镜头.json',keep)
    return {'state':'抽样完成，请逐页目视。下方镜头单只按明确标注的区间裁剪','samples':len(frames),
        'source':filehash(source),'structure':keys,'retained':keep,**info}
