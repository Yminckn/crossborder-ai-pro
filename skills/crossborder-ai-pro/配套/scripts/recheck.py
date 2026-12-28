"""核对发行文件。个人资料、素材、任务、密钥、浏览器目录不参与程序校验。"""
from pathlib import Path
from datetime import datetime,timezone
import os,argparse
from pro import BASE,PACKAGE,ROOT,SKILL,TOOLS,DISP,LIB,ERP,VIDEO,read,emit,inside,save,require,digest

def catalog():
    # Only permitted record types, never business credentials or an archive supplied with the software.
    candidates={}
    for directory,types,deep in [
        (DISP/'runs/live',('record.json',),True),
        (VIDEO/'meta',('.json',),False),
        (LIB,('.md','task.json','product.json'),True),
        (ERP/'output',('.csv','.xlsx'),True)
    ]:
        if not directory.is_dir():continue
        inside(directory)
        for folder,dirs,files in os.walk(directory,followlinks=False):
            here=Path(folder)
            dirs[:]=[s for s in dirs if not s.startswith('.') and s not in ('node_modules','profile','__pycache__') and not (here/s).is_symlink() and not os.path.isjunction(here/s)] if deep else []
            for n in files:
                if here==LIB and n=='入库格式.md':continue
                if n.startswith(('.','~$')) or not any(n.endswith(t) if t.startswith('.') else n==t for t in types):continue
                p=here/n
                if p.is_symlink() or p.name in ('text.json','image.json','geelark.json','config.json','lingtu.json'):continue
                try:stat=p.stat()
                except OSError:continue
                candidates[p.relative_to(ROOT).as_posix()]=[None,stat.st_size,stat.st_mtime]
    return {'files':candidates,'when':datetime.now(timezone.utc).isoformat(timespec='seconds')}

def check_files(base,expected):
    bad=[]
    for n,h in expected.items():
        require(not n.startswith('/') and '\\' not in n and ':' not in n and not set(n.split('/'))&{'.','..',''},'无效的程序清单')
        p=base/n
        inside(p)
        if not p.is_file() or digest(p)!=h:bad.append(n)
    return bad
def main(args):
    p=argparse.ArgumentParser(description='检查发行版程序和本包运行环境；保留当前配置及个人数据。')
    p.add_argument('--full',action='store_true',help='另外逐一核对 Windows 便携工具')
    opts=p.parse_args(args)
    listing=read(SKILL/'发行文件.json')
    bad=check_files(PACKAGE,listing)
    expected=read(SKILL/'运行环境清单.json')['files']
    embedded=(TOOLS/'python/python.exe').is_file()
    tool_diff=check_files(TOOLS,expected) if opts.full and embedded else []
    result={'程序与示例':len(listing),'变动或缺失':bad,'便携工具':len(expected) if opts.full and embedded else 0,
            '工具来源':'Windows 便携包' if embedded else '系统环境','工具异常':tool_diff,
            '说明':'只核对发行文件，个人资料不参与。自行编辑模型顺序等文件也会显示为变动。'}
    emit(result)
    return 2 if bad or tool_diff else 0
