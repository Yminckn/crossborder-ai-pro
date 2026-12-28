"""按分发编号、商品名、工作台任务号读取本地记录，不会取得账号或触发重试。"""
from pathlib import Path
from collections import Counter
import argparse,hashlib,os,sys,re
from pro import ROOT,SKILL,PACKAGE,digest,inside,require,read,emit
from recheck import catalog

def relative(p):
    try:
        f=Path(p)
        if f.is_absolute() and f.is_relative_to(ROOT) and f.is_file():
            inside(f)
            return f.relative_to(PACKAGE).as_posix()
    except (ValueError,TypeError,OSError):pass
    return None
def checked(n):
    p=ROOT/n
    inside(p)
    if not p.is_file():return None
    return read(p)
def clean(text,limit=96):
    if not isinstance(text,(str,int)):return ''
    text=' '.join(str(text).split())
    text=re.sub(r'https?://\S+','[链接]',text)
    text=re.sub(r'(?i)(?:sk-[a-z0-9_-]{10,}|bearer\s+\S+)','[已省略]',text)
    return text[:limit]
def summary(m):
    counter=Counter()
    for n in m['files']:
        if n.startswith('ai视频分发助手/runs/live/') and n.endswith('/record.json'):counter['分发任务']+=1
        if n.startswith('ai视频分工助手/meta/') and n.endswith('.json'):counter['工作台历史文件']+=1
        if n.startswith('ai视频分工助手/pub/'):counter['发布资料文件']+=1
        if n.startswith('ai提示词库/'):counter['提示词库文件']+=1
        if n.startswith('妙手自动化/output/') and n.endswith('.xlsx'):counter['采购表']+=1
    return dict(counter)
def main(args):
    ap=argparse.ArgumentParser(description='读取本机业务记录。关键词可以是商品名、任务号或脚本号。')
    ap.add_argument('keyword',nargs='?',default='')
    ap.add_argument('--kind',choices=('all','dispatch','video','prompts','purchases'),default='all')
    ap.add_argument('--limit',type=int,default=12)
    ap.add_argument('--trace',help='精确分发编号，显示单条原始提示词及其参考图位置')
    a=ap.parse_args(args)
    require(1<=a.limit<=1000,'返回条数须为 1 到 1000')
    m=catalog()
    rows=[];bad=0
    term=a.keyword.strip().casefold()
    if a.trace:require(re.fullmatch(r'[a-zA-Z0-9_-]{1,96}',a.trace),'编号格式错误')
    for n,row in m['files'].items():
        rec=None
        try:
            if n.startswith('ai视频分发助手/runs/live/') and n.endswith('/record.json') and (a.trace or a.kind in ('all','dispatch')):
                folder=(ROOT/n).parent
                if a.trace and folder.name.casefold()!=a.trace.casefold():continue
                obj=checked(n)
                if not isinstance(obj,dict):bad+=1;continue
                item={'分组':'分发','编号':folder.name,'脚本号':clean(obj.get('scriptId')),'商品':clean(obj.get('productLabel')),'标题':clean(obj.get('title')),'原记录状态':clean(obj.get('state')),'记录时间':clean(obj.get('updatedAt') or obj.get('createdAt'))}
                if a.trace:
                    s=folder/'script.json';inside(s)
                    js=read(s)
                    p=folder/'实际提示词.txt';inside(p)
                    require(p.is_file() and digest(p)==obj['promptSha256'],'提示词与回执不一致，保留现场')
                    refs=[]
                    require(len(js['refs'])==len(js['referenceSha256']),'参考图清单不同步')
                    for f,h in zip(js['refs'],js['referenceSha256']):
                        loc=relative(f)
                        refs.append({'本地文件':loc,'校验一致':bool(loc and digest(Path(f))==h)})
                    source=relative(js.get('sourceFile'))
                    item.update({'实际提示词':p.read_text('utf-8-sig'),'校验一致':True,'参考图':refs,'原脚本合订文档':source if source else '未找到原路径，使用本条留存的提示词','回执':relative(ROOT/n),'说明':'此为本地回执，未重新发起任务。'})
                    emit(item);return
                rec=item
            elif a.trace:continue
            elif a.kind in ('all','video') and n.startswith('ai视频分工助手/meta/') and n.endswith('.json'):
                obj=checked(n)
                if not isinstance(obj,dict):bad+=1;continue
                rec={'分组':'视频工作台','编号':clean(obj.get('id') or Path(n).stem),'标题':clean(obj.get('label')),'商品':clean(obj.get('product')),'市场':clean(obj.get('market')),'记录时间':clean(obj.get('submitted_at'))}
            elif a.kind in ('all','prompts') and n.startswith('ai提示词库/') and n.lower().endswith(('.md','/task.json','/product.json')):
                rec={'分组':'提示词与原始资料','名称':Path(n).name}
                if n.endswith('/product.json'):rec['商品']=clean((checked(n) or {}).get('title',''))
            elif a.kind in ('all','purchases') and n.startswith('妙手自动化/output/') and n.endswith(('.xlsx','.csv')):
                rec={'分组':'采购与业务表','名称':Path(n).name}
            if rec is None:continue
            rec['位置']=relative(ROOT/n)
            if rec['位置'] is None:bad+=1;continue
            if term and not any(term in str(value).casefold() for value in rec.values()):continue
            rows.append((row[2],rec))
        except (KeyError,TypeError,ValueError,OSError):
            if a.trace:raise
            bad+=1
    if a.trace:raise ValueError('本机记录中没有找到这个分发编号')
    rows.sort(key=lambda row:row[0],reverse=True)
    emit({'查询时间':m['when'],'本机文件统计':summary(m),'说明':'仅查这台电脑的历史，当前发布和云端状态需要另行核实。','匹配':len(rows),'不可读或非标准记录':bad,'记录':[item for _,item in rows[:a.limit]]})
