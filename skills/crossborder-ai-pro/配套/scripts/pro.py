"""工作区、运行环境与本机服务。只认当前解压目录。"""
from pathlib import Path
from urllib.request import build_opener, ProxyHandler, Request, HTTPRedirectHandler
from urllib.error import HTTPError
from contextlib import contextmanager
import argparse, ctypes, hashlib, importlib.util, json, os, re, shutil, socket, subprocess, sys, tempfile, time

SCRIPTS=Path(__file__).resolve().parent
SKILL=SCRIPTS.parent
PACKAGE=SKILL.parent
BASE=PACKAGE/'本机'
ROOT=BIN=PACKAGE/'AI项目'
CFG=ROOT/'本机设置.json'
GATE=ROOT/'总控'/'gateway'
WATCH=ROOT/'选品程序'
ERP=ROOT/'妙手自动化'
VIDEO=ROOT/'ai视频分工助手'
DISP=ROOT/'ai视频分发助手'
LIB=ROOT/'ai提示词库'
TOOLS=SKILL/'tools'
PY=[sys.executable,'-B','-X','utf8']
DEFAULT={'erp':18791,'video':8787,'watch':8796}
NAMES={'video':'视频工作台','erp':'妙手工作台','watch':'选品观察台'}
FOLDER={'erp':ERP,'video':VIDEO,'watch':WATCH}
HEALTH={'erp':'/api/health','video':'/api/workspace/health','watch':'/api/local-health'}
STATE=BASE/'当前服务.json'
VERIFY=os.environ.get('CB_NATIVE_VERIFY')=='1'
def emit(obj): print(json.dumps(obj,ensure_ascii=False,indent=2))
def read(path): return json.loads(path.read_text(encoding='utf-8-sig'))
def save(path,obj):
    path.parent.mkdir(parents=True,exist_ok=True)
    fd,t=tempfile.mkstemp(dir=path.parent,suffix='.tmp')
    try:
        with os.fdopen(fd,'w',encoding='utf-8') as f:
            json.dump(obj,f,ensure_ascii=False,indent=2)
        os.replace(t,path)
    finally:
        Path(t).unlink(missing_ok=True)
def require(cond,msg):
    if not cond:raise ValueError(msg)
def digest(file):
    with open(file,'rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
def inside(folder):
    require(folder.resolve().is_relative_to(PACKAGE) and not folder.is_symlink() and not getattr(os.path,'isjunction',lambda p:False)(folder), '检测到外部目录映射，请在独立解压目录运行 '+folder.name)
def verify():
    manifest=read(SKILL/'程序核对.json')
    changed=[]
    for rel,expected in manifest.items():
        path=ROOT/rel
        inside(path)
        if not path.is_file() or digest(path)!=expected:changed.append(rel)
    return dict(checked=len(manifest),changes=changed)
def runtime(name):
    suffix=name+'.exe' if os.name=='nt' else name
    local=[TOOLS/name/suffix,TOOLS/suffix]
    if name in ('ffmpeg','ffprobe'):local+=[TOOLS/'ffmpeg/bin'/suffix,VIDEO/'.runtime/ffmpeg/bin'/suffix]
    byuser=Path(os.environ.get('LOCALAPPDATA',''))
    opts={'bun':[Path.home()/'.bun/bin/bun.exe',Path.home()/'.cherrystudio/bin/bun.exe'],
          'node':[Path(os.environ.get('ProgramFiles','C:/Program Files'))/'nodejs/node.exe'],
          'agy':[byuser/'agy/bin/agy.exe',Path.home()/'AppData/Local/agy/bin/agy.exe'],
          'ego-browser':[Path.home()/'.local/share/ego/active_version_dir/ego-browser.exe'],
          'chrome':[Path(os.environ.get(k,'C:/Program Files'))/'Google/Chrome/Application/chrome.exe' for k in ('PROGRAMFILES','PROGRAMFILES(X86)','LOCALAPPDATA')]}
    if name=='lark-cli':
        from feishu import find_cli
        return find_cli()
    candidates=local+opts.get(name,[])
    onpath=shutil.which(suffix)
    if onpath:candidates.append(Path(onpath))
    return next((str(p.resolve()) for p in candidates if p.is_absolute() and p.is_file()),None)
def need(name):
    exe=runtime(name)
    require(exe,'未找到 '+name+'。请检查便携包是否解压完整，按使用说明配置所需的外部软件。')
    return exe
def ready():
    require(importlib.util.find_spec('PIL') is not None,'请先用当前 Python 安装 Pillow')
def execute(argv,cwd,env): return subprocess.run(argv,cwd=cwd,env=env).returncode
@contextmanager
def mutex():
    inside(BASE)
    BASE.mkdir(exist_ok=True)
    with (BASE/'启动锁').open('a+b') as f:
        if os.name=='nt':
            import msvcrt
            f.seek(0)
            for i in range(3600):
                try:msvcrt.locking(f.fileno(),msvcrt.LK_NBLCK,1);break
                except OSError:
                    if i==3599:raise ValueError('另一窗口正在启动工作台，请稍后重试')
                    time.sleep(.1)
        try: yield
        finally:
            if os.name=='nt':
                f.seek(0);msvcrt.locking(f.fileno(),msvcrt.LK_UNLCK,1)
def init():
    from legacy import defaults
    import workspace
    with mutex():
        workspace.prepare()
        for path in [ROOT, ERP, VIDEO, WATCH, DISP, LIB, GATE, CFG, VIDEO/'library',VIDEO/'pub',VIDEO/'meta',VIDEO/'output',
                     VIDEO/'output_orig',VIDEO/'materials',VIDEO/'scripts/fx/voice',VIDEO/'scripts/fx/bgm',DISP/'runs',
                     LIB/'写稿任务',ERP/'data',ROOT/'总控/.sync-cache',WATCH/'data',BASE/'对话记录']:
            inside(path)
            if path!=CFG:path.mkdir(exist_ok=True,parents=True)
        required=['ai视频分工助手/server.ts','妙手自动化/server.py','选品程序/collector/runner.js','ai视频分发助手/dispatch.mjs','总控/gateway/dispatch_product.py']
        require(all((ROOT/x).is_file() for x in required),'文件不完整，请先完整解压整个文件夹。')
        if not CFG.exists():save(CFG,read(SKILL/'默认配置.json'))
        pref=DISP/'preferences.json'
        inside(pref)
        if not pref.exists():save(pref,defaults())
        else:
            settings=read(pref)
            rel={'sourceDir':str(LIB),'workbenchRoot':str(VIDEO)}
            if any(settings.get(k)!=v for k,v in rel.items()):
                settings.update(rel)
                save(pref,settings)
        # 原程序会自动保存用户自己的开关状态。全新副本首次启动暂停，避免登录前触发采集。
        initial={WATCH/'data/monitor.json':{'paused':True,'status':'paused'},WATCH/'data/live.json':{},
                 WATCH/'data/targets.json':{'version':1,'targets':[],'confirmations':[]}}
        for f,val in initial.items():
            inside(f)
            if not f.exists():save(f,val)
        workspace.finish()
    return check_workspace()
def check_workspace():
    for f in (ROOT,VIDEO,ERP,WATCH,DISP,LIB,CFG,DISP/'preferences.json',BASE,STATE):inside(f)
    require(CFG.is_file(),'请先执行 init')
    prefs=read(DISP/'preferences.json')
    require(Path(prefs['sourceDir']).resolve()==LIB and Path(prefs['workbenchRoot']).resolve()==VIDEO,'视频目录与当前包不符，先执行 init')
    return read(CFG)
def records():
    if not STATE.exists():return {}
    obj=read(STATE)
    return obj.get('items',{}) if obj.get('location')==str(PACKAGE) else {}
def record(items):
    save(STATE,dict(location=str(PACKAGE),items=items))
def url(port):
    require(isinstance(port,int) and 1024<=port<=65535,'无效服务端口')
    return 'http://127.0.0.1:'+str(port)
class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None
def localhost(port,route,body=None,timeout=2):
    endpoint=url(port)
    headers={'Accept':'application/json','Origin':endpoint,'Content-Type':'application/json'}
    data=json.dumps(body,ensure_ascii=False).encode() if body is not None else None
    req=Request(endpoint+route,headers=headers,data=data)
    with build_opener(ProxyHandler({}),NoRedirect()).open(req,timeout=timeout) as res:
        return json.load(res)
def free(port):
    try:
        with socket.socket() as s:
            if hasattr(socket,'SO_EXCLUSIVEADDRUSE'):s.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
            s.bind(('127.0.0.1',port))
        return True
    except OSError:return False
def fingerprint(pid,kill=None):
    """通过 Windows 创建时间防止 PID 复用。停服需要当前进程句柄匹配。"""
    if os.name!='nt':return None
    from ctypes import wintypes as wt
    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    kernel.OpenProcess.argtypes=[wt.DWORD,wt.BOOL,wt.DWORD];kernel.OpenProcess.restype=wt.HANDLE
    kernel.GetProcessTimes.argtypes=[wt.HANDLE]+[ctypes.POINTER(wt.FILETIME)]*4
    kernel.CloseHandle.argtypes=[wt.HANDLE];kernel.TerminateProcess.argtypes=[wt.HANDLE,wt.UINT]
    kernel.WaitForSingleObject.argtypes=[wt.HANDLE,wt.DWORD]
    h=kernel.OpenProcess(0x1000|0x100000|(1 if kill else 0),False,int(pid))
    if not h:return None
    try:
        times=[wt.FILETIME() for i in range(4)]
        if not kernel.GetProcessTimes(h,*[ctypes.byref(t) for t in times]) or kernel.WaitForSingleObject(h,0)!=258:return None
        stamp=str((times[0].dwHighDateTime<<32)|times[0].dwLowDateTime)
        if kill is not None:
            require(stamp==kill,'进程已改变，不执行停止')
            require(kernel.TerminateProcess(h,0) and kernel.WaitForSingleObject(h,4500)==0,'无法停止该服务')
        return stamp
    finally:kernel.CloseHandle(h)
def owned(which,entry):
    if not entry or not entry.get('stamp'):return False
    try:
        if fingerprint(entry['pid'])!=entry['stamp']:return False
        info=localhost(int(entry['port']),HEALTH[which])
        root=info.get('workspace') or info.get('root')
        return (info.get('service') or info.get('app'))=={'erp':'miaoshou-local','video':'video-workbench','watch':'native-watch'}[which] and info.get('pid')==entry['pid'] and root and Path(root).resolve()==FOLDER[which]
    except (ValueError,OSError,TypeError,KeyError,AttributeError):return False
def endpoint(which):
    entry=records().get(which)
    require(owned(which,entry),NAMES[which]+'未由当前包启动。请运行 start '+which)
    return entry['port']
def erp_identity():return endpoint('erp')
def environment(c,items=None):
    env={**os.environ,'PYTHONUTF8':'1','PYTHONDONTWRITEBYTECODE':'1','PYTHON':sys.executable,'CB_COMMIT':'0',
         'CB_MIAO_SHOP':str(c.get('妙手店铺编号','')).strip(),'CB_PLATFORM_SHOP':str(c.get('平台店铺编号','')).strip(),
         'CB_BOOK':str(c.get('飞书表格Token','')).strip(),'CB_TAB':str(c.get('飞书工作表ID','')).strip(),
         'CB_EU_BOOK':str(c.get('欧盟飞书表格Token','')).strip(),'CB_EU_TAB':str(c.get('欧盟工作表ID','')).strip(),
         'CB_SHEET':'1' if c.get('启用飞书同步') is True else '0','CB_COLLECT_ONLY':'0',
         'CB_LARK_CLI':runtime('lark-cli') or '', 'CB_SHOP_NAME':str(c.get('平台店铺名称','')).strip(),
         'CB_ERP_DIR':str(ERP),'WORKSPACE_AUTO_SYNC':'0' if VERIFY or not c.get('自动同步视频状态',False) else '1'}
    for k in ['PROMPT_DIR','PORT','WORKSPACE_PORT','BUN_ENV','NODE_OPTIONS','PYTHONPATH','PYTHONHOME','BUN_OPTIONS','AUTONIMBUS_API_KEY','KANHAI_API_KEY','LINGTU_API_KEY','TEXT_API_KEY','IMAGE_API_KEY','ELEVENLABS_API_KEY','TEXT_API_BASE','TEXT_MODEL','IMAGE_API_BASE','IMAGE_MODEL','ELEVENLABS_BASE','TIKTOK_PROXY','GEELARK_TOKEN','GEELARK_APP_ID','LINGTU_CLI_KEY','VOLCENGINE_SPEECH_API_KEY','LINGTU_CASE_KEY','LINGTU_CASE_API_KEY','LINGTU_API_BASE','LINGTU_BASE_URL','CB_REQUIRE_COST','CB_MIN_MARGIN_USD','BUN','FFMPEG','FFPROBE']:
        env.pop(k,None)
    locations=[]
    for k in ['bun','node','ffmpeg','ffprobe']:
        loc=runtime(k)
        if loc:
            env[k.upper()]=loc
            locations.append(str(Path(loc).parent))
    env['CB_EGO_BIN']=runtime('ego-browser') or ''
    if runtime('agy'):locations.append(str(Path(runtime('agy')).parent))
    env['PATH']=os.pathsep.join([str(Path(sys.executable).parent),*dict.fromkeys(locations),env.get('PATH','')])
    items=records() if items is None else items
    for service in DEFAULT:
        e=items.get(service,{})
        # Never fall back to the author's default hosts when a service hasn't started.
        env['CB_'+service.upper()+'_PORT']=str(e['port'] if owned(service,e) else 1)
    return env
def allocate(which,items):
    old=items.get(which,{})
    pref=DEFAULT[which]
    ports=([old['port']] if old.get('port') else [])+([] if VERIFY else [pref])
    inuse={v.get('port') for k,v in items.items() if k!=which}
    for port in ports:
        if port not in inuse and free(port):return port
    with socket.socket() as s:
        s.bind(('127.0.0.1',0))
        return s.getsockname()[1]
def _launch(which,items,cfg):
    old=items.get(which,{})
    if owned(which,old):
        if which=='video':
            require(old.get('erpPort')==items['erp']['port'],'妙手端口已变动。请在当前包停止视频服务后再启动。')
        return old
    if old.get('stamp') and fingerprint(old['pid'])==old['stamp']:
        raise ValueError(NAMES[which]+'仍在运行但健康检查未完成。暂不重复启动。')
    port=allocate(which,items)
    env=environment(cfg,items)
    env['CB_'+which.upper()+'_PORT']=str(port)
    if which=='erp':
        cmd=[*PY,str(SCRIPTS/'erp_local.py'),'--port',str(port)]
    elif which=='video':
        env['PORT']=str(port)
        cmd=[need('bun'),'--no-env-file','--no-install','server.ts']
    else:
        cmd=[need('node'),'collector/runner.js','--resume']
    opts={'creationflags':getattr(subprocess,'CREATE_NO_WINDOW',0)|getattr(subprocess,'CREATE_NEW_PROCESS_GROUP',0)}
    log=BASE/(NAMES[which]+'.log')
    inside(log)
    with log.open('ab') as output:
        child=subprocess.Popen(cmd,stdin=subprocess.DEVNULL,stdout=output,stderr=output,cwd=FOLDER[which],env=env,**opts)
    e={'pid':child.pid,'stamp':fingerprint(child.pid),'port':port}
    if which=='video':e['erpPort']=items['erp']['port']
    for attempt in range(380):
        if child.poll() is not None:break
        if owned(which,e):
            items[which]=e
            record(items)
            return e
        time.sleep(.085)
    if child.poll() is None:
        child.terminate()
        child.wait(timeout=5)
    raise ValueError(NAMES[which]+'启动失败，日志见 '+str(log))
def start_service(which='both',show=False,market='us'):
    require(market in ('us','de','fr','it','es','uk','ca','au','nl','pt','pl'),'请选择工作台支持的市场')
    cfg=check_workspace()
    second='watch' if which=='both' and show and cfg.get('双击第二页')=='选品观察台' else 'erp'
    names=['video',second] if which=='both' else [which]
    if 'video' in names:need('bun')
    if 'watch' in names:need('node')
    with mutex():
        items=records()
        if 'video' in names or 'erp' in names:_launch('erp',items,cfg)
        for target in names:
            if target!='erp':_launch(target,items,cfg)
        urls={n:url(items[n]['port'])+('/?market='+market if n=='video' else '/') for n in names}
    for name,address in urls.items():
        print(NAMES[name],address,flush=True)
        if show:os.startfile(address)
def stop_services(which):
    with mutex():
        items=records()
        results={}
        for name in (['video','watch','erp'] if which=='all' else [which]):
            entry=items.get(name)
            if not entry:continue
            if owned(name,entry):
                fingerprint(entry['pid'],kill=entry['stamp'])
                results[name]='已停止本包服务'
                items.pop(name)
            elif entry.get('stamp') and fingerprint(entry['pid'])==entry['stamp']:
                results[name]='身份核对未通过，保留进程'
            else:
                items.pop(name)
                results[name]='已退出'
        record(items);emit(results)
def overview():
    running={}
    data=records()
    for svc in DEFAULT:
        e=data.get(svc)
        running[svc]=url(e['port'])+'/' if owned(svc,e) else None
    report={'服务':running,'工作目录':str(ROOT)}
    if running['erp']:
        report['妙手已配置']=bool(localhost(data['erp']['port'],'/api/settings').get('configured'))
    if running['watch']:
        mon=localhost(data['watch']['port'],'/api/monitor')
        report['采集']={k:mon.get(k) for k in ['paused','round','status','lastRoundAt','nextRunAt']}
    emit(report)
def check():
    report=verify()
    env={k:bool(runtime(k)) for k in ('bun','node','ffmpeg','ffprobe','agy','ego-browser','chrome','lark-cli')}
    modules={k:bool(importlib.util.find_spec(k)) for k in ('PIL','openpyxl','tzdata')}
    report.update({'Python':sys.version.split()[0],'运行工具':env,'模块':modules,'工作区':str(PACKAGE),
        '基础环境完整':all(env[k] for k in ('bun','node','ffmpeg','ffprobe')) and all(modules.values()),
        '已初始化':CFG.is_file(),'按需安装':'agy 用于写稿，Ego 用于实时选品，Chrome 用于网页登录，lark-cli 用于在线飞书。'})
    emit(report)
    return 2 if not report['基础环境完整'] or any(f!=DISP.name+'/agy写稿模型顺序.json' for f in report['changes']) else 0
