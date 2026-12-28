"""Offline Chinese-readable reports. All values are escaped before HTML serialization."""
import os, re, json
from html import escape
from pathlib import Path
from urllib.parse import quote
from .core import safe_replace,now

NAMES={'intake':'精剪成片入库','sheets':'飞书利润表','monitor':'同行监控与上架','photos':'图片找货','europe':'欧盟四站合款','flash':'秒杀活动与核价',
       'orders':'多店订单增量','research':'参考作品与分镜','handoff':'商品原件交接','accept_trial':'试稿审核','write':'原图交接与写稿','generate':'多语种批量出片',
       'edit':'批量精剪与字幕','schedule':'多账号排期与挂车','stats':'作品与脚本复盘','discover':'联网检索',
       'sourcing':'商品查重与上架资料','media':'授权原片导入','review':'成片目视检查','pricing':'模型与余额查询'}
LABELS=dict(first='稿件一',second='稿件二',whole='全文 %',opening='开头 %',middle='中段 %',endingScore='结尾 %',qty='采购量',minQty='起订量',variant='规格',unitCNY='单价 ¥',freightCNY='总运费 ¥',totalCNY='采购总价 ¥',averageCNY='含运单价 ¥',market='站点',productId='商品编号',title='标题',creator='作者',source='来源',scriptId='脚本',username='账号',
 videoId='视频编号',channel='渠道',utc='世界时',local='当地排期',tz='时区',dayCount='当日数量',limit='日限',cartTitle='挂车标题',state='进度',
 score='相似度',variants='图数',scope='相关性',views='播放',increment='销量增量',samples='有效样本',eligible='入选',soldExact='累计销量',
 price='可报名价',suggested='建议价',projectedEUR='预计利润 €',color='颜色',offerId='货源编号',sku='SKU',priceEUR='含税价 €',stock='分配库存',marginEUR='单件利润 €',skuId='规格号',requested='目标价',cap='价格上限',
 floor='底价',ready='可报名',reason='需处理',currency='币种',name='规格',shopId='店铺',orders='订单数',id='编号',seconds='秒',
 upper='估算上限',duration='时长',avDiffMs='音画差 ms',lufs='实测 LUFS',truePeakDB='真峰值 dB',sha256='文件摘要',fullDecode='解码',
 total='记录',verified='已核实',high600='600+',over400='400+',unknown='待核实',median='中位数',max='最高',suggestion='建议',
 postId='任务号',method='方法',count='数量',url='来源地址',matches='匹配',platform='平台',level='档位',play='播放量',evidence='依据',
 hook='开头',action='演示',proof='证据',ending='结尾',reachScore='放量权重',conversionScore='转化权重',
 saleUSD='活动价 $',marginUSD='利润 $',displayUSD='展示价 $',sufficient='毛利达标',fromTime='起始',toTime='结束')
COLUMNS={
 'intake':('items','market scriptId videoId state sha256'),
 'monitor':('observations','market productId samples increment eligible'),'photos':('matches','platform title productId score variants state'),
 'flash':('items','productId skuId name currency requested cap floor suggested price ready reason'),
 'generate':('items','id market seconds upper source'),
 'schedule':('rows','market username videoId scriptId local tz dayCount limit source productId'),
 'edit':('items','id market duration avDiffMs lufs fullDecode state error'),
 'stats':('scripts','market scriptId total verified high600 over400 median max suggestion'),
 'discover':('matches','platform title url views')}
def text(v):
    if v is None or v=='':return '—'
    if isinstance(v,bool):return '是' if v else '否'
    if isinstance(v,float):return str(round(v,3))
    if isinstance(v,(list,dict)):return json.dumps(v,ensure_ascii=False)
    return str(v)
def e(v):return escape(text(v),quote=True)
def label(k):return LABELS.get(k,k)
def summary(action,r):
    if action=='monitor':return f"入选 {r.get('qualified',0)} 件 · 核对 {len(r.get('observations',[]))} 件"
    if action=='sourcing':return f"五库发现 {len(r['matches'])} 条待核记录 · 尺码 {r['sizes']} 行"
    if action=='review':return f"{r['samples']} 张审片画面 · {len(r['structure'])} 张原帧"
    if action=='photos':
        a=r.get('matches') or []
        return f"{len(a)} 个候选 · 最高相似分 {a[0]['score'] if a else '—'}"
    if action=='europe' and r.get('plans'):return f"{r['products']} 条货源 · {r['skus']} 个规格 · {r['markets']} 站"
    if action=='flash' and 'ready' in r:return f"{r['ready']} 条满足核价条件 · {r['blocked']} 条需处理"
    if action=='orders':return f"订单 {r['orders']} 笔 · 新增 {text(r['newOrders'])} 笔 · 状态变化 {r['statusChanges']} 笔"
    if action=='research':return f"{r['directions']} 个方向 · {r['localizedBoards']} 份当地语分镜"
    if action=='generate' and 'estimate' in r:return f"{r['count']} 份计划 · 上限 {r['estimate']} {r['unit']}"
    if action=='edit':return f"{r['completed']} / {r['total']} 条精剪通过解码检查"
    if action=='schedule' and 'count' in r:return f"共 {r['count']} 条 · 本次提交 {r.get('submitted',0)} 条"
    if action=='stats' and 'count' in r:return f"{r['count']} 条作品 · 600+ 共 {r['high600']} 条 · {r['unknown']} 条待核实"
    return r.get('state') or NAMES[action]
def table(rows,cols):
    if not rows:return ''
    shown=rows[:100]
    keys=[k for k in cols.split() if any(k in row for row in shown)]
    if not keys:return ''
    return '<div class="scroll"><table><thead><tr>'+''.join('<th>'+e(label(k))+'</th>' for k in keys)+'</tr></thead><tbody>'+''.join(
       '<tr>'+''.join('<td>'+e(row.get(k))+'</td>' for k in keys)+'</tr>' for row in shown)+'</tbody></table></div>'+(
       '<small>此处展示前 100 条，完整记录请看导出表。</small>' if len(rows)>100 else '')
STYLE="""
:root{color-scheme:light;--ink:#102e38;--line:#d8e2df;--accent:#007767}
*{box-sizing:border-box}body{margin:0;background:#f1f5f3;color:var(--ink);font:15px/1.65 "Microsoft YaHei",system-ui,sans-serif}
main{padding:42px clamp(16px,5vw,72px);max-width:1350px;margin:0 auto}header{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
small,.meta{color:#496761}header b{font-size:14px;letter-spacing:1px}.tag{background:#d7eee7;color:#075c4f;font-size:13px;border-radius:5px;padding:4px 10px}
h1{margin:26px 0 6px;font-size:clamp(25px,3.4vw,39px);line-height:1.3}h2{font-size:18px;margin:18px 0 12px}p{margin:6px 0 14px}
.summary{border-left:4px solid #12a588;padding:4px 16px;font-size:20px;font-weight:650;margin:20px 0}
a{color:#006658;text-decoration:none}a:hover{text-decoration:underline}.files,section{background:white;border:1px solid var(--line);border-radius:13px;padding:18px 22px;margin:16px 0}
.scroll{overflow:auto;max-height:68vh}table{border-collapse:collapse;width:100%;font-size:14px}
th,td{border-bottom:1px solid var(--line);padding:10px 14px;text-align:left;white-space:nowrap}th{background:#e1efeb;position:sticky;top:0}
.files{display:flex;flex-wrap:wrap;gap:10px}.files a{padding:6px 11px;border:1px solid #bad9d1;border-radius:7px;font-size:14px;overflow-wrap:anywhere}
.grid,.media{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,305px),1fr));gap:16px;margin-top:18px}
.card{border-radius:14px;display:block;background:white;color:var(--ink);border:1px solid #d7e2df;padding:20px 22px}
.card strong{font-size:19px;display:block;margin:8px 0}.card b{color:#007767}.card:hover{border-color:#008776;text-decoration:none}
.media section{margin:0}video{max-height:500px;width:100%;border-radius:9px;background:#132229}img{max-width:100%;max-height:620px}
pre,code{white-space:pre-wrap;word-break:break-all;overflow-wrap:anywhere;background:#eef5f2;color:#153430}pre{padding:15px}details{margin:15px 0}summary{cursor:pointer}
.warn{color:#864811;background:#fff2dd;border-radius:7px;padding:10px 14px;overflow-wrap:anywhere}
footer{margin:28px 0 0;padding-top:15px;border-top:1px solid var(--line);color:#526b6b;font-size:13px}
"""
def html(title,badge,body):
    return ('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+
        e(title)+' · 跨境运营台</title><style>'+STYLE+'</style></head><body><main><header><b>跨境 AI 总控　 /　 2.1.1</b><span class="tag">'+
        e(badge)+'</span></header><h1>'+e(title)+'</h1>'+body+'<footer>跨境运营台　·　保留任务编号以便回查。结果仅保存在本机，分享前请核对账号和业务信息。</footer></main></body></html>').encode('utf-8')
def href(path):return quote(Path(path).as_posix(),safe='/-.')

def report(ctx,r,receipt):
    a=ctx.action
    label=NAMES[a]
    detail=summary(a,r)
    body='<p class="meta">'+e(ctx.request)+'　·　'+e(receipt['time'])+'</p><div class="summary">'+e(detail)+'</div>'
    if ctx.demo:body+='<p class="warn">虚构数据演练。未访问外部账号，未下单、发布或产生平台费用。</p>'
    if r.get('state'):body+='<p>'+e(r['state'])+'</p>'
    if not receipt['ok']:body+='<p class="warn">部分项目未完成，请按原任务查看明细。不要重复提交。</p>'
    if receipt.get('proof'):
        body+='<p class="warn">待核对执行范围。确认后才能提交，修改任务内容会使核对码失效。</p><pre>'+e(receipt['proof'])+'</pre>'
    if 'plans' in r and a=='europe':
        body+='<p><b>共 '+e(r['totalStock'])+' 件 · 预计利润 €'+e(r['projectedEUR'])+'</b></p><p class="meta">'+e(r['projectionNote'])+'</p>'
        for title,key,columns in [('按站点','byMarket','market shopId'),('按颜色','byColor','color'),('按规格','byVariant','sku variant')]:
            if r.get(key):body+='<h2>'+title+'</h2>'+table(r[key],columns+' stock projectedEUR')
        body+='<h2>各站规格明细</h2>'+table([v for p in r['plans'] for v in p['variants']],'market sku priceEUR marginEUR stock projectedEUR offerId')
    if a=='orders':
        body+='<p>'+e(r.get('timeSource'))+' · '+e(r.get('capturedAt'))+'</p>'
        body+='<p class="meta">新增指相对基准首次出现。未提供下单时间、时间冲突或晚于快照的 '+e(r.get('unknownTimeOrders'))+' 笔不计入近两日和近七日。</p>'
        for title,key in [('相对基准新增','newProducts'),('当前快照全部出单品','topProducts'),('近两日（48 小时）','last48h'),('近七日（168 小时）','last168h')]:
            if r.get(key):body+='<h2>'+title+'</h2>'+table(r[key],'market shopId productId orders')
    if a in COLUMNS:
        key,cols=COLUMNS[a]
        body+=table(r.get(key),cols)
    if a=='generate' and r.get('overlap'):
        body+='<h2>同批稿件文字复核</h2><p class="warn">请在付费前检查相似段落。这里只比较文本，不判断镜头是否雷同。短段落无法评分。</p>'
        body+=table([dict(x,endingScore=x['ending']) for x in r['overlap']],'first second whole opening middle endingScore method')
    if a=='monitor':body+=table(r.get('prices'),'sku saleUSD displayUSD marginUSD sufficient')
    files=sorted([p.relative_to(ctx.out) for p in ctx.out.rglob('*') if p.is_file() and p.name!='index.html' and not p.is_symlink()
                 and p.suffix.lower() in ('.json','.html','.csv','.xlsx','.mp4','.jpg','.png','.srt','.ass','.txt')],key=lambda p:(p.suffix not in ('.html','.mp4'),p.suffix!='.xlsx',str(p)))
    videos=[p for p in files if p.suffix=='.mp4' and p.name=='final.mp4' and any(x.get('sha256') and Path(x.get('video','')).parent.name==p.parent.name for x in r.get('items',[]))]
    if videos:
        body+='<div class="media">'+''.join('<section><b>'+e(p.parent.name)+'</b><video controls preload="metadata" src="'+href(p)+'"></video></section>' for p in videos)+'</div>'
    if a=='photos':
        body+='<section><strong><a href="'+href('图片货源对照.html')+'">逐图核对款式和采购报价 →</a></strong></section>'
        if r.get('quotes'):body+=table(r['quotes'],'productId variant qty minQty unitCNY freightCNY totalCNY averageCNY state')
    if a=='research':
        body+='<section><strong><a href="'+href('分镜看板.html')+'">打开分镜看板 →</a></strong>　按语言、榜单和关键词筛选方向。</section>'
    if a in {'review','research','sourcing'}:
        pics=[p for p in files if p.suffix.lower() in ('.jpg','.png')][:4]
        body+='<div class="media">'+''.join('<a href="'+href(p)+'"><img alt="'+e(p.name)+'" src="'+href(p)+'"></a>' for p in pics)+'</div>'
    body+='<h2>结果文件</h2><div class="files">'+''.join('<a href="'+href(p)+'">'+e(p.as_posix())+'</a>' for p in files)+'</div>'
    body+='<details'+(' open' if receipt.get('proof') else '')+'><summary>查看任务结果和核对范围</summary><pre>'+e(json.dumps(r,ensure_ascii=False,indent=2)[:100000])+'</pre></details>'
    safe_replace(ctx.out/'index.html',html(label,receipt['mode'],body))
    return detail

def index(folder,reports):
    passed=sum(1 for r in reports if r.get('ok'))
    body='<p class="meta">五个市场　·　七项跨境业务　·　合成数据　·　无外部调用</p><div class="summary">'+str(passed)+' / '+str(len(reports))+' 组示例通过</div>'
    body+='<p>点开卡片可查看明细、表格、分镜和精剪样片。演练只验证本机能力，账号和平台接口需单独核对。</p><div class="grid">'
    for i,r in enumerate(reports,1):
        mark='通过' if r.get('ok') else '需检查'
        url=href(Path(r['page']).relative_to(folder)) if r.get('page') else ''
        body+='<a class="card" '+('href="'+url+'"' if url else '')+'><b>'+f'{i:02}　 /　'+mark+'</b><strong>'+e(r['title'])+'</strong>'+e(r.get('summary') or r.get('error'))+'</a>'
    safe_replace(folder/'index.html',html('本地验收结果','离线演练',body+'</div>'))
