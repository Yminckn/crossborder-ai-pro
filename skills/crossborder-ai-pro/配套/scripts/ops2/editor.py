"""Local deterministic EDL renderer. Source footage and original audio are never overwritten."""
from __future__ import annotations
from pathlib import Path
import json,math,re,subprocess,os
import pro
from .research import inspect_media
from .core import (need,clean,number,tag,digest,dump,load,site,integer,filehash,safe_replace)

def ff(args,folder,timeout=1800):
    base=[pro.need('ffmpeg'),'-nostdin','-hide_banner','-y','-protocol_whitelist','file,pipe,lavfi']
    try:
        proc=subprocess.run(base+list(map(str,args)),cwd=folder,capture_output=True,encoding='utf8',errors='replace',timeout=timeout)
    except subprocess.TimeoutExpired:
        raise ValueError('FFmpeg 本地处理超过 '+str(timeout)+' 秒。确认电脑没有休眠，检查原片或拆短后重跑本地剪辑。') from None
    if proc.returncode:
        safe_replace(folder/'诊断.log',proc.stderr[-5000:].encode('utf8'))
        raise ValueError('本地转码或完整解码失败，请查 '+str(folder/'诊断.log'))
    return proc.stderr

def tempo(rate):
    filters=[]
    while rate>2:
        filters.append('atempo=2')
        rate/=2
    while rate<0.5:
        filters.append('atempo=0.5')
        rate*=2
    filters.append('atempo=%.9f'%rate)
    return ','.join(filters)

def quiet_cuts(file,info,folder):
    need(info['audio'],'自动跳过停顿需要原声轨')
    text=ff(['-i',file,'-vn','-af','silencedetect=noise=-38dB:d=0.75','-f','null','-'],folder)
    ends=[float(t) for t in re.findall(r'silence_end: ([0-9.]+)',text)]
    starts=[float(t) for t in re.findall(r'silence_start: ([0-9.]+)',text)]
    parts=[]
    last=0
    for s,e in zip(starts,ends):
        if s-last>0.2:parts.append({'start':last,'end':min(s+.15,info['duration'])})
        last=e-.15
    if info['duration']-last>0.2:parts.append({'start':last,'end':info['duration']})
    need(parts and sum(x['end']-x['start'] for x in parts)>.25*info['duration'],'有效声音不足，请人工选择镜头')
    return parts

def edits(parts,duration):
    need(isinstance(parts,list) and 1<=len(parts)<=80,'每条需 1 到 80 段镜头')
    result=[]
    offset=0
    for row in parts:
        a=float(number(row['start'],'镜头开始'))
        b=float(number(row['end'],'镜头结束',0,duration+.05))
        b=min(b,duration)
        need(b-a>=.1,'镜头不足 0.1 秒或起止颠倒')
        need(not ('speed' in row and 'target' in row),'每段请只设目标时长或倍速')
        if 'target' in row:dur=float(number(row['target'],'目标时长',.1,duration*5))
        else:dur=(b-a)/float(number(row.get('speed',1),'倍速',.25,8))
        speed=(b-a)/dur
        need(.25<=speed<=8 and dur>=.1,'单段倍速应在 0.25 至 8 之间')
        zoom=float(number(row.get('zoom',1),'特写放大比例',1,3))
        if row.get('closeUp') is True:need(1-1e-5<=dur<=1.5+1e-5,'标记为动作特写时请将时长设为 1 至 1.5 秒')
        x=float(number(row.get('x',.5),'水平位置',0,1))
        y=float(number(row.get('y',.5),'垂直位置',0,1))
        result.append(dict(start=a,end=b,speed=round(speed,7),duration=round(dur,6),
                       outputStart=round(offset,6),outputEnd=round(offset+dur,6),zoom=zoom,x=x,y=y))
        offset+=dur
    need(offset<=3600,'成片时间过长，请分批处理')
    return result

def ass_time(s):
    t=round(s*100)
    return f'{t//360000}:{t//6000%60:02d}:{t//100%60:02d}.{t%100:02d}'

def make_ass(folder,cues,dur,wh):
    w,h=wh
    size=max(16,round(min(w,h)*.053))
    margin=max(10,round(h*.11))
    data=f"""[Script Info]
ScriptType: v4.00+
PlayResX: {w}
PlayResY: {h}
WrapStyle: 0
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Top,Microsoft YaHei,{size},&H00FFFFFF,&H00FFFFFF,&H00182323,&H80222222,-1,0,0,0,100,100,0,0,1,{max(2,round(size*.08))},1,8,{size},{size},{margin},1
Style: Bottom,Microsoft YaHei,{size},&H00FFFFFF,&H00FFFFFF,&H00182323,&H80222222,-1,0,0,0,100,100,0,0,1,{max(2,round(size*.08))},1,2,{size},{size},{margin},1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    for c in cues:
        a=float(number(c.get('start',0),'字幕起点',0,dur))
        b=float(number(c.get('end',dur),'字幕终点',0,dur+.001))
        need(b>a,'字幕结束时间必须大于开始时间')
        text=clean(c['text'],'字幕',185).replace('\\','／').replace('{','（').replace('}','）')
        text=r'\N'.join(text.splitlines())
        align='Bottom' if c.get('position')=='bottom' else 'Top'
        pad=round(h*float(number(c.get('margin',.11),'字幕上下留白比例',.015,.45)))
        data+=f'Dialogue: 0,{ass_time(a)},{ass_time(b)},{align},,0,0,{pad},,{text}\n'
    safe_replace(folder/'captions.ass',data.encode('utf-8-sig'))

def loudness(file,folder):
    result=ff(['-i',file,'-vn','-af','loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json','-f','null','-'],folder)
    parts=re.findall(r'\{[^{}]*"input_i"[^{}]+\}',result)
    if not parts:return None,None
    v=json.loads(parts[-1])
    def finite(k):
        a=float(v[k])
        return a if math.isfinite(a) else None
    return finite('input_i'),finite('input_tp')

def room_tone(graph,repairs,dur,has_audio):
    if not repairs:return '[ao]'
    need(has_audio and isinstance(repairs,list) and len(repairs)<=20,'房间底噪修复需原声和 1–20 个指定区间')
    keep=[]
    pos=0
    for c in sorted(repairs,key=lambda v:float(v['start'])):
        a,b,s,t=[float(number(c[k],'底噪区间',0,dur)) for k in ('start','end','roomStart','roomEnd')]
        need(a>=pos and b-a>=.05 and t-s>=.1 and (t<=a or s>=b),'请用与修补处不重叠的清洁底噪区间')
        if a>pos:keep.append((pos,a,None))
        keep.append((s,t,b-a))
        pos=b
    if pos<dur:keep.append((pos,dur,None))
    n=len(keep)
    graph.append('[ao]asplit='+str(n)+''.join('[room%d]'%i for i in range(n)))
    for i,(a,b,target) in enumerate(keep):
        sec=target if target is not None else b-a
        fade=min(.006,sec/3)
        patch=(f'aloop=loop=-1:size={max(1,round((b-a)*48000))},atrim=duration={sec:.6f},' if target else '')
        graph.append(f'[room{i}]atrim=start={a:.6f}:end={b:.6f},asetpts=PTS-STARTPTS,'+patch+
                     f'afade=t=in:st=0:d={fade:.6f},afade=t=out:st={sec-fade:.6f}:d={fade:.6f},asetpts=PTS-STARTPTS[fixed{i}]')
    graph.append(''.join('[fixed%d]'%i for i in range(n))+f'concat=n={n}:v=0:a=1[repair]')
    return '[repair]'

def gain_filter(r,channel,dur,base):
    zones=r.get('musicSections',[]) if channel=='bg' else []
    need(isinstance(zones,list) and len(zones)<=16,'最多设置 16 个配乐音量区间')
    if not zones:return 'volume='+str(base)
    expression=str(base)
    end=0
    for z in zones:
        a=float(number(z['start'],'混音起点',0,dur))
        b=float(number(z['end'],'混音结束',0,dur))
        v=float(number(z['volume'],'配乐增益',0,3))
        need(b>a>=end,'混音区间重叠或顺序错误')
        end=b
        expression=f'if(between(t,{a:.6f},{b:.6f}),{v},{expression})'
    return "volume='"+expression+"':eval=frame"

def render(ctx,r):
    key=tag(r['id'])
    source=ctx.path(r['file'])
    need(source.suffix.lower() in ('.mp4','.mov','.mkv','.webm','.m4v'),'只处理本机常用视频文件')
    info=inspect_media(source)
    need(r.get('authorized') is True,'请确认素材可用于本次剪辑')
    bg=ctx.path(r['music']) if r.get('music') else None
    voice=ctx.path(r['voice']) if r.get('voice') else None
    if bg:need(r.get('musicRights') is True,'只读入本人提供且已授权的配乐文件')
    for a in [bg,voice]:
        if a:need(a.suffix.lower() in ('.mp3','.m4a','.wav','.aac','.flac','.ogg','.opus'),'配音、配乐只接受本机音频文件')
    parts=r.get('cuts')
    if isinstance(parts,str):parts=load(ctx.path(parts))
    original_hash=ctx.files[str(source)]
    proof=digest(['fx2.1',r,parts,[ctx.files[str(p)] for p in [source,bg,voice] if p]])
    folder=ctx.out/(key+'-'+proof[:10])
    folder.mkdir(exist_ok=True)
    movie=folder/'final.mp4'
    receipt=folder/'质检.json'
    if movie.exists() and receipt.exists():
        old=load(receipt)
        if filehash(movie)==old.get('sha256') and old.get('proof')==proof:return old
        raise ValueError('原成片已被手动修改，请换任务编号保留该版本')
    need(all(p!=movie.resolve() for p in (source,bg,voice) if p),'输出不可覆盖原素材')
    if r.get('trimSilence') is True:
        need(not parts,'手动镜头单和静音裁剪二选一')
        parts=quiet_cuts(source,info,folder)
    edl=edits(parts if parts is not None else [{'start':0,'end':info['duration']}],info['duration'])
    dump(folder/'剪辑时间线.json',edl)
    dur=edl[-1]['outputEnd']
    fps=integer(r.get('fps',30),'输出帧率',20,60)
    width=integer(r.get('width',info['width']),'宽',128,4096)//2*2
    height=integer(r.get('height',info['height']),'高',128,4096)//2*2
    args=['-v','error','-xerror','-i',source]
    extra=[]
    if not info['audio']:extra.append(('silence',['-f','lavfi','-t',str(info['duration']),'-i','anullsrc=r=48000:cl=stereo']))
    if voice:extra.append(('voice',['-i',voice]))
    if bg:
        start=number(r.get('musicStart',0),'配乐开始位置',0,14400)
        extra.append(('bg',['-stream_loop','-1','-ss',str(start),'-i',bg]))
    inputs={}
    for i,(name,opt) in enumerate(extra,1):
        inputs[name]=i
        args+=opt
    n=len(edl)
    vsource='[0:v:0]'
    asource=f'[{inputs.get("silence",0)}:a:0]'
    graph=[]
    if n>1:
        graph+=[vsource+f'split={n}'+''.join('[iv%d]'%i for i in range(n)),
                asource+f'asplit={n}'+''.join('[ia%d]'%i for i in range(n))]
    for i,p in enumerate(edl):
        t=f'start={p["start"]}:end={p["end"]}'
        zoom=p['zoom']
        crop=f"crop=trunc(iw/{zoom}/2)*2:trunc(ih/{zoom}/2)*2:(iw-ow)*{p['x']}:(ih-oh)*{p['y']},"
        if zoom==1:crop=''
        v=f'[iv{i}]' if n>1 else vsource
        a=f'[ia{i}]' if n>1 else asource
        ts=f'{p["duration"]:.6f}'
        graph.append(v+f"trim={t},setpts=(PTS-STARTPTS)/{p['speed']},"+crop+
              f'scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps},format=yuv420p,tpad=stop_mode=clone:stop_duration=0.1,trim=duration={ts}[v{i}]')
        graph.append(a+f'atrim={t},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,'+
              tempo(p['speed'])+f',apad,atrim=duration={ts},asetpts=PTS-STARTPTS[a{i}]')
    graph.append(''.join(f'[v{i}][a{i}]' for i in range(n))+f'concat=n={n}:v=1:a=1[vo][ao]')
    if r.get('captions'):
        make_ass(folder,r['captions'],dur,(width,height))
        graph.append('[vo]ass=captions.ass[video]')
    else:graph.append('[vo]null[video]')
    original=float(number(r.get('originalVolume',1),'原声增益',0,3))
    original_track=room_tone(graph,r.get('roomToneRepairs'),dur,info['audio'])
    graph.append(original_track+f'volume={original}[orig]')
    mix='[orig]'
    for channel,gain in [('voice',1),('bg',.12)]:
        if channel not in inputs:continue
        mult=float(number(r.get(channel+'Volume',gain),'混音增益',0,3))
        graph.append(f'[{inputs[channel]}:a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,{gain_filter(r,channel,dur,mult)},apad,atrim=duration={dur}[{channel}]')
        mix+='['+channel+']'
    target=float(number(r.get('lufs',-14),'响度',-24,-12))
    graph.append(mix+f'amix=inputs={1+int(bool(voice))+int(bool(bg))}:duration=first:normalize=0,loudnorm=I={target}:TP=-1.8:LRA=11,aresample=48000,apad,atrim=duration={dur}[audio]')
    safe_replace(folder/'filters.txt',';\n'.join(graph).encode())
    temp=folder/'rendering.mp4'
    chain=';'.join(graph)
    filters=['-filter_complex',chain] if len(chain)<18000 else ['-/filter_complex','filters.txt']
    ff(args+filters+['-map','[video]','-map','[audio]','-t',str(dur),'-map_metadata','-1',
        '-c:v','libx264','-crf','18','-preset','fast','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-ar','48000',
        '-movflags','+faststart',temp],folder)
    out=inspect_media(temp)
    need(out['audio'] and (out['width'],out['height'])==(width,height),'成片缺少音轨或分辨率不匹配')
    diff=abs(out['audioDuration']-out['videoDuration'])
    need(abs(out['duration']-dur)<.15 and diff<.15,'时长或音画轨偏差超过 150 毫秒，暂不交付')
    ff(['-v','error','-xerror','-i',temp,'-map','0:v:0','-map','0:a:0','-f','null','-'],folder)
    measured,peak=loudness(temp,folder)
    need(peak is None or peak<0,'检测到削波风险，请降低增益')
    ff(['-v','error','-i',temp,'-frames:v','1','-an','-vf',
        f'fps={12/dur:.7f},scale=180:320:force_original_aspect_ratio=decrease,pad=180:320:(ow-iw)/2:(oh-ih)/2,tile=4x3:padding=2:margin=2',
        folder/'审片图.jpg'],folder)
    need(filehash(source)==original_hash,'处理期间原片已变化')
    need((folder/'审片图.jpg').is_file(),'未生成审片图')
    os.replace(temp,movie)
    warnings=[]
    if measured is None:warnings.append('静音或不足以测量响度')
    elif abs(measured-target)>1.5:warnings.append('实测响度偏离目标超过 1.5 LU')
    result={'id':key,'market':site(r['market']),'video':str(movie),'sha256':filehash(movie),'sourceHash':original_hash,'proof':proof,
            **out,'requestedDuration':dur,'avDiffMs':round(diff*1000),'sourceHasAudio':info['audio'],
            'lufs':measured,'truePeakDB':peak,'warnings':warnings,'fullDecode':True,
            'captions':len(r.get('captions',[])),'clips':n,'repairs':len(r.get('roomToneRepairs',[])),'state':'已完成本地后期，待人工审片','published':False}
    dump(receipt,result)
    return result

def edit(ctx):
    need(not ctx.online and not ctx.approval,'精剪只在本机运行')
    tasks=ctx.rows('items')
    need(len(tasks)==len({tag(r['id']) for r in tasks}),'剪辑任务号不能重复')
    rows=[]
    for r in tasks:
        try:rows.append(render(ctx,r))
        except (ValueError,KeyError,OSError,subprocess.SubprocessError) as exc:
            rows.append({'id':r['id'],'state':'未完成','error':str(exc)[:250],'published':False})
        ctx.export('精剪批次回执',rows)
    if not ctx.demo:
        originals={row['id']:row for row in tasks}
        intake=[{'scriptId':originals[x['id']].get('scriptId') or '','product':originals[x['id']].get('product',''),
                 'market':x['market'],'video':x['video'],'sha256':x['sha256'],'authorized':False,'musicCleared':False}
                for x in rows if x.get('fullDecode')]
        if intake:
            dump(ctx.out/'成片入库待核.json',{'action':'intake','requestId':ctx.request[:60]+'-import','template':True,
                'note':'请补全商品、脚本编号和每份成片的授权，入库后在视频工作台的最近任务看完再批准。','items':intake})
    return {'completed':sum(r.get('fullDecode',False) for r in rows),'total':len(rows),'items':rows,'failed':sum('error' in r for r in rows)}
