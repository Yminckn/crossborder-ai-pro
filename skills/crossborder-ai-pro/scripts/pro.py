"""Crossborder AI Pro. Local bootstrap, inventory, receipts and explicit operational commands."""
from pathlib import Path
from urllib.request import build_opener, ProxyHandler
from datetime import datetime
import argparse, hashlib, importlib.util, json, os, re, shutil, socket, subprocess, sys, tempfile, time
SKILL=Path(__file__).resolve().parents[1]
BASE=Path(os.environ.get('LOCALAPPDATA',str(Path.home()))) / 'CrossborderAI' / 'Pro'
ROOT=BASE/'workspace'
CFG=ROOT/'本机设置.json'
BIN=SKILL/'assets'/'runtime'
VERSION='1.0.0'  # Keep the original 1.0 workspace and its user settings.
GATE=ROOT/'总控'/'gateway'
WATCH=ROOT/'选品程序'
ERP=ROOT/'妙手自动化'
VIDEO=ROOT/'ai视频分工助手'
DISP=ROOT/'ai视频分发助手'
LIB=ROOT/'ai提示词库'
PY=[sys.executable,'-B','-X','utf8']
def emit(obj): print(json.dumps(obj,ensure_ascii=False,indent=2))
def read(path): return json.loads(path.read_text(encoding='utf-8-sig'))
def save(path,obj):
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(json.dumps(obj,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
def require(cond,msg):
    if not cond: raise ValueError(msg)
def digest(file):return hashlib.sha256(file.read_bytes()).hexdigest()
def manifest():
    m=read(SKILL/'assets/runtime-manifest.json')
    for rel,expected in m.items():
        src=BIN/rel
        require(src.resolve().is_relative_to(BIN.resolve()) and src.is_file() and digest(src)==expected,'文件校验失败 '+rel)
    # The module guides are part of the download, never part of a live prompt library.
    return {rel:digest for rel,digest in m.items() if not rel.endswith('/README.md')}
def check_workspace():
    require(CFG.is_file(),'请先运行 init 建立独立工作区')
    require(not ROOT.is_symlink() and read(ROOT/'version.json').get('version')==VERSION,'工作区版本不一致，请保留原目录并联系交付者')
    for rel,expected in manifest().items():
        f=ROOT/rel
        require(f.resolve().is_relative_to(ROOT.resolve()) and f.is_file(),'工作区缺少文件 '+rel)
        actual=digest(f)
        # Only 1.0.0 had these exact files, before the header and sharing notice updates.
        previous_header=(rel=='ai视频分工助手/server.ts' and actual=='08f37d5078588ba73357af3af15136769511655402fdd26a053494530f01c7a8')
        previous_notice=(rel=='ai视频分工助手/ux.js' and actual=='90775700904b8db698d571441912a5e332e819d82517804cd1cb5210c9dbb502')
        require(actual==expected or previous_header or previous_notice,'工作区代码与交付版不符 '+rel)
    return read(CFG)
def defaults():
    return {'sourceDir':str(LIB),'workbenchRoot':str(VIDEO),'products':{},'history':[],
       'defaults':{'market':'us','channel':'business','generationMode':'per-request','allowOneGeneration':False,
       'review':'technical','postProcessing':'original','size':'720x1280','tz':'America/Los_Angeles',
       'hours':list(range(9,23)),'dailyPerAccount':3,'latestMinute':1320,'minGapMin':90,'jitterMin':0,
       'accountMode':'rotate','allowedUsernames':[],'replacements':{},'musicDefault':False,'titleTemplate':'{title}'}}
def init():
    require(os.name=='nt' and sys.version_info >= (3,10),'需要 Windows 和 Python 3.10 以上')
    m=manifest()
    if ROOT.exists():
        check_workspace()
        print('已初始化，保留设置和业务资料。')
    else:
        BASE.mkdir(exist_ok=True,parents=True)
        with tempfile.TemporaryDirectory(dir=BASE,prefix='init-') as temp:
            build=Path(temp)/'release'
            for rel,h in m.items():
                dest=build/rel
                dest.parent.mkdir(parents=True,exist_ok=True)
                shutil.copyfile(BIN/rel,dest)
                require(digest(dest)==h,'安装校验失败 '+rel)
            for d in ['ai视频分工助手/library','ai视频分工助手/pub','ai视频分工助手/meta','ai视频分工助手/output','ai视频分发助手/runs','ai提示词库/写稿任务','妙手自动化/data','总控/.sync-cache']:
                (build/d).mkdir(parents=True,exist_ok=True)
            save(build/'version.json',{'version':VERSION,'modules':len(m)})
            save(build/CFG.name,{'妙手店铺编号':'','平台店铺编号':'','平台店铺名称':'','飞书表格Token':'','飞书工作表ID':'','启用飞书同步':False,'允许真实上架和促销':False,'允许付费出片':False,'允许平台发布':False,'允许发布的美区账号':[]})
            save(build/DISP.name/'preferences.json',defaults())
            save(build/DISP.name/'agy写稿模型顺序.json',[])
            save(build/WATCH.name/'data/monitor.json',{'paused':True})
            build.rename(ROOT)
        print('初始化完成。未启动服务，未发起网络请求。')
    print('工作区',ROOT)
    print('设置',CFG)
    print('写稿模型',DISP/'agy写稿模型顺序.json')
def runtime(name):
    opts={'bun':[Path.home()/'.bun/bin/bun.exe',Path.home()/'.cherrystudio/bin/bun.exe'],
          'agy':[Path(os.environ.get('LOCALAPPDATA',''))/'agy/bin/agy.exe'],
          'chrome':[Path(os.environ.get('PROGRAMFILES',r'C:\Program Files'))/'Google/Chrome/Application/chrome.exe']}
    if name=='lark-cli':
        from feishu import find_cli
        return find_cli()
    return shutil.which(name) or next((str(p) for p in opts.get(name,[]) if p.is_file()),None)
def need(name):
    x=runtime(name)
    require(x,'缺少 '+name+'，请按配套说明安装后重新打开终端')
    return x
def ready():
    require(importlib.util.find_spec('PIL') is not None,'请先用当前 Python 安装 Pillow')
def localhost(port,route):
    with build_opener(ProxyHandler({})).open('http://127.0.0.1:'+str(port)+route,timeout=2) as res:
        return json.load(res)
def free(port):
    with socket.socket() as s:
        try:s.bind(('127.0.0.1',port));return True
        except OSError:return False
def check():
    print('跨境 AI 总控  |  商业完整版  1.1.0  ·  工作区  '+VERSION)
    print('通过校验的配套文件',len(manifest()))
    print('07 飞书模板','已找到' if (SKILL/'assets/templates/跨境运营飞书模板.xlsx').is_file() else '缺少')
    print('08 订单查询','已找到' if all((SKILL/'scripts'/f).is_file() for f in ['order-status.ps1','query-1688.ps1']) else '缺少')
    print('Python',sys.version.split()[0],'Windows',os.name=='nt')
    print('Pillow','已安装' if importlib.util.find_spec('PIL') else '缺少')
    for tool in ['node','chrome','bun','ffmpeg','ffprobe','agy','lark-cli']:
        print(tool,'已找到' if runtime(tool) else '未找到')
    if not ROOT.exists():
        print('尚未初始化，运行 init。');return
    cfg=check_workspace()
    print('工作区',ROOT)
    if runtime('node'):
        cp=subprocess.run([need('node'),'-p','require.resolve("playwright")'],cwd=WATCH,capture_output=True,timeout=12)
        print('选品 Playwright','已找到' if cp.returncode==0 else '未找到项目依赖，启动时将检查 Codex 运行库')
    for desc,ok in [('店铺编号',cfg.get('妙手店铺编号') and cfg.get('平台店铺编号')),('旧版美区飞书目标（07 无需填写）',cfg.get('飞书表格Token') and cfg.get('飞书工作表ID')),('写稿模型顺序',read(DISP/'agy写稿模型顺序.json')),('发布账号范围',cfg.get('允许发布的美区账号'))]:
        print(desc,'已填写' if ok else '待设置')
    for key in ['启用飞书同步','允许真实上架和促销','允许付费出片','允许平台发布']:print(key,'开启' if cfg.get(key) is True else '关闭')
    for port in (8796,18791,8787):print(port,'空闲' if free(port) else '已占用，核对使用者')
    print('检查未发起登录或业务请求。已填写不代表授权已生效。')
def overview():
    cfg=check_workspace()
    t=WATCH/'data/targets.json'
    data=read(t) if t.is_file() else {}
    emit({'workspace':str(ROOT),'targets':len(data.get('targets',[])),'confirmed':len(data.get('confirmations',[])),
        'recentListingReports':[str(f) for f in sorted((GATE.parent/'.sync-cache/us-listing/runs').glob('*/report.json'),key=lambda x:x.stat().st_mtime,reverse=True)[:8]],
        'scriptTasks':len(list((LIB/'写稿任务').glob('*/task.json'))),'productionLedgers':len(list((DISP/'runs/live').glob('*/record.json'))),
        'postingEnabled':cfg.get('允许平台发布') is True})
def environment(c):
    env={**os.environ,'PYTHONUTF8':'1','PYTHONDONTWRITEBYTECODE':'1','WORKSPACE_AUTO_SYNC':'0','CB_COMMIT':'0',
         'CB_MIAO_SHOP':str(c.get('妙手店铺编号','')).strip(),'CB_PLATFORM_SHOP':str(c.get('平台店铺编号','')).strip(),
         'CB_BOOK':str(c.get('飞书表格Token','')).strip(),'CB_TAB':str(c.get('飞书工作表ID','')).strip(),'CB_SHEET':'1' if c.get('启用飞书同步') is True else '0'}
    env['CB_COLLECT_ONLY']='0'
    env['CB_SHOP_NAME']=str(c.get('平台店铺名称','')).strip()
    for k in ['bun','ffmpeg','ffprobe']:
        if runtime(k):env[k.upper()]=runtime(k)
    for k in ['PROMPT_DIR','PORT','CB_WATCH_PORT','BUN_ENV','NODE_OPTIONS','PYTHONPATH','AUTONIMBUS_API_KEY','KANHAI_API_KEY','LINGTU_API_KEY','TEXT_API_KEY','IMAGE_API_KEY','ELEVENLABS_API_KEY','TEXT_API_BASE','TEXT_MODEL']:
        env.pop(k,None)
    return env
def execute(argv,cwd,env): return subprocess.run(argv,cwd=cwd,env=env).returncode
def erp_identity():
    d=localhost(18791,'/api/health')
    require(d.get('service')=='miaoshou-local' and d.get('workspace')==str(ERP),'妙手服务不属于此商业工作区，请核对端口 18791')
def start(which,env):
    opts={'watch':(8796,WATCH,['node','collector/runner.js']),'erp':(18791,ERP,[*PY,'server.py']),'video':(8787,VIDEO,['bun','--no-env-file','server.ts'])}
    port,wd,argv=opts[which]
    require(free(port),f'端口 {port} 已占用。请核对原服务，程序未停止或覆盖它。')
    if which!='erp':argv[0]=need(argv[0])
    if which=='video':env['PORT']=str(port)
    print('本机地址 http://127.0.0.1:'+str(port)+'/  保留本窗口，按 Ctrl+C 停止。',flush=True)
    return execute(argv,wd,env)
def dispatch(args,cfg,env):
    cmd,opts=args.operation,args.arguments
    require(cmd in ('list','choices','lookup','rehearse','status','failures','accounts','write','approve-writer','remember','generate','publish'),'未知操作')
    prefs=read(DISP/'preferences.json')
    require(Path(prefs['workbenchRoot']).resolve()==VIDEO.resolve() and Path(prefs['sourceDir']).resolve()==LIB.resolve(),'工作区路径与偏好文件不符')
    if cmd in ('write','approve-writer','remember','generate','publish','accounts'):
        require(args.confirm==cmd,'须先获得对应授权，然后在 dispatch 前加 --confirm '+cmd)
    if cmd=='write':
        require(read(DISP/'agy写稿模型顺序.json'),'请先填写 agy写稿模型顺序.json')
        need('agy')
        require(not any(v.startswith('--trial-dir') for v in opts),'试稿只允许在此工作区进行')
    if cmd in ('generate','publish'):
        require('--request' in opts and opts and re.fullmatch(r'S[A-Za-z0-9_-]+',opts[0]),'请传完整 S 编号和 --request 原任务编号')
        require('--retry' not in opts and not any(v.startswith(('--generate-only','--entries','--detach','--retry','--count')) for v in opts),'此入口每次仅执行一份定稿，不接受批量、强制重试或跳过等待')
        require(not any(v.startswith('--account') for v in opts),'账号范围从本机设置读取')
        require(opts.count('--request')==1 and opts.index('--request')+1<len(opts),'请传入唯一的批次号')
        job=opts[opts.index('--request')+1]
        require(re.fullmatch(r'[a-zA-Z0-9_-]{1,100}',job),'批次号仅限英文字母、数字、连字符和下划线')
        previous=DISP/'runs/requests'/(hashlib.sha256(job.encode('utf8')).hexdigest()+'.json')
        if cmd=='generate' or not previous.exists():
            require(cfg.get('允许付费出片') is True,'付费出片开关关闭。先核对本次费用和模型。')
        elif not cfg.get('允许付费出片') is True:
            entries=read(previous)['entries']
            require(len(entries)==1 and re.fullmatch(r'LT-[0-9A-F]{16}',entries[0]['traceCode']),'无可复用的单条任务')
            rec=read(DISP/'runs/live'/entries[0]['traceCode']/'record.json')
            require(rec.get('production',{}).get('approved') and not rec['production'].get('simulated') and rec.get('scriptId')==opts[0],'没有可复用的已审核成片')
        if cmd=='publish':
            require(cfg.get('允许平台发布') is True,'平台发布开关关闭')
            names=cfg.get('允许发布的美区账号')
            require(type(names)==list and names and all(isinstance(x,str) and re.fullmatch(r'@?[\w.]+',x) for x in names),'请先指定美区账号白名单')
            require(not any(v.startswith('--account') for v in opts),'账号范围从本机设置读取')
            opts+=['--accounts',','.join(names)]
        else: opts.append('--generate-only')
        cmd='publish'
    if cmd in ('rehearse','publish'):
        for tool in ['bun','ffmpeg','ffprobe']:need(tool)
    return execute([need('node'),'dispatch.mjs',cmd,*opts],DISP,env)
def main():
    p=argparse.ArgumentParser(description='跨境 AI 总控 · 商业完整版',allow_abbrev=False)
    p.add_argument('--confirm',help='仅在明确获准后，提供本次操作名')
    sub=p.add_subparsers(dest='action',required=True)
    for n in ['init','check','overview','settings','erp-login','erp-sync']:sub.add_parser(n)
    sub.add_parser('start').add_argument('service',choices=['watch','erp','video'])
    a=sub.add_parser('dispatch');a.add_argument('operation');a.add_argument('arguments',nargs=argparse.REMAINDER)
    a=sub.add_parser('product');a.add_argument('id');a.add_argument('--request',required=True);a.add_argument('--market',default='US');a.add_argument('--platform',required=True);a.add_argument('--seconds',required=True,type=int);a.add_argument('--requirements',default='');a.add_argument('--source-json',type=Path);a.add_argument('--image',action='append',type=Path,default=[])
    a=sub.add_parser('listing');a.add_argument('source',help='美区 19 位来源商品号');m=a.add_mutually_exclusive_group();m.add_argument('--apply',action='store_true');m.add_argument('--collect-only',action='store_true');a.add_argument('--resume',action='store_true');a.add_argument('--shop')
    a=sub.add_parser('decision');a.add_argument('source');a.add_argument('--same');a.add_argument('--review-id',required=True);a.add_argument('--reply-ref',required=True)
    args=p.parse_args()
    op=args.action
    if op=='init':return init()
    if op=='check':return check()
    if op=='overview':return overview()
    cfg=check_workspace();env=environment(cfg)
    if op=='settings':os.startfile(str(ROOT));return
    if op=='start':return start(args.service,env)
    if op=='dispatch':return dispatch(args,cfg,env)
    if op=='erp-login':
        require(free(19228),'专用登录窗口已打开或端口被占用')
        profile=ERP/'.runtime/chrome-profile'
        profile.mkdir(parents=True,exist_ok=True)
        subprocess.Popen([need('chrome'),'--user-data-dir='+str(profile),'--remote-debugging-port=19228','--remote-debugging-address=127.0.0.1','--no-first-run','https://erp.91miaoshou.com/'],env=env)
        print('请在专用窗口登录自己的妙手，授权同步后关闭该窗口。');return
    if op=='erp-sync':
        require(args.confirm=='erp-sync','首次连接需要本人授权')
        return execute([*PY,'scripts/ui_api.py','sync'],ERP,env)
    ready()
    if op=='product':
        argv=[*PY,'dispatch_product.py',args.id,'--request',args.request,'--market',args.market,'--platform',args.platform,'--seconds',str(args.seconds),'--requirements',args.requirements]
        if args.source_json:argv+=['--source-json',str(args.source_json.resolve(strict=True))]
        else:erp_identity()
        for f in args.image:argv+=['--image',str(f.resolve(strict=True))]
        return execute(argv,GATE,env)
    require(re.fullmatch('[0-9]{19}',args.source),'请使用美区 19 位来源号')
    require(env['CB_SHOP_NAME'] and all(re.fullmatch('[0-9]{1,25}',env[k]) for k in ('CB_MIAO_SHOP','CB_PLATFORM_SHOP')),'请先设置两个店铺编号和准确的店铺名称')
    argv=[*PY,'confirmed_batch.py']
    if op=='decision':
        require(args.confirm=='decision','需用户明确回复同款或新品')
        if args.same:require(re.fullmatch('[0-9]{19}',args.same),'对照商品编号无效')
        argv+=(['--confirm-same',args.source,args.same] if args.same else ['--confirm-new',args.source])
        argv+=['--review-id',args.review_id,'--reply-ref',args.reply_ref]
    else:
        if args.collect_only:
            require(args.confirm=='collect' and args.shop==env['CB_MIAO_SHOP'],'仅采集也会写入采集箱，请核对店铺并确认 collect')
            env.update(CB_COMMIT='1',CB_COLLECT_ONLY='1',CB_SHEET='0')
        elif args.apply:
            require(cfg.get('允许真实上架和促销') is True and args.confirm=='listing' and args.shop==env['CB_MIAO_SHOP'],'须明确授权采集、上架、定价、促销及所选同步，核对 --shop 并开启本机设置')
            if env['CB_SHEET']=='1':
                require(env['CB_BOOK'] and env['CB_TAB'],'请指定飞书表和工作表')
                need('lark-cli')
            env['CB_COMMIT']='1'
        else:argv+=['--review-only']
        argv+=(['--resume',args.source] if args.resume else ['--link','https://shop.tiktok.com/us/pdp/'+args.source])
    return execute(argv,GATE,env)
if __name__=='__main__':
    try:sys.exit(main())
    except (OSError,ValueError,KeyError,TypeError,subprocess.SubprocessError) as e:sys.exit('操作未完成：'+str(e))
    except KeyboardInterrupt:sys.exit(130)
