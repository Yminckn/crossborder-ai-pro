"""可选。源码和 Skill 精简包从同版 Windows 包提取便携依赖。仅支持 Windows x64。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import sysconfig
import shutil
import sys
import tempfile
import urllib.request
import zipfile

VERSION='2.1.2'
SLUG='crossborder-ai-pro'
URL=f'https://github.com/Yminckn/{SLUG}/releases/download/v{VERSION}/{SLUG}-{VERSION}-windows.zip'
ROOT=Path(__file__).resolve().parent
SUPPORT=ROOT/'配套'
TOOLS=SUPPORT/'tools'
PREFIX=SLUG+'/配套/tools/'

def ensure(condition,message):
    if not condition:raise ValueError(message)

def fetch(dest):
    req=urllib.request.Request(URL,headers={'User-Agent':'crossborder-ai-pro-setup/'+VERSION})
    with urllib.request.urlopen(req,timeout=90)as input_file,dest.open('xb')as output_file:
        ensure(input_file.geturl().startswith('https://'),'下载地址异常')
        copied=0
        while buf:=input_file.read(1024*1024):
            copied+=len(buf)
            ensure(copied<=640*1024**2,'下载大小超出预期')
            output_file.write(buf)

def unpack(archive,output,entries):
    seen=set()
    size=0
    with zipfile.ZipFile(archive)as z:
        for item in z.infolist():
            if not item.filename.startswith(PREFIX) or item.is_dir():continue
            name=item.filename[len(PREFIX):]
            ensure(name in entries and name.casefold() not in seen,'包内工具名称不匹配或重复')
            ensure(':'not in name and '\\'not in name and all(t not in ('','..','.') and t==t.rstrip(' .') for t in name.split('/')),'工具路径异常')
            f=output/name
            ensure(f.resolve().is_relative_to(output.resolve()),'工具路径超出解压目录')
            size+=item.file_size
            ensure(size<1350*1024**2,'解压体积异常')
            f.parent.mkdir(exist_ok=True,parents=True)
            with z.open(item)as reader,f.open('xb')as writer:
                h=hashlib.sha256()
                while block:=reader.read(1024*1024):
                    h.update(block)
                    writer.write(block)
            ensure(h.hexdigest()==entries[name],'工具校验失败 '+name)
            seen.add(name.casefold())
        ensure(len(seen)==len(entries)>0,'运行环境缺件或版本不一致，请下载当前版 Windows 压缩包')
    return len(seen)

def supports_portable(platform_id,cpu,build):
    # 受限终端可能不提供 PROCESSOR_ARCHITECTURE。此时用 Python 自身的构建目标判断。
    return platform_id=='win32' and (cpu.strip().lower() in ('amd64','x86_64') or
        (not cpu.strip() and build.lower()=='win-amd64'))

def main():
    parser=argparse.ArgumentParser(description='安装本包对应的便携工具。已解压 Windows 完整包的用户无需执行。')
    group=parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--archive',type=Path,help='提供同版本的 Windows 完整 ZIP 路径')
    group.add_argument('--download',action='store_true',help='从此项目的 GitHub Release 下载本版 Windows 包并核对全部工具')
    args=parser.parse_args()
    ensure(supports_portable(sys.platform,platform.machine(),sysconfig.get_platform()),'请在 Windows x64 使用')
    ensure(SUPPORT.resolve().parent==ROOT and not SUPPORT.is_symlink(),'配套目录异常')
    ensure(not TOOLS.exists() and not TOOLS.is_symlink(),'已存在配套/tools，保留现有文件。可先运行 启动工作台.cmd verify --full。')
    entries=json.loads((SUPPORT/'运行环境清单.json').read_text('utf-8'))['files']
    with tempfile.TemporaryDirectory(dir=SUPPORT,prefix='setup-')as working:
        where=Path(working)
        before=where/'verified'
        if args.download:
            archive=where/'portable.zip'
            print('正在从 GitHub 下载同版本 Windows 包……',flush=True)
            fetch(archive)
        else:archive=args.archive.resolve(strict=True)
        count=unpack(archive,before,entries)
        ensure(before.resolve().parent==where.resolve() and TOOLS.resolve().parent==SUPPORT.resolve() and not TOOLS.exists(),'工具安装位置发生变化')
        before.rename(TOOLS)
        print(f'已校验并安装 {count} 个工具文件。现在可以双击「启动工作台.cmd」。')

if __name__=='__main__':
    try:main()
    except (ValueError,KeyError,OSError,zipfile.BadZipFile,RuntimeError)as e:
        sys.exit('准备未完成。'+str(e))
