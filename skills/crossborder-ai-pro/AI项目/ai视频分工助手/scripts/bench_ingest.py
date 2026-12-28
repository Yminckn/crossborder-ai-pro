# 对标库入库：把一条对标视频拆成可复用的骨架，存进 library/对标库。
# 用法：
#   python scripts/bench_ingest.py prep   <视频路径> --cat <一级> [--sub <二级>] [--note 备注] [--secs 抽帧秒数]
#   python scripts/bench_ingest.py check
# prep 只做机器能做的部分：抽帧总览图、切点、时长、按文件内容去重、写一份骨架 ref.json。
# 拆解（画面、动作、口播、可复用结构、不照搬的部分）要在骨架上补完，prep 不会替你写。
# check 扫一遍库，报缺字段、坏图、重复和每个分类的条数。
# 原片不复制进库，只记路径；库里只留 ref.json 和一张 sheet.jpg。
import argparse, hashlib, json, re, shutil, subprocess, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIB = ROOT / 'library' / '对标库'
HOOKLIB = ROOT / 'library' / 'hooklib.json'
ID_RE = re.compile(r'^[0-9a-f]{12}$')
# 拆解必须补齐的字段。缺一个，这条就不会被抽中，避免半成品被拿去生成。
REQUIRED = ['opening', 'shots', 'voiceover', 'reusable', 'dont_copy', 'why_it_works']
MAX_TOTAL = 8000   # 一条拆解全部字段加起来的上限，超了服务端会整条丢掉
MAX_FIELD = 1500   # 单个字段的上限

def ff():
    exe = shutil.which('ffmpeg')
    if not exe:
        sys.exit('找不到 ffmpeg')
    return exe

def duration(src):
    out = subprocess.run([ff(), '-hide_banner', '-i', str(src)], capture_output=True, text=True).stderr
    m = re.search(r'Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', out)
    if not m:
        sys.exit('读不出时长：' + str(src))
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))

def cuts(src):
    """场景切换点，秒。失败或没有切换就返回空，不影响入库。"""
    p = subprocess.run([ff(), '-hide_banner', '-i', str(src), '-vf', 'select=gt(scene\\,0.35),showinfo', '-f', 'null', '-'], capture_output=True, text=True)
    pts = []
    for m in re.finditer(r'pts_time:(\d+(?:\.\d+)?)', p.stderr):
        t = round(float(m.group(1)), 2)
        if t > 0.05 and (not pts or t - pts[-1] > 0.4):
            pts.append(t)
    return pts[:40]

def sheet(src, out, secs):
    """前 secs 秒抽成一张带时间标签的总览图，和 post_fx.py 的 frames 同一思路。"""
    n = 6
    vf = 'fps=' + str(n) + '/' + str(secs) + ",drawtext=font=Arial:text='%{pts\\:hms}':x=6:y=6:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.6,scale=270:-2,tile=" + str(n) + 'x1'
    r = subprocess.run([ff(), '-hide_banner', '-v', 'error', '-y', '-t', str(secs), '-i', str(src), '-vf', vf, '-frames:v', '1', '-q:v', '3', str(out)], capture_output=True, text=True)
    if r.returncode != 0 or not out.exists():
        sys.exit('抽帧失败：' + r.stderr[-400:])

def load_hooklib():
    try:
        d = json.loads(HOOKLIB.read_text(encoding='utf-8'))
    except Exception as e:
        sys.exit('读不到 library/hooklib.json：' + str(e))
    cats = {}
    for c in d.get('cats', []):
        if c.get('key'):
            cats[c['key']] = set(c.get('subs') or [])
    return cats

def all_refs():
    out = []
    if not LIB.exists():
        return out
    for p in sorted(LIB.glob('*/*/*/ref.json')):
        try:
            d = json.loads(p.read_text(encoding='utf-8'))
        except Exception as e:
            out.append({'path': p, 'bad': 'json 坏了：' + str(e)})
            continue
        d['_path'] = p
        out.append(d)
    return out

def cmd_prep(a):
    src = Path(a.video).resolve()
    if not src.exists():
        sys.exit('视频不存在：' + src)
    cats = load_hooklib()
    if a.cat not in cats:
        sys.exit('一级分类不在 hooklib.json 里：' + a.cat + '\n可选：' + '、'.join(sorted(cats)))
    if a.sub and a.sub not in cats[a.cat]:
        sys.exit('二级不在「' + a.cat + '」下：' + a.sub + '\n可选：' + '、'.join(sorted(cats[a.cat])) or '（这一级没有二级）')
    h = hashlib.sha256(src.read_bytes()).hexdigest()
    rid = h[:12]
    for d in all_refs():
        if d.get('sha256') == h:
            sys.exit('这条视频已经拆过，在 ' + str(d['_path'].parent))
    dur = duration(src)
    secs = min(a.secs, max(1.0, dur))
    dest = LIB / a.cat / (a.sub or '_未分二级') / rid
    dest.mkdir(parents=True, exist_ok=True)
    sheet(src, dest / 'sheet.jpg', secs)
    ref = {
        'id': rid,
        'sha256': h,
        'source': str(src),
        'note': a.note or '',
        'ingested': __import__('datetime').date.today().isoformat(),
        'duration': round(dur, 2),
        'sheet_secs': round(secs, 2),
        'cuts': cuts(src),
        'opening': '',
        'shots': '',
        'voiceover': '',
        'reusable': '',
        'dont_copy': '',
        'why_it_works': '',
    }
    (dest / 'ref.json').write_text(json.dumps(ref, ensure_ascii=False, indent=2), encoding='utf-8')
    print('已写入 ' + str(dest))
    print('时长 %.1f 秒，切点 %d 个，总览图取前 %.1f 秒' % (dur, len(ref['cuts']), secs))
    print('ref.json 里 opening / shots / voiceover / reusable / dont_copy / why_it_works 还是空的，补完之前这条不会被抽中。')

def cmd_check(_a):
    cats = load_hooklib()
    rows = all_refs()
    if not rows:
        print('库是空的：' + str(LIB))
        return
    seen, problems, ready = {}, [], {}
    for d in rows:
        p = d.get('_path')
        if d.get('bad'):
            problems.append(str(p.parent) + '：' + d['bad'])
            continue
        cat, sub = p.parts[-4], p.parts[-3]
        if cat not in cats:
            problems.append(str(p.parent) + '：一级「' + cat + '」不在 hooklib.json 里')
        elif sub != '_未分二级' and sub not in cats[cat]:
            problems.append(str(p.parent) + '：二级「' + sub + '」不在 hooklib.json 里')
        if not ID_RE.match(str(d.get('id', ''))) or p.parent.name != d.get('id'):
            problems.append(str(p.parent) + '：id 和文件夹名对不上')
        h = str(d.get('sha256', ''))
        if len(h) != 64:
            problems.append(str(p.parent) + '：sha256 不是 64 位')
        elif h in seen:
            problems.append(str(p.parent) + '：和 ' + seen[h] + ' 内容重复')
        else:
            seen[h] = str(p.parent)
        if not (p.parent / 'sheet.jpg').exists():
            problems.append(str(p.parent) + '：缺 sheet.jpg')
        missing = [k for k in REQUIRED if not str(d.get(k, '')).strip()]
        if missing:
            problems.append(str(p.parent) + '：还没拆完，缺 ' + '、'.join(missing))
        else:
            total = sum(len(str(d.get(k, ''))) for k in REQUIRED)
            if total > MAX_TOTAL:
                problems.append(str(p.parent) + '：拆解文字 %d 字，超过 %d，服务端会丢掉这条' % (total, MAX_TOTAL))
            for k in REQUIRED:
                if len(str(d.get(k, ''))) > MAX_FIELD:
                    problems.append(str(p.parent) + '：' + k + ' 有 %d 字，超过 %d，会被截断' % (len(str(d[k])), MAX_FIELD))
            key = cat if sub == '_未分二级' else cat + ' / ' + sub
            ready[key] = ready.get(key, 0) + 1
    print('共 %d 条，拆完可用 %d 条' % (len(rows), sum(ready.values())))
    for k in sorted(ready):
        print('  ' + k + '：' + str(ready[k]))
    if problems:
        print('问题 %d 个：' % len(problems))
        for s in problems:
            print('  ' + s)
        sys.exit(1)
    print('没有问题。')

def main():
    ap = argparse.ArgumentParser(description='对标库入库')
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('prep', help='抽帧、切点、去重，写骨架 ref.json')
    p.add_argument('video')
    p.add_argument('--cat', required=True, help='一级分类的 key，如 03_痛点刺痛开头')
    p.add_argument('--sub', default='', help='二级子类名，不填就归到 _未分二级')
    p.add_argument('--note', default='', help='来源备注，如账号名、链接')
    p.add_argument('--secs', type=float, default=6.0, help='总览图取前多少秒')
    p.set_defaults(func=cmd_prep)
    c = sub.add_parser('check', help='校验全库并按分类计数')
    c.set_defaults(func=cmd_check)
    a = ap.parse_args()
    a.func(a)

if __name__ == '__main__':
    main()
