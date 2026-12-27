"""Run only the offline, fictional storefront. Does not use any production credentials."""
from pathlib import Path
import argparse, contextlib, importlib.util, json, os, shutil, socket, subprocess, sys, time, uuid
from datetime import datetime
from urllib.request import ProxyHandler, build_opener

EDITION = "Pro"
BASE = Path(__file__).resolve().parents[1]
EXAMPLE = BASE / 'scripts' / 'example'
DATA = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / 'CrossborderAI' / EDITION / 'demos'
P = [sys.executable, '-B', '-X', 'utf8']
def checks():
    return {'Windows':os.name=='nt', 'Python 3.10+':sys.version_info >= (3,10),
            'Pillow':importlib.util.find_spec('PIL') is not None,
            'FFmpeg（可选，输出 MP4）': bool(shutil.which('ffmpeg'))}

@contextlib.contextmanager
def demo_server(folder):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port = sock.getsockname()[1]
    address = 'http://127.0.0.1:'+str(port)
    server = folder/'视频工作台与分发_Demo'/'server.py'
    with (folder/'service.log').open('a',encoding='utf8') as out:
        proc = subprocess.Popen([*P,str(server),'--host','127.0.0.1','--port',str(port)],cwd=server.parent,stdout=out,stderr=out,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        try:
            opener=build_opener(ProxyHandler({}))
            for attempt in range(90):
                if proc.poll() is not None: break
                try:
                    with opener.open(address+'/api/workspace/health',timeout=1) as res:
                        if json.load(res).get('ok') and proc.poll() is None:
                            break
                except (OSError, ValueError): pass
                time.sleep(.1)
            else: raise RuntimeError('本机演示服务没有就绪，请查看 '+str(folder/'service.log'))
            if proc.poll() is not None: raise RuntimeError('演示服务未启动。请查看 '+str(folder/'service.log'))
            yield address
        finally:
            if proc.poll() is None:
                proc.terminate()
                try: proc.wait(timeout=5)
                except subprocess.TimeoutExpired: proc.kill(); proc.wait(timeout=5)

def main():
    p=argparse.ArgumentParser(description='跨境 AI 总控 · 磁吸补光灯模拟店铺')
    p.add_argument('action',choices=['check','run','review','resume','list'])
    p.add_argument('--batch')
    p.add_argument('--accept',choices=['crop','script'])
    p.add_argument('--direction',type=int,choices=[1,2,3])
    p.add_argument('--open',action='store_true')
    args=p.parse_args()
    if args.action=='list':
        for item in sorted(DATA.glob('*/summary.json'), reverse=True)[:20]:
            val=json.loads(item.read_text(encoding='utf-8'))
            print(val['batch'],val['stage'],val['reviewPage'])
        return 0
    health=checks()
    if args.action=='check':
        for label,ok in health.items(): print('可用' if ok else '未检测到',label)
        print('演示结果目录', DATA)
    if not all(list(health.values())[:3]):
        raise ValueError('请在 Windows 上使用 Python 3.10 或更高版本。缺少 Pillow 可执行 python -m pip install Pillow')
    if args.action=='check': return 0
    import re
    if args.action=='resume':
        if not args.batch or not re.fullmatch(r'[A-Za-z0-9_-]{1,48}',args.batch): p.error('续跑时请提供原 --batch 编号')
        if bool(args.accept)==bool(args.direction): p.error('用 --accept crop、--accept script 或 --direction 2 选择一个动作')
        job=args.batch
        params=['resume',job]+(['--accept',args.accept] if args.accept else ['--change-direction',str(args.direction)])
    else:
        if args.accept or args.batch: p.error('只有 resume 接受 --accept 与 --batch')
        job=datetime.now().strftime('%Y%m%d-%H%M%S-')+uuid.uuid4().hex[:6]
        params=['run',job,'--product-id','1739900001234567890','--sku','Warm White - 1 Pack','--market','us','--name','磁吸补光灯','--mode','audience','--direction',str(args.direction or 2)]
        if args.action=='review': params+=['--review-crop','--review-script']
    folder=DATA/job
    if args.action!='resume':
        folder.mkdir(parents=True,exist_ok=False)
        for src in EXAMPLE.rglob('*.py'):
            dest=folder/src.relative_to(EXAMPLE)
            dest.parent.mkdir(parents=True,exist_ok=True)
            shutil.copyfile(src,dest)
    elif not (folder/'summary.json').exists(): raise ValueError('未找到这次演练。先执行 list 查询编号。')
    script=folder/'总控'/'gateway'/'video_pipeline.py'
    with demo_server(folder) as url:
        result=subprocess.run([*P,str(script),*params,'--base-url',url],cwd=script.parent,capture_output=True,encoding='utf8',errors='replace',timeout=360)
        if result.returncode: raise RuntimeError(result.stderr[-1200:] or '演示未完成')
        summary=json.loads(result.stdout)
    if summary.get('submittedToLive') or (summary['stage']=='complete' and summary.get('submittedToLive') is not False):
        raise ValueError('演练状态异常，请核查本地回执。')
    summary.update(batch=job,simulation=True)
    if summary.get('videoFile'): summary['videoPath']=str(Path(summary['batchFolder'])/summary['videoFile'])
    txt=json.dumps(summary,ensure_ascii=False,indent=2)
    (folder/'summary.json').write_text(txt,encoding='utf-8')
    print(txt)
    print('本地模拟 · 未调用付费模型 · 未向平台提交')
    if args.open:
        page=Path(summary['reviewPage'])
        if not page.resolve().is_relative_to(folder.resolve()) or page.suffix!='.html': raise ValueError('审阅页路径异常')
        os.startfile(str(page))
    return 0
if __name__=='__main__':
    try: sys.exit(main())
    except (ValueError,RuntimeError,OSError,subprocess.SubprocessError) as exc: sys.exit('无法执行：'+str(exc))

