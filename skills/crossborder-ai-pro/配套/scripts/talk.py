"""面向本机 Codex 的对话入口。默认只打开视频、妙手。"""
from pathlib import Path
import argparse,json,os,re,sys,subprocess,zipfile
from urllib.error import HTTPError
import pro
from pro import (init,emit,need,require,execute,environment,endpoint,localhost,
                 SCRIPTS,PY,ROOT,BASE,DISP,GATE,WATCH,VIDEO,ERP,CFG)

def read_only(args,cfg):
    p=argparse.ArgumentParser(description='读取本包观察台中已经采样的数据，不触发新一轮采集')
    p.add_argument('--confirmed',action='store_true')
    p.add_argument('--search',default='')
    p.add_argument('--limit',type=int,default=20)
    period=p.add_mutually_exclusive_group()
    period.add_argument('--all-dates',action='store_true',help='查询全部日期')
    period.add_argument('--date',help='北京时间 YYYY-MM-DD')
    p.add_argument('--sort',choices=('latest','six'),default='latest')
    p.add_argument('--snapshot',action='store_true',help='使用最后一轮采样的时间计算六小时销量')
    a=p.parse_args(args)
    if a.date:
        from datetime import date
        require(date.fromisoformat(a.date).isoformat()==a.date,'日期请用 YYYY-MM-DD')
    require(1<=a.limit<=10000,'条数须为 1 到 10000')
    return execute([need('node'),str(SCRIPTS/'sales.cjs'),'confirmed' if a.confirmed else 'all',str(a.limit),a.search,'all' if a.all_dates else (a.date or 'run'),a.sort,'sample' if a.snapshot else 'now'],WATCH,environment(cfg))
def watch_control(args):
    p=argparse.ArgumentParser(description='对当前目录的选品观察台操作')
    p.add_argument('action',choices=('pause','resume','add','confirm','unconfirm'))
    p.add_argument('values',nargs='*')
    p.add_argument('--apply',action='store_true')
    a=p.parse_args(args)
    if a.action=='add':
        require(len(a.values)==1 and a.values[0].startswith('https://'),'需要一条 TikTok Shop 美区链接')
        body={'url':a.values[0]};route='/api/targets'
    elif a.action in ('pause','resume'):
        require(not a.values,'暂停或恢复不需要其他参数')
        body={'paused':a.action=='pause'};route='/api/control'
    else:
        require(len(a.values)==2,'需要分组 ID 和商品 ID')
        body={'confirmed':a.action=='confirm','groupId':a.values[0],'productId':a.values[1]};route='/api/confirmations'
    if not a.apply:
        emit({'预览':body,'执行':False});return
    port=endpoint('watch')
    if a.action=='resume':
        status=localhost(port,'/api/monitor')
        require(not status.get('egoHold'),'请先在 Ego 中完成验证，再从观察台交还控制权。')
    try:
        res=localhost(port,route,body,timeout=40)
    except HTTPError as e:
        try:msg=json.load(e).get('error')
        except ValueError:msg=None
        raise ValueError(str(msg or '选品操作失败')) from None
    emit(res)
def main(args):
    if not args:args=['open']
    cmd,*tail=args
    if cmd in ('--help','help','-h'):
        print('双击默认启动视频与妙手。可用 open/start [both|video|erp|watch]、status、stop [all|video|erp|watch]、init、check、verify、install [codex|claude]、pair [erp|watch]、find、sales、watch、shops、erp-login、erp-sync、order、feishu、product、dispatch、ops、listing。')
        return
    if cmd=='install':
        import skill_link
        return skill_link.main(tail)
    if cmd=='check':return pro.check()
    if cmd=='verify':
        import recheck
        return recheck.main(tail)
    if cmd in ('status','overview'):return pro.overview()
    if cmd in ('open','start','stop'):
        p=argparse.ArgumentParser(prog=cmd)
        default='all' if cmd=='stop' else 'both'
        p.add_argument('which',choices=[default,'video','erp','watch'],nargs='?',default=default)
        p.add_argument('--market',default='us')
        options=p.parse_args(tail)
        choice=options.which
        if cmd=='stop':return pro.stop_services(choice)
        init()
        return pro.start_service(choice,show=(cmd=='open'),market=options.market)
    cfg=init()
    if cmd=='pair':
        require(tail in (['watch'],['erp']),'请选择 pair watch 或 pair erp')
        with pro.mutex():
            cfg=pro.check_workspace()
            cfg['双击第二页']=pro.NAMES[tail[0]]
            pro.save(CFG,cfg)
        emit({'双击时打开':['视频工作台',cfg['双击第二页']]})
        return
    if cmd=='init':emit({'工作区':str(ROOT),'状态':'已就绪'});return
    if cmd=='shops':
        import accounts
        return accounts.main(tail)
    if cmd=='find':
        import local_records
        return local_records.main(tail)
    if cmd=='sales':return read_only(tail,cfg)
    if cmd=='watch':return watch_control(tail)
    if cmd=='ops':
        import operations
        return operations.main(tail)
    if cmd=='feishu':return execute([*PY,str(SCRIPTS/'feishu.py'),*tail],Path.cwd(),environment(cfg))
    if cmd=='order':
        p=argparse.ArgumentParser(description='本人授权的 1688 订单，只读查询')
        p.add_argument('numbers',nargs='*')
        p.add_argument('--demo',action='store_true')
        p.add_argument('--export',action='store_true')
        a=p.parse_args(tail)
        require((a.demo and not a.numbers and not a.export) or (not a.demo and 1<=len(a.numbers)<=10 and all(re.fullmatch(r'[0-9]{1,30}',n) for n in a.numbers)),'请提供 1 到 10 个纯数字订单号，或单独使用 --demo')
        powershell=Path(os.environ.get('SystemRoot','C:/Windows'))/'System32/WindowsPowerShell/v1.0/powershell.exe'
        optional=['-Demo'] if a.demo else ['-OrderId',','.join(a.numbers)]+(['-Export'] if a.export else [])
        return execute([str(powershell),'-NoProfile','-NonInteractive','-File',str(SCRIPTS/'query-1688.ps1'),*optional],SCRIPTS,environment(cfg))
    if cmd=='dispatch' and tail and tail[0] in ('accounts','generate','publish'):endpoint('video')
    if cmd=='--confirm' and len(tail)>2 and tail[1]=='dispatch' and tail[2] in ('accounts','generate','publish'):endpoint('video')
    from legacy import business
    return business()
if __name__=='__main__':
    try:sys.exit(main(sys.argv[1:]))
    except (zipfile.BadZipFile,OSError,ValueError,TypeError,RuntimeError,KeyError,subprocess.SubprocessError,ImportError) as e:
        sys.exit('操作未完成。'+str(e))
    except KeyboardInterrupt:sys.exit(130)
