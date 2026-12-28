"""Evidence-labelled reference research and localized, editable shot plans."""
from pathlib import Path
from html import escape
import itertools, json, re, subprocess
import pro
from .discovery import film_id
from .core import (clean, need, stamp, site, integer, now, filehash, dump, safe_replace, SITES, digest)

# Each factor changes the storyboard, not only the opening caption.
# Templates are research briefs. Formal prompts are handed to the distribution assistant.
LANG={
'us':[
 ['What gets in the way of {scene}?','Start with {issue}.','Before you choose {product}…','Look closely at {feature}.'],
 ['Watch this in a single take: {action}.','From the side you can see {feature}.','In this setting, try to {action}.','Compare the setup before and after: {action}.'],
 ['Check the detail: {proof}.','Look at this option: {variant}.'],
 ['Which detail matters to you?','Check the size and the option before ordering.']],
'de':[
 ['Was stört dich bei {scene}?','Kennst du das Problem „{issue}“?','Du suchst etwas in der Kategorie {product}?','Ein genauer Blick auf {feature}.'],
 ['Ohne Schnitt gezeigt: {action}.','Von der Seite sieht man {feature}.','So funktioniert es im Alltag: {action}.','Vorher und nachher im Vergleich: {action}.'],
 ['Im Detail zu sehen: {proof}.','Hier siehst du die Variante {variant}.'],
 ['Worauf achtest du zuerst?','Prüfe vor der Bestellung die Größe und die Variante.']],
'fr':[
 ['Que changeriez-vous pour {scene} ?','Vous connaissez ce problème : {issue} ?','Avant de choisir le modèle {product}…','Regardez de près ce détail : {feature}.'],
 ['En une seule prise : {action}.','De côté, on voit bien {feature}.','Voici le geste au quotidien : {action}.','Comparons avant et après : {action}.'],
 ['Un détail à vérifier : {proof}.','Voyez la version {variant}.'],
 ['Quel détail compte pour vous ?','Vérifiez la taille et la variante avant de commander.']],
'it':[
 ['Cosa cambieresti per {scene}?','Ti è mai capitato questo: {issue}?','Prima di scegliere il modello {product}…','Guarda da vicino questo dettaglio: {feature}.'],
 ['In una sola ripresa: {action}.','Di lato si vede bene {feature}.','Un gesto di tutti i giorni: {action}.','Prima e dopo a confronto: {action}.'],
 ['Controlla questo dettaglio: {proof}.','Ecco la variante {variant}.'],
 ['Quale dettaglio ti interessa di più?','Controlla la misura e la variante prima di ordinare.']],
'es':[
 ['¿Qué cambiarías para {scene}?','¿Te suena este problema: {issue}?','Antes de elegir el modelo {product}…','Mira de cerca este detalle: {feature}.'],
 ['En una sola toma: {action}.','Desde el lateral se aprecia {feature}.','Un gesto cotidiano: {action}.','Compara el antes y el después: {action}.'],
 ['Comprueba este detalle: {proof}.','Mira la variante {variant}.'],
 ['¿En qué te fijas primero?','Comprueba la talla y la variante antes de comprar.']]
}
ANGLES=[['场景提问','痛点直入','选购提醒','细节悬念'],['连续实拍','侧向特写','场景应用','前后对照'],
        ['证据放大','规格实拍'],['互动提问','购买检查']]
RULES=[[[4,5,2,5],[3,4,4,5],[5,3],[4,2]],[[2,4,5,3],[3,3,5,4],[4,5],[2,5]]]
FIELDS=('product','scene','feature','issue','action','variant','proof')

def matrix(terms,weights=None):
    settings=weights if weights is not None else RULES
    need(isinstance(terms,dict) and 1<=len(terms)<=5 and all(k in SITES for k in terms),'按 us/de/fr/it/es 提供已核实的当地语商品事实')
    need(len(settings)==2 and all([len(a) for a in rule]==[4,4,2,2] for rule in settings),'需两组 4×4×2×2 排序权重')
    data=[]
    for index,keys in enumerate(itertools.product(range(4),range(4),range(2),range(2)),1):
        directions=[a[k] for a,k in zip(ANGLES,keys)]
        scores=[sum(integer(rule[i][k],'权重',0,25) for i,k in enumerate(keys)) for rule in settings]
        row={'id':f'M{index:02d}','hook':directions[0],'action':directions[1],'proof':directions[2],
             'ending':directions[3],'reachScore':scores[0],'conversionScore':scores[1]}
        for m,v in terms.items():
            fact={k:' '.join(clean(v.get(k),m+' '+k,150).split()) for k in FIELDS}
            shots=[choices[k].format(**fact) for choices,k in zip(LANG[m],keys)]
            row[m]='\n'.join(f'{t}  {s}' for t,s in zip(('0–3s','3–9s','9–12s','12–15s'),shots))
        data.append(row)
    return data

def rank_videos(rows,minimum):
    seen={}
    for r in rows:
        platform,vid=film_id(r['url'])
        need(not r.get('videoId') or vid==str(r['videoId']),'视频号与来源链接不匹配')
        key=(platform,vid)
        at=stamp(r['observedAt'])
        value=r.get('views')
        n=None if value is None or value=='' else integer(value,'播放量',high=10**14)
        scope=r.get('scope','待核实')
        need(scope in ('同款','同类','待核实'),'作品相关性需分为同款、同类或待核实')
        obj={'platform':platform,'videoId':vid,'url':r['url'],'creator':r.get('creator',''),
             'title':r.get('title',''),'scope':scope,'views':n,'publishedAt':r.get('publishedAt') or r.get('publishedLabel'),
             'observedAt':at.isoformat(),'rights':r.get('rights','待核实'),'evidence':r.get('evidence','')}
        if scope=='同款':need(obj['evidence'],'标为同款时请填写同款依据')
        if key in seen:
            old=seen[key]
            if stamp(old['observedAt'])>at:continue
            if stamp(old['observedAt'])==at:
                need(old['views']==n,'同一时刻的作品播放量冲突')
                continue
        seen[key]=obj
    ranked=sorted(seen.values(),key=lambda r:-(r['views'] or 0))
    hits=[r for r in ranked if r['views'] is not None and r['views']>=minimum and r['scope']!='待核实']
    return ranked,hits

def inspect_media(file):
    ff=pro.need('ffprobe')
    p=subprocess.run([ff,'-protocol_whitelist','file,pipe','-v','error','-show_streams','-show_format','-of','json',str(file)],
                     capture_output=True,encoding='utf8',errors='replace',timeout=70)
    need(p.returncode==0,'无法读取媒体 '+file.name)
    data=json.loads(p.stdout)
    stream=next((s for s in data['streams'] if s['codec_type']=='video' and not s.get('disposition',{}).get('attached_pic')),None)
    need(stream and stream.get('width') and stream.get('height'),'缺少可播放视频流')
    dur=float(data['format'].get('duration') or stream.get('duration') or '0')
    need(0<dur<=14400,'视频长度无效或过长')
    sound=next((s for s in data['streams'] if s['codec_type']=='audio'),{})
    return {'duration':dur,'width':stream['width'],'height':stream['height'],'audio':bool(sound),
            'videoDuration':float(stream.get('duration') or dur),'audioDuration':float(sound.get('duration') or 0),
            'codec':stream['codec_name']}

def breakdown(file,out,cues):
    import math
    info=inspect_media(file)
    need(info['duration']<=600,'单个参考片请控制在 10 分钟内')
    ff=pro.need('ffmpeg')
    out.mkdir(parents=True,exist_ok=True)
    cmd=[ff,'-protocol_whitelist','file,pipe','-nostdin','-y','-hide_banner','-i',str(file),'-map','0:v:0','-an','-vf',
         r"scale=256:-2,select=gt(scene\,0.29),showinfo",'-fps_mode','vfr','-f','null','-']
    scene=subprocess.run(cmd,capture_output=True,encoding='utf8',errors='replace',timeout=300)
    need(scene.returncode==0,'画面切点检测失败')
    times=sorted({round(float(t),3) for t in re.findall(r'pts_time:([\d.]+)',scene.stderr)})
    render=subprocess.run([ff,'-protocol_whitelist','file,pipe','-nostdin','-y','-v','error','-i',str(file),'-map','0:v:0','-an','-vf',
          'fps=fps=1:start_time=0:round=up,scale=160:240:force_original_aspect_ratio=decrease,pad=160:240:(ow-iw)/2:(oh-ih)/2,tile=5x4:padding=3:margin=3',
          '-fps_mode','vfr',str(out/'frames-%03d.jpg')],capture_output=True,timeout=300)
    need(render.returncode==0 and (out/'frames-001.jpg').exists(),'未能生成逐秒画面表')
    rows=[]
    for c in cues:
        need(0<=float(c['start'])<float(c['end'])<=info['duration']+.05,'镜头注释时间越界')
    for i in range(math.ceil(info['duration'])):
        notes=[x for x in cues if float(x['start'])<i+1 and float(x['end'])>i]
        rows.append({'second':i,'page':i//20+1,'frame':i%20+1,'cuts':[x for x in times if i<=x<i+1],
                     'action':' / '.join(x.get('action','') for x in notes) or '待看图核对',
                     'speech':' '.join(x.get('speech','') for x in notes),
                     'purpose':' / '.join(x.get('purpose','') for x in notes)})
    dump(out/'timeline.json',rows)
    from .core import write_table
    write_table(out/'逐秒镜头表.csv',rows)
    return {**info,'sha256':filehash(file),'timeline':rows,'cuts':times,'directory':out.name}

def recent_videos(ranked,as_of):
    from datetime import timedelta
    end=stamp(as_of)
    out=[]
    for row in ranked:
        try:published=stamp(row['publishedAt'])
        except (TypeError,ValueError):continue
        if end-timedelta(hours=24)<published<=stamp(row['observedAt'])<=end and row['views'] is not None:
            out.append(dict(row,windowEnd=end.isoformat()))
    return out[:5]

def shortlist(board):
    """Retain the top scoring rows, rotating 12 combinations of opening and demonstration."""
    chosen=[]
    # Two lead objectives alternate. Each 4-row round covers all 4 opening types
    # and all 4 demonstrations without reusing an opening/demonstration pair.
    for rnd in range(3):
        pairs=[(i,(i+rnd)%4) for i in range(4)]
        for i,a in pairs:
            rows=[r for r in board if r['hook']==ANGLES[0][i] and r['action']==ANGLES[1][a]]
            key='reachScore' if (i+rnd)%2==0 else 'conversionScore'
            sec='conversionScore' if key=='reachScore' else 'reachScore'
            chosen.append(sorted(rows,key=lambda r:(-r[key],-r[sec],r['id']))[0])
    return chosen

def shot_sheet(row,m,facts):
    intro=[['近景先展示使用环境','用动作提出问题，留出观察位置'],
           ['第一帧呈现真实困扰','保持同机位拍清问题，不夸大'],
           ['两种可核实的选项同框','特写两者实际区别'],
           ['微距对焦单一结构','拉回全景，交代细节位置']][ANGLES[0].index(row['hook'])]
    body=[['开拍前手与产品同框','保持连续镜头，展示动作起点','同镜延续动作过程','同镜静置观察结果'],
          ['从侧面拍清初始位置','近景对准关键部位','侧拍使用动作，保留变化全过程','正面展示结果'],
          ['全景交代实际使用场景','第一视角取出实物','按实际用途完成动作','回到全景呈现使用方式'],
          ['固定机位记录使用前状态','同机位引入实物','展示操作过程，保留关键动作','同机位记录变化，避免改变光照误导']][ANGLES[1].index(row['action'])]
    proof=['将细节和实物放在同一画面','固定焦点，对照可核实依据'] if row['proof']==ANGLES[2][0] else ['同框摆放实物与规格标识','近景拍清实际规格，避免混款']
    end=['回到开场对应的场景','留白给观众对照与回答'] if row['ending']==ANGLES[3][0] else ['展示产品与真实选项','停在规格确认画面，不虚构优惠']
    lines=[line.split('  ',1)[1] for line in row[m].splitlines()]
    points=[facts[s] for s in ('scene','issue','product','feature','action','action','proof','variant','scene','product')]
    return [{'id':row['id'],'market':m,'beat':i+1,'start':i*1.5,'end':(i+1)*1.5,'visual':v,'anchor':points[i],
             'lineStarts':lines[{0:0,2:1,6:2,8:3}[i]] if i in (0,2,6,8) else '',
             'state':'建议节拍，按实物和口播时长调整'} for i,v in enumerate(intro+body+proof+end)]

def report(ctx,j,board,ranked,films,top,revenue,priority,shots):
    esc=lambda x:escape(str(x),quote=True)
    page=['''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>选题与分镜</title><style>body{margin:0 auto;max-width:1140px;padding:26px 5%;font:16px/1.72 "Microsoft YaHei",sans-serif;background:#f4f7f8;color:#163540}
a{color:#075ca1}button,select,input{padding:9px;margin:5px 9px 5px 0;font:inherit;border-radius:7px;border:1px solid #b7cac8;background:white}
aside,article{padding:16px 20px;border-radius:10px;background:white;margin-bottom:12px;border:1px solid #dce5e5}h1{margin-top:4px}strong{color:#176a59}
*{box-sizing:border-box}select,input{max-width:100%}body{overflow-wrap:anywhere}p{white-space:pre-line;margin:5px 0}details{padding:8px;margin:3px 0}summary{cursor:pointer}img{width:min(100%,630px)}b{font-size:14px;color:#487071}
.controls{position:sticky;top:0;padding:8px 0;background:#f4f7f8;z-index:2}.links{overflow-wrap:anywhere}span{font-size:14px} [hidden]{display:none!important}
</style><body><b>跨境运营台　/　研究与分镜</b><h1>''',esc(j['product']),'</h1><aside>资料依据　',esc(j['evidence']),
       '<p>下方 64 个方向由开头、演示、证据和结尾组合。两类排序采用可调整的策划权重，与实际成交数据分开。分镜需核准后再交给分发助手写稿。</p></aside>']
    page.append('<details class="links"><summary>参考作品与采集时间（'+str(len(ranked))+'）</summary>')
    for r in ranked:
        page.append('<p><a rel="noreferrer" href="'+esc(r['url'])+'">'+esc(r['creator'] or r['platform'])+' · '+esc(r['title'] or r['videoId'])+'</a>　'+esc(r['scope'])+'　播放 '+esc(r['views'] if r['views'] is not None else '待核')+'　'+esc(r['observedAt'])+'</p>')
    page.append('</details>')
    for film in films:
        page.append('<details><summary>逐秒镜头与切点　'+esc(film['directory'])+'</summary>')
        for r in film['timeline']:
            if r['frame']==1:
                page.append('<img loading="lazy" alt="按从左到右、从上到下排列的逐秒画面" src="'+esc(film['directory'])+('/frames-%03d.jpg'%r['page'])+'">')
            page.append('<p>'+str(r['second'])+'s　'+esc(r['action'])+'　'+esc(r['speech'])+'　'+esc(r['purpose'])+'　'+esc(r['cuts'] or '')+'</p>')
        page.append('</details>')
    page.append('<div class="controls"><select id="country" aria-label="语言">'+''.join('<option value="'+m+'">'+SITES[m]+'</option>' for m in j['facts'])+
       '</select><select id="sort" aria-label="排序"><option value="all">全部 64 个方向</option><option value="priority">优先 12 套</option><option value="reach">放量 Top 20</option><option value="sale">转化 Top 20</option></select><input type="search" placeholder="搜方向或分镜" id="q"><span id="n"></span></div><div id="list">')
    for index,r in enumerate(board):
        page.append('<article data-all="'+str(index)+'" data-priority="'+str(priority.index(r) if r in priority else 100)+'" data-reach="'+str(top.index(r) if r in top else 100)+'" data-sale="'+str(revenue.index(r) if r in revenue else 100)+'"><strong>'+r['id']+'　'+' · '.join(esc(r[k]) for k in ('hook','action','proof','ending'))+'</strong>')
        page.append('<p><b>放量权重 '+str(r['reachScore'])+'　转化权重 '+str(r['conversionScore'])+'</b></p>')
        for m in j['facts']:
            page.append('<p lang="'+m+'">'+esc(r[m])+'</p>')
            if r in priority:
                page.append('<details lang="'+m+'"><summary>展开 15 秒拍摄表 · 10 个节拍</summary>')
                for s in shots[r['id'],m]:
                    page.append('<p><b>'+str(s['start'])+'–'+str(s['end'])+'s</b>　'+esc(s['visual'])+' · '+esc(s['anchor'])+'</p>')
                page.append('</details>')
        page.append('</article>')
    page.append('''</div><script>
const el=s=>document.getElementById(s), items=Array.from(document.querySelectorAll('article'));
function show(){
 const market=el('country').value, col=el('sort').value, term=el('q').value.toLowerCase();
 items.sort((a,b)=>Number(a.dataset[col])-Number(b.dataset[col]));
 let count=0;
 for(const item of items){
  let haystack=item.querySelector('strong').textContent;
  for(const text of item.querySelectorAll('[lang]')){text.hidden=text.lang!==market;if(!text.hidden)haystack+=' '+text.textContent}
  item.hidden=Number(item.dataset[col])>=100||!haystack.toLowerCase().includes(term);
  if(!item.hidden)count++;el('list').append(item);
 }
 el('n').textContent=count+' 项';
}
document.addEventListener('input',show);show();
</script></body></html>''')
    safe_replace(ctx.out/'分镜看板.html',''.join(page).encode())

def research(ctx):
    j=ctx.job
    need(not ctx.online and not ctx.approval,'资料整理只读本机文件。外部检索请单独使用 discover')
    clean(j.get('product'),'商品',120)
    clean(j.get('evidence'),'商品事实依据',600)
    data=ctx.rows('references',empty=True)
    ranked,hits=rank_videos(data,integer(j.get('minViews',10000000),'播放门槛',high=10**14))
    ctx.export('参考作品',ranked,True)
    ctx.export('达到门槛作品',hits)
    recent=recent_videos(ranked,j.get('asOf') or now())
    ctx.export('近24小时参考前五',recent,True)
    films=[]
    present={(r['platform'],r['videoId']) for r in ranked}
    for i,r in enumerate(j.get('footage',[]),1):
        need(r.get('authorized') is True,'仅拆解本人拥有或获准使用的本地片段')
        if r.get('url'):need(film_id(r['url']) in present,'本地素材来源与清单不匹配')
        f=breakdown(ctx.path(r['file']),ctx.out/f'shots-{i:02d}',r.get('cues',[]))
        f['source']=r.get('url') or '自有片段'
        films.append(f)
    board=matrix(j['facts'],j.get('weights'))
    top=sorted(board,key=lambda r:(-r['reachScore'],-r['conversionScore'],r['id']))[:20]
    revenue=sorted(board,key=lambda r:(-r['conversionScore'],-r['reachScore'],r['id']))[:20]
    for label,rows in [('方向矩阵',board),('放量Top20',top),('转化Top20',revenue)]:ctx.export(label,rows,True)
    priority=shortlist(board)
    shots={(r['id'],m):shot_sheet(r,m,v) for r in priority for m,v in j['facts'].items()}
    ctx.export('优先12套分镜',priority,True)
    ctx.export('优先分镜拍摄表',[s for rows in shots.values() for s in rows],True)
    ctx.export('市场与开头演示证据结尾交叉表',[dict(market=m,**{k:r[k] for k in ('id','hook','action','proof','ending','reachScore','conversionScore')},storyboard=r[m]) for m in j['facts'] for r in board],True)
    report(ctx,j,board,ranked,films,top,revenue,priority,shots)
    return {'priority':len(priority),'shotBeats':sum(map(len,shots.values())),'recent24h':len(recent),'referenceCount':len(ranked),'thresholdCount':len(hits),'unknownViews':sum(r['views'] is None for r in ranked),
            'sameProduct':sum(r['scope']=='同款' for r in hits),'markets':list(j['facts']),'directions':len(board),
            'localizedBoards':len(j['facts'])*len(board),'media':films,'page':str(ctx.out/'分镜看板.html'),
            'state':'选题权重为策划建议，分镜不计为模型定稿或已出片'}
