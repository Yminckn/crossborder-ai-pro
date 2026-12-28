"""Command line and the local studio share one guarded execution path."""
from __future__ import annotations
import argparse, json, os, re, sys, shutil, tempfile, subprocess, sqlite3, threading, traceback
from pathlib import Path
import pro
from ops2 import reports
from ops2.shops import monitor
from ops2.orders import orders
from ops2.discovery import photos,discover
from ops2.europe import europe
from ops2.campaigns import flash
from ops2.research import research
from ops2.editor import edit
from ops2.production import generate,write_batch,pricing,handoff,accept_trial
from ops2.media import media,review
from ops2.intake import intake
from ops2.sourcing import sourcing
from ops2.sheets import sheets
from ops2.distribution import schedule,stats
from ops2.core import Context,load,dump,need,now,digest,safe_replace,tag
ACTIONS={f.__name__:f for f in (monitor,orders,photos,discover,europe,flash,research,edit,generate,schedule,stats,pricing,sourcing,media,review,sheets,handoff,accept_trial,intake)}
ACTIONS['write']=write_batch
SAMPLES=pro.SKILL/'assets'/'operations'
TEMPLATES=pro.SKILL/'assets'/'jobs'
TEST_HOME=pro.BASE/'本地演示'
WORK_HOME=pro.BASE/'对话记录'
BUSY=threading.Lock()
BLOCK=re.compile(r'(?i)^(api[-_]?key|password|client[_-]?secret|(?:access|refresh|session|id)[_-]?token|authorization|cookie|token|secret|app[_-]?key|app[_-]?secret|private[_-]?key|api[_-]?secret|session[_-]?id|密钥|密码|令牌|登录凭据)$')

def check_keys(obj,depth=0):
    need(depth<48,'任务单层次过深')
    if isinstance(obj,dict):
        for key,value in obj.items():
            need(not BLOCK.fullmatch(key.strip()),'请从任务中移除登录信息或密钥，仅使用本机设置或指定的环境变量')
            check_keys(value,depth+1)
    if isinstance(obj,list):
        for value in obj:check_keys(value,depth+1)

def describe(exc):
    if isinstance(exc,KeyError):return '缺少所需字段 '+str(exc)[:100]+'，请对照对应任务模板'
    if isinstance(exc,FileNotFoundError):return '文件不存在，检查路径和工作区。'+Path(exc.filename or '').name
    if isinstance(exc,subprocess.TimeoutExpired):return '操作超时。外部请求结果未知，请查原回执，勿重交。'
    if isinstance(exc,ModuleNotFoundError):return '当前 Python 缺少 '+str(exc.name)+'，请按安装说明配置'
    msg=str(exc).strip() if str(exc).strip() else type(exc).__name__
    msg=re.sub(r'(?i)(bearer +|(?:key|token|password|secret|cookie|authorization)[\s"=:]+)[^\s,}]+',r'\1[仅本机可见]',msg)
    msg=re.sub(r'(https://[^?\s]+)\?[^\s]+',r'\1',msg)
    return msg[:500]

def completed(r):
    if any(r.get(k) for k in ('failed','error','batchError','unconfirmed')):return False
    if r.get('found') is False:return False
    for rec in [r.get('receipt') or {}]+list(r.get('receipts') or [])+list(r.get('results') or []):
        if isinstance(rec,dict) and (rec.get('batchError') or rec.get('code') or rec.get('verified') is False):return False
    return True

def contract(job,result):
    """A worked example only passes if its critical outcomes hold."""
    a=job['action']
    if a=='monitor':ok=result['qualified']==2 and not next(x for x in result['observations'] if x['market']=='de')['eligible'] and result['prices'][0]['saleUSD']=='19.99'
    elif a=='photos':ok=len(result['matches'])==3 and result['matches'][0]['score']>60 and result['quotes'][0]['totalCNY']=='164.40' and result['quotes'][1]['totalCNY'] is None
    elif a=='europe':ok=result['markets']==4 and result['products']==2 and result['skus']==2
    elif a=='flash':ok=result['ready']==1 and result['blocked']==2 and result['items'][0]['price']=='11.90' and all(v['ready']==bool(v['price']) for v in result['items'])
    elif a=='orders':ok=(result['orders'],result['packages'],result['newOrders'],result['statusChanges'])==(3,4,2,1) and (result['last48hOrders'],result['last168hOrders'],result['unknownTimeOrders'])==(1,2,1)
    elif a=='research':ok=result['directions']==64 and result['localizedBoards']==320 and result['priority']==12 and result['shotBeats']==600 and result['recent24h']==1 and result['thresholdCount']==1 and len(result['media'][0]['timeline'])>=15
    elif a=='generate':ok=result['count']==5 and result['estimate']=='96.00' and result['realSubmission'] is False
    elif a=='edit':ok=result['completed']==2 and all(x.get('fullDecode') and x.get('avDiffMs',999)<150 and not x.get('published') for x in result['items'])
    elif a=='schedule':ok=result['submitted']==0 and result['count']==10 and len({(r['scriptId'],r['creatorId']) for r in result['rows']})==5 and all(r['dayCount']<=r['limit'] for r in result['rows'])
    elif a=='stats':ok=(result['count'],result['over400'],result['high600'],result['unknown'])==(10,6,3,2)
    elif a=='sourcing':ok=not result['missing'] and result['matches'][0]['sameSource'] and result['sizes']==1
    elif a=='review':ok=result['samples']==100 and len(result['structure'])==3 and len(result['retained'])==2
    else:ok=completed(result)
    need(ok,'示例结果不符合预期，请检查输出。'+str(next((r.get('error') for r in result.get('items',[]) if r.get('error')),'')))

def run_job(job,folder,online=False,approval=None,*,demo_root=None,validate=False):
    check_keys(job)
    need(isinstance(job,dict),'请打开 JSON 任务对象')
    action=tag(job.get('action'))
    need(action in ACTIONS,'未知模块 '+action)
    demo=job.get('example') is True
    need(not demo or not online and not approval,'示例禁止连接外部服务。请新建自己的正式任务')
    need(not demo or job.get('source') not in ('confirmed','miaoshou') and action not in ('write','discover','handoff','accept_trial','intake')
        and not (action=='generate' and job.get('operation','estimate')!='estimate'),'示例不能读取真实工作区')
    need(not approval or online,'执行需先预览，再同时传入 --online 和 --commit 核对码')
    need(not (online or approval) or not job.get('template'),'空白模板不可执行，请填写本人的资料并删除 template 标志')
    if online or approval:
        need(not re.search(r'"@example/|"(?:sample_|demo-)|"DEMO-',json.dumps(job,ensure_ascii=False)),'联网时请将模拟编号与示例素材换成本人的信息')
    cfg=pro.check_workspace() if (online or action in ('write','handoff') or (action=='generate' and job.get('operation','estimate')!='estimate') or
               job.get('source')=='confirmed') else (pro.read(pro.CFG) if not demo and pro.CFG.is_file() else {})
    root=(demo_root or TEST_HOME) if demo else WORK_HOME
    ctx=Context(job,folder,root=root,online=online,approval=approval,config=cfg)
    mode='离线示例' if demo else '核准执行' if approval else '联网预检或回查' if online else '本地处理'
    with BUSY:
        try:
            result=ACTIONS[action](ctx)
            need(isinstance(result,dict),'模块没有返回有效结果')
            if approval:need(ctx.proof==approval,'该操作无需提交，未执行外部写入')
            ok=completed(result)
            if validate:contract(job,result)
            receipt={'title':reports.NAMES[action],'action':action,'requestId':ctx.request,'ok':ok,'mode':mode,'time':now(),
                     'page':str(ctx.out/'index.html'),'directory':str(ctx.out),'summary':reports.summary(action,result)}
            if ctx.proof and online and not approval and not demo:
                receipt.update(proof=ctx.proof,switch=ctx.switch,enabled=ctx.config.get(ctx.switch) is True)
            dump(ctx.out/'结果.json',{'receipt':receipt,'result':result})
            reports.report(ctx,result,receipt)
            return receipt
        except Exception as exc:
            dump(ctx.out/'最近异常.json',{'time':now(),'message':describe(exc),'mode':mode,'request':ctx.request})
            raise

def demo(root=None,announce=None):
    root=Path(root or TEST_HOME).resolve()
    root.mkdir(exist_ok=True,parents=True)
    reports_list=[]
    files=sorted(SAMPLES.glob('*.json'))
    need(len(files)>=10,'缺少演示任务，请完整解压交付包')
    for path in files:
        if announce:announce(path.stem)
        try:
            j=load(path)
            need(j.get('example') is True,'仅可执行明确标记的离线示例')
            receipt=run_job(j,path.parent,demo_root=root,validate=True)
        except Exception as exc:
            receipt={'ok':False,'title':path.stem,'error':describe(exc)}
        reports_list.append(receipt)
    result={'ok':all(r['ok'] for r in reports_list),'count':len(files),'passed':sum(r['ok'] for r in reports_list),
            'page':str(root/'index.html'),'directory':str(root),'reports':reports_list,
            'summary':f"离线示例通过 {sum(r['ok'] for r in reports_list)} / {len(files)}"}
    reports.index(root,reports_list)
    dump(root/'验收记录.json',result)
    return result

def main(argv):
    p=argparse.ArgumentParser(description='跨境运营任务 · 执行前核对目标、费用与范围',allow_abbrev=False)
    sub=p.add_subparsers(dest='cmd',required=True)
    r=sub.add_parser('run',allow_abbrev=False,help='执行一份任务单')
    r.add_argument('file',type=Path)
    r.add_argument('--online',action='store_true')
    r.add_argument('--commit',metavar='核对码')
    d=sub.add_parser('demo',help='离线验收全部模块')
    d.add_argument('--out',type=Path)
    d.add_argument('--open',action='store_true')
    t=sub.add_parser('templates',help='导出可编辑的示例和空白任务模板到一个新文件夹')
    t.add_argument('--out',type=Path)
    sub.add_parser('list',help='查看所有任务名称')
    args=p.parse_args(argv)
    try:
        if args.cmd=='list':
            pro.emit({'modules':{k:reports.NAMES[k] for k in ACTIONS},'examples':[str(f) for f in sorted(SAMPLES.glob('*.json'))]})
            return 0
        if args.cmd=='templates':
            dest=(args.out or pro.BASE/'任务单模板').resolve()
            need(not dest.exists(),'请使用新目录，已有模板保留不变')
            shutil.copytree(SAMPLES,dest/'离线示例')
            if TEMPLATES.is_dir():shutil.copytree(TEMPLATES,dest/'业务模板')
            print('已导出到',dest)
            return 0
        if args.cmd=='demo':
            result=demo(args.out,lambda s:print('正在校验',s,file=sys.stderr,flush=True))
            if args.open:os.startfile(result['page'])
        else:
            path=args.file.resolve()
            need(path.is_file() and path.suffix.lower()=='.json','请提供 .json 任务文件')
            result=run_job(load(path),path.parent,args.online,args.commit)
        pro.emit(result)
        return 0 if result['ok'] else 2
    except Exception as exc:
        print('操作未完成，'+describe(exc),file=sys.stderr)
        return 2

if __name__=='__main__':
    raise SystemExit(main(sys.argv[1:]))
