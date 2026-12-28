"""首次使用创建本地目录。只在用户整体移动本包时重新关联自己的文件。"""
import os, json, re, tempfile
from pathlib import Path
from pro import ROOT,BASE,LIB,VIDEO,DISP,WATCH,GATE,PACKAGE,read,save,require,inside,records,fingerprint

MARK=BASE/'工作位置.json'
SOURCES=(DISP/'runs',LIB/'写稿任务',GATE.parent/'.sync-cache',VIDEO/'meta',VIDEO/'pub',VIDEO/'pipeline/jobs')
SKIP={'product.json','config.json','geelark.json','image.json','text.json','lingtu.json','cookies.json','auth.json','secrets.json'}
def safe_files(path):
    if not path.is_dir():return
    inside(path)
    for parent,dirs,names in os.walk(path,followlinks=False):
        here=Path(parent)
        dirs[:]=[d for d in dirs if not d.startswith('.') and d not in ('secrets','profile','node_modules','__pycache__','credentials') and not (here/d).is_symlink() and not os.path.isjunction(here/d)]
        for name in names:
            if name.startswith('.') or name.casefold() in SKIP or not name.endswith(('.json','.jsonl')):continue
            f=here/name
            if not f.is_symlink():yield f
def remake(s,old):
    if not isinstance(s,str):return s
    flat=s.replace('\\','/')
    prefix=old.replace('\\','/').rstrip('/')
    if not (flat.casefold()==prefix.casefold() or flat.casefold().startswith(prefix.casefold()+'/')):return s
    tail=flat[len(prefix):].lstrip('/')
    if ':' in tail or '..' in tail.split('/'):return s
    value=ROOT/tail
    return value.as_posix() if '/' in s and '\\' not in s else str(value)
def relocate(f,old):
    inside(f)
    if not f.is_file() or f.stat().st_size>64*1024**2:return False
    raw=f.read_bytes()
    def rep(m):
        try:v=json.loads(m.group())
        except ValueError:return m.group()
        out=remake(v,old)
        return m.group() if v==out else json.dumps(out,ensure_ascii=False).encode()
    updated=re.sub(rb'"(?:[A-Za-z]:[/\\]|/)(?:[^"\\\x00-\x1f]|\\.)*"',rep,raw)
    if raw==updated:return False
    if f.suffix=='.json':json.loads(updated)
    stat=f.stat()
    fd,tmp=tempfile.mkstemp(dir=f.parent,suffix='.tmp')
    try:
        with os.fdopen(fd,'wb')as h:h.write(updated)
        os.utime(tmp,ns=(stat.st_atime_ns,stat.st_mtime_ns))
        os.replace(tmp,f)
    finally:Path(tmp).unlink(missing_ok=True)
    return True
def prepare():
    inside(MARK)
    if not MARK.is_file():return
    prev=read(MARK).get('root')
    require(isinstance(prev,str) and Path(prev).is_absolute() and Path(prev).name==ROOT.name,'工作区标记异常，请核对解压目录。')
    if Path(prev)==ROOT:return
    state=BASE/'当前服务.json'
    if state.is_file():
        inside(state)
        for item in read(state).get('items',{}).values():
            if item.get('stamp') and fingerprint(item['pid'])==item['stamp']:
                raise ValueError('工作台仍在原目录运行。请先在原目录执行 stop，再移动整包。')
    # The product.json handed over by the user is immutable, including source text and supplied URLs.
    for top in SOURCES:
        for f in safe_files(top):relocate(f,prev)
    relocate(DISP/'preferences.json',prev)
    monitor=WATCH/'data/monitor.json'
    if monitor.exists():
        inside(monitor)
        mon=read(monitor)
        mon.update(paused=True,running=False,status='paused',pid=None,egoHold=None,nextRunAt=None,nextConfirmedRunAt=None)
        save(monitor,mon)
        save_js=monitor.with_suffix('.js')
        inside(save_js)
        save_js.write_text('window.MONITOR_STATE = '+json.dumps(mon,ensure_ascii=False)+';\n','utf8')
def finish():
    if not MARK.is_file() or read(MARK).get('root')!=str(ROOT):
        save(MARK,{'root':str(ROOT),'version':1})
