#!/usr/bin/env python3
'''成片后期：前几秒文字钩子 + 结尾上下跳动的箭头 + 配乐，用 ffmpeg 批量叠加。

要在装了 ffmpeg 的本机运行（Claude 的 Linux 虚拟机只能测合成视频）。ffmpeg 优先找 WinGet 版，
mise 里的是坏的占位程序，脚本会逐个试跑 -version，跑不通的跳过。

两个子命令：
  frames  把对标视频的前几秒抽成一张带时间标签的总览图，方便读画面上的钩子文字
  run     按钩子文件给 output/ 里的成片叠加文字钩子、箭头、配乐

例子：
  python scripts/post_fx.py frames ./对标/a.mp4 --out ./对标/a_frames
  python scripts/post_fx.py run --hooks scripts/fx/hooks.json --bgm ./配乐
  python scripts/post_fx.py run --hooks scripts/fx/hooks.json --bgm ./配乐 --yes

run 默认只预演：检查每个编号能不能对上成片、打印计划，不改任何成片
（只会在 scripts/fx/ 下生成一张 arrow.png）。加 --yes 才真的处理：
  1. 先把原片复制到 output_orig/（已有备份不覆盖）；
  2. 以备份原片为输入合成到临时文件；
  3. 检查通过（有视频流、时长对得上、该有音轨的有音轨）才替换 output/ 里的文件。
处理过的记在 output_orig/done.json，重复运行会跳过；--force 才重做，重做仍以备份原片为输入，不会叠加两层。

钩子文件的写法见 scripts/fx/hooks.example.json。钩子文字里想手动断行，在 JSON 里写换行转义；
不写的话按画面宽度自动换行，最多 4 行。
配乐：--bgm 给一个文件，或一个目录（目录里的文件按顺序轮流分给各条）；某条想指定就在它的对象里写 bgm。
'''
import argparse
import glob
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FX_DIR = ROOT / 'scripts' / 'fx'
FX_PRESETS = FX_DIR / 'presets.json'
BS = chr(92)
QUOTE = chr(39)
NL = chr(10)
AUDIO_EXT = ('.mp3', '.m4a', '.wav', '.aac', '.ogg', '.flac')
FONTS = [
    'C:/Windows/Fonts/msyhbd.ttc',
    'C:/Windows/Fonts/msyh.ttc',
    'C:/Windows/Fonts/simhei.ttf',
    'C:/Windows/Fonts/arialbd.ttf',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
]
LATIN_ONLY_FONTS = ('arial', 'dejavu')


def run_media(*args, **kwargs):
    # 后台媒体工具在 Windows 上不创建终端窗口；其他系统沿用原来的执行方式。
    kwargs['creationflags'] = kwargs.get('creationflags', 0) | (subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    return subprocess.run(*args, **kwargs)


def say(*a):
    print(*a, flush=True)


def find_tool(name, given):
    cands = []
    if given:
        cands.append(given)
    if os.environ.get(name.upper()):
        cands.append(os.environ[name.upper()])
    bundled = ROOT / '.runtime' / 'ffmpeg' / 'bin' / (name + ('.exe' if os.name == 'nt' else ''))
    if bundled.exists():
        cands.append(str(bundled))
    local = os.environ.get('LOCALAPPDATA', '')
    if local:
        cands += sorted(glob.glob(local + '/Microsoft/WinGet/Packages/*FFmpeg*/**/' + name + '.exe', recursive=True), reverse=True)
        cands.append(local + '/Microsoft/WinGet/Links/' + name + '.exe')
    found = shutil.which(name)
    if found:
        cands.append(found)
    for c in cands:
        try:
            r = run_media([c, '-version'], capture_output=True, timeout=30)
        except Exception:
            continue
        if r.returncode == 0:
            return c
    return None


def need_tool(name, given):
    t = find_tool(name, given)
    if not t:
        raise SystemExit('找不到能用的 ' + name + '。用 --' + name + ' 指定 WinGet 装的绝对路径（mise 里的是坏的占位程序）。')
    return t


def pick_font(given):
    for f in ([given] if given else []) + FONTS:
        if f and os.path.exists(f):
            return f.replace(BS, '/')
    raise SystemExit('找不到字体，用 --font 指定一个 ttf/ttc 文件（中文钩子要用带中文的，例如 msyhbd.ttc）')


# ---- 逐条文字样式----
# hooks.json 里每条钩子可以带一个 style 对象（font / size / color / stroke / pos / case），由 AI 写钩子时按这条视频的内容和风格一起定。
# 没有 style 的老钩子完全走原来的样子：雅黑粗体、白字黑边、h*0.14 的位置。取值和 promptgen.ts 的 HOOK_STYLE_VALUES 一一对应，改一边要改另一边。
# 字体风格名对应一串候选字体，本机找不到就用默认字体；钩子文字里有中文时字体风格不生效（这些字体没有中文字形），颜色、位置、大小照常。
STYLE_FONTS = {
    'serif': ['C:/Windows/Fonts/georgia.ttf', 'C:/Windows/Fonts/times.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf'],
    'serif_bold': ['C:/Windows/Fonts/georgiab.ttf', 'C:/Windows/Fonts/timesbd.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf'],
    'script': ['C:/Windows/Fonts/segoesc.ttf', 'C:/Windows/Fonts/segoepr.ttf', 'C:/Windows/Fonts/comic.ttf'],
    'hand': ['C:/Windows/Fonts/segoepr.ttf', 'C:/Windows/Fonts/comicbd.ttf', 'C:/Windows/Fonts/comic.ttf'],
    'impact': ['C:/Windows/Fonts/impact.ttf', 'C:/Windows/Fonts/ariblk.ttf'],
    'rounded': ['C:/Windows/Fonts/segoeuib.ttf', 'C:/Windows/Fonts/verdanab.ttf', 'C:/Windows/Fonts/trebucbd.ttf'],
    # 每套字体后面是回退链，只有 Office 才带的字体放前面，Windows 自带的放最后，本机没有前面的就自动用后面的。
    'serif_italic': ['C:/Windows/Fonts/georgiai.ttf', 'C:/Windows/Fonts/palai.ttf', 'C:/Windows/Fonts/constani.ttf', 'C:/Windows/Fonts/timesi.ttf'],
    'brush': ['C:/Windows/Fonts/BRUSHSCI.TTF', 'C:/Windows/Fonts/MISTRAL.TTF', 'C:/Windows/Fonts/segoescb.ttf', 'C:/Windows/Fonts/segoesc.ttf'],
    'ink': ['C:/Windows/Fonts/Inkfree.ttf', 'C:/Windows/Fonts/segoeprb.ttf', 'C:/Windows/Fonts/segoepr.ttf', 'C:/Windows/Fonts/comicbd.ttf'],
    'comic': ['C:/Windows/Fonts/comicbd.ttf', 'C:/Windows/Fonts/comic.ttf'],
    'condensed': ['C:/Windows/Fonts/ARIALNB.TTF', 'C:/Windows/Fonts/framd.ttf', 'C:/Windows/Fonts/ARIALN.TTF'],
    'slab': ['C:/Windows/Fonts/ROCKB.TTF', 'C:/Windows/Fonts/BOOKOSB.TTF', 'C:/Windows/Fonts/georgiab.ttf'],
    'retro': ['C:/Windows/Fonts/COOPBL.TTF', 'C:/Windows/Fonts/BAUHS93.TTF', 'C:/Windows/Fonts/BRLNSDB.TTF', 'C:/Windows/Fonts/ariblk.ttf'],
    'typewriter': ['C:/Windows/Fonts/courbd.ttf', 'C:/Windows/Fonts/consolab.ttf', 'C:/Windows/Fonts/cour.ttf'],
    'geometric': ['C:/Windows/Fonts/GOTHICB.TTF', 'C:/Windows/Fonts/candarab.ttf', 'C:/Windows/Fonts/corbelb.ttf', 'C:/Windows/Fonts/tahomabd.ttf'],
}
STYLE_COLORS = {'white': (255, 255, 255), 'cream': (255, 243, 214), 'yellow': (255, 225, 77), 'pink': (255, 143, 184), 'mint': (184, 245, 216), 'sky': (159, 216, 255), 'red': (255, 77, 77), 'black': (17, 17, 17)}
# pos 是文字块顶部离画面顶的比例。lower 停在 0.5 是为了避开结尾箭头（箭头顶在 0.63h 附近），不要再往下放。
STYLE_POS = {'top': 0.08, 'upper': 0.14, 'middle': 0.38, 'lower': 0.5}
STYLE_SIZE = {'S': 0.8, 'M': 1.0, 'L': 1.2}
STYLE_STROKE = ('heavy', 'thin', 'none')
STYLE_CASE = ('asis', 'lower', 'upper')
# 这些字体比雅黑/普通无衬线字宽或窄多少，排版估宽度时除掉，免得手写体一行写出画面。没找到风格字体、退回默认字体时按 1.0。
STYLE_WIDTH = {'serif': 1.0, 'serif_bold': 1.06, 'script': 1.2, 'hand': 1.12, 'impact': 0.88, 'rounded': 1.05, 'serif_italic': 1.0, 'brush': 1.25, 'ink': 1.1, 'comic': 1.1, 'condensed': 0.8, 'slab': 1.1, 'retro': 1.15, 'typewriter': 1.05, 'geometric': 1.1}


def resolve_style(raw, plain, default_font):
    # 返回排版要用的参数。字段缺失或不认识一律按默认；font 一定是能用的路径。plain 是钩子里的纯文字（不含表情），用来判断有没有中文。
    s = raw if isinstance(raw, dict) else {}
    font = default_font
    wk = 1.0
    fname = str(s.get('font') or '')
    if fname in STYLE_FONTS and not has_cjk(plain):
        for f in STYLE_FONTS[fname]:
            if os.path.exists(f):
                font = f
                wk = STYLE_WIDTH.get(fname, 1.0)
                break
    color = STYLE_COLORS.get(str(s.get('color') or ''), STYLE_COLORS['white'])
    stroke = str(s.get('stroke') or 'heavy')
    case = str(s.get('case') or 'asis')
    return {
        'font': font,
        'scale': STYLE_SIZE.get(str(s.get('size') or ''), 1.0),
        'color': color,
        'bcolor': (255, 255, 255) if sum(color) < 200 else (0, 0, 0),
        'stroke': stroke if stroke in STYLE_STROKE else 'heavy',
        'y': STYLE_POS.get(str(s.get('pos') or ''), 0.14),
        'case': case if case in STYLE_CASE else 'asis',
        # 全大写的字比平均字宽约 20%，排版估宽度时一并算进去
        'wk': wk * (1.2 if case == 'upper' else 1.0),
    }


def stroke_w(fs, st):
    # 描边宽度：heavy 就是原来的 max(3, fs//12)，thin 给细体字用，none 不描边。
    k = (st or {}).get('stroke', 'heavy')
    if k == 'none':
        return 0
    if k == 'thin':
        return max(1, fs // 28)
    return max(3, fs // 12)


def ff_color(rgb):
    return '0x%02X%02X%02X' % tuple(rgb)


def apply_case(runs, case):
    # 只改文字段的大小写，表情段不动。
    if case == 'lower':
        return [(k, t.lower() if k == 't' else t) for k, t in runs]
    if case == 'upper':
        return [(k, t.upper() if k == 't' else t) for k, t in runs]
    return runs


def fp_esc(p):
    return str(p).replace(BS, '/').replace(':', BS + ':')


def qpath(p):
    return QUOTE + fp_esc(p) + QUOTE


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = ((px - ax) * dx + (py - ay) * dy) / float(dx * dx + dy * dy)
    t = max(0.0, min(1.0, t))
    cx, cy = ax + t * dx, ay + t * dy
    return ((px - cx) ** 2 + (py - cy) ** 2) ** 0.5


def make_arrow_png(path, w=176, h=206):
    # 不依赖 Pillow：自己写一张黄色向下箭头、黑描边、透明底的 PNG
    base = [(55, 0), (105, 0), (105, 100), (150, 100), (80, 190), (10, 100), (55, 100)]
    poly = [(x + 8, y + 8) for x, y in base]
    n = len(poly)
    rows = []
    for y in range(h):
        row = bytearray([0])
        for x in range(w):
            px, py = x + 0.5, y + 0.5
            inside = False
            j = n - 1
            for i in range(n):
                xi, yi = poly[i]
                xj, yj = poly[j]
                if (yi > py) != (yj > py) and px < (xj - xi) * (py - yi) / (yj - yi) + xi:
                    inside = not inside
                j = i
            if inside:
                row += bytes((255, 214, 0, 255))
            elif min(seg_dist(px, py, poly[k][0], poly[k][1], poly[(k + 1) % n][0], poly[(k + 1) % n][1]) for k in range(n)) <= 3.5:
                row += bytes((0, 0, 0, 255))
            else:
                row += bytes((0, 0, 0, 0))
        rows.append(bytes(row))

    def chunk(tag, data):
        body = tag + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xffffffff)

    png = bytes.fromhex('89504e470d0a1a0a') + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(b''.join(rows), 9)) + chunk(b'IEND', b'')
    Path(path).write_bytes(png)


def probe(ffprobe, f):
    try:
        r = run_media([ffprobe, '-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', str(f)], capture_output=True, timeout=60)
        j = json.loads(r.stdout.decode('utf-8', 'replace') or '{}')
        vs = [s for s in j.get('streams', []) if s.get('codec_type') == 'video']
        au = [s for s in j.get('streams', []) if s.get('codec_type') == 'audio']
        if not vs:
            return None
        return {'w': int(vs[0]['width']), 'h': int(vs[0]['height']), 'dur': float(j['format']['duration']), 'audio': bool(au)}
    except Exception:
        return None


def cw(c):
    return 1.0 if ord(c) >= 0x2e80 else 0.58


def has_cjk(text):
    return any(ord(c) >= 0x2e80 for c in text)


def tokens(text):
    out, buf = [], ''
    for ch in text:
        if ord(ch) < 0x2e80 and ch != ' ' and ch != NL:
            buf += ch
        else:
            if buf:
                out.append(buf)
                buf = ''
            out.append(ch)
    if buf:
        out.append(buf)
    return out


def wrap(text, max_units):
    lines, cur, w = [], '', 0.0
    for t in tokens(text):
        if t == NL:
            lines.append(cur.strip())
            cur, w = '', 0.0
            continue
        tw = sum(cw(c) for c in t)
        if w + tw > max_units and cur.strip():
            lines.append(cur.strip())
            cur, w = '', 0.0
            if t == ' ':
                continue
        cur += t
        w += tw
    if cur.strip():
        lines.append(cur.strip())
    return lines


def layout(text, w, scale=1.0, wk=1.0):
    # scale 是逐条样式的字号档（S/M/L），wk 是所选字体比普通字体宽多少（手写体偏宽、Impact 偏窄）；默认 1.0 时和以前完全一样。
    fs = max(24, int(w * 0.075 * scale))
    lines = []
    for _ in range(5):
        lines = wrap(text, w * 0.86 / fs / wk)
        if len(lines) <= 4:
            break
        fs = int(fs * 0.85)
    return fs, lines


# ---- 表情----
# drawtext 画不了彩色表情：雅黑里没有表情字形，会烧成两个方块。含表情的钩子改成整段用 Pillow 画成一张透明图
# （文字字体、字号、描边和 drawtext 保持一致，表情用 Segoe UI Emoji 画成彩色小图），再用 overlay 叠到视频上。
# 不含表情的钩子仍然走 drawtext，一点没变。没装 Pillow 或找不到表情字体时，这条的表情会被去掉并提示，不再出方块。
# 本文件不写反斜杠转义（和上面一样用 chr），所以识别表情是按码点扫描，不用正则。
PH = chr(0xE000)  # 排版换行时代替一个表情的占位符，宽度按一个全角字算
INVISIBLE = (0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF, 0xFE0E, 0xFE0F, 0xAD)
EMOJI_FONTS = [
    'C:/Windows/Fonts/seguiemj.ttf',
    '/System/Library/Fonts/Apple Color Emoji.ttc',
    '/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf',
    '/usr/share/fonts/noto/NotoColorEmoji.ttf',
]
# 补充平面的表情一律算；BMP 里的符号只有「默认就是表情样式」的，或后面带 FE0F 的才算，避免把 ©、™、♥ 这类文字符号换成彩图。
EMOJI_SUPP = [(0x1F300, 0x1FAFF), (0x1F004, 0x1F004), (0x1F0CF, 0x1F0CF), (0x1F170, 0x1F171), (0x1F17E, 0x1F17F), (0x1F18E, 0x1F18E), (0x1F191, 0x1F19A), (0x1F201, 0x1F202), (0x1F21A, 0x1F21A), (0x1F22F, 0x1F22F), (0x1F232, 0x1F23A), (0x1F250, 0x1F251)]
EMOJI_PRES = [(0x231A, 0x231B), (0x23E9, 0x23EC), (0x23F0, 0x23F0), (0x23F3, 0x23F3), (0x25FD, 0x25FE), (0x2614, 0x2615), (0x2648, 0x2653), (0x267F, 0x267F), (0x2693, 0x2693), (0x26A1, 0x26A1), (0x26AA, 0x26AB), (0x26BD, 0x26BE), (0x26C4, 0x26C5), (0x26CE, 0x26CE), (0x26D4, 0x26D4), (0x26EA, 0x26EA), (0x26F2, 0x26F3), (0x26F5, 0x26F5), (0x26FA, 0x26FA), (0x26FD, 0x26FD), (0x2705, 0x2705), (0x270A, 0x270B), (0x2728, 0x2728), (0x274C, 0x274C), (0x274E, 0x274E), (0x2753, 0x2755), (0x2757, 0x2757), (0x2795, 0x2797), (0x27B0, 0x27B0), (0x27BF, 0x27BF), (0x2B1B, 0x2B1C), (0x2B50, 0x2B50), (0x2B55, 0x2B55)]
EMOJI_NEEDVS = [(0xA9, 0xA9), (0xAE, 0xAE), (0x203C, 0x203C), (0x2049, 0x2049), (0x2122, 0x2122), (0x2139, 0x2139), (0x2194, 0x21AA), (0x231A, 0x23FF), (0x24C2, 0x24C2), (0x25AA, 0x25FE), (0x2600, 0x27BF), (0x2934, 0x2935), (0x2B05, 0x2B55), (0x3030, 0x3030), (0x303D, 0x303D), (0x3297, 0x3297), (0x3299, 0x3299)]


def in_ranges(c, ranges):
    return any(a <= c <= b for a, b in ranges)


def emoji_one(s, i):
    # 一个表情元素（含 FE0F、肤色）的结束位置；不是表情返回 i
    n = len(s)
    c = ord(s[i])
    vs = i + 1 < n and ord(s[i + 1]) == 0xFE0F
    if not (in_ranges(c, EMOJI_SUPP) or in_ranges(c, EMOJI_PRES) or (vs and in_ranges(c, EMOJI_NEEDVS))):
        return i
    j = i + 1
    if vs:
        j += 1
    if j < n and 0x1F3FB <= ord(s[j]) <= 0x1F3FF:
        j += 1
    return j


def emoji_len(s, i):
    # s[i:] 开头那一整个表情（国旗、键帽、ZWJ 组合都算一个）占几个字符；不是表情返回 0
    n = len(s)
    c = ord(s[i])
    if 0x1F1E6 <= c <= 0x1F1FF:
        return 2 if (i + 1 < n and 0x1F1E6 <= ord(s[i + 1]) <= 0x1F1FF) else 0
    if s[i] in '0123456789#*':
        j = i + 1
        if j < n and ord(s[j]) == 0xFE0F:
            j += 1
        return (j + 1 - i) if (j < n and ord(s[j]) == 0x20E3) else 0
    j = emoji_one(s, i)
    if j == i:
        return 0
    while j + 1 < n and ord(s[j]) == 0x200D:
        k = emoji_one(s, j + 1)
        if k == j + 1:
            break
        j = k
    return j - i


def split_emoji_row(runs):
    # 句尾连续 2 个以上的表情单独排成一行：爆款的钩子是一行文案、一行表情，
    # 混在句子里又挤又小。1 个表情（老钩子、句中表情）仍留在原处，不改排版。
    # 表情之间的空格、零宽字符（split_runs 已经去掉了）都不算内容，所以只看尾部的文字段是不是空白。
    if sum(1 for k, _ in runs if k == 'e') < 2:
        return runs, []
    i = len(runs)
    while i > 0 and (runs[i - 1][0] == 'e' or not runs[i - 1][1].strip()):
        i -= 1
    emos = [r for r in runs[i:] if r[0] == 'e']
    if len(emos) < 2:
        return runs, []
    return runs[:i], emos


def split_runs(text):
    # 切成 [('t', 文字), ('e', 表情), ...]。文字段里的零宽字符（ZWSP/ZWNJ/ZWJ/WJ/BOM、孤立的 FE0F 等）直接去掉：
    # 它们看不见，但会被 layout 当成字符算宽度，把换行撑乱。表情内部的 ZWJ 不动。
    out, buf, i = [], '', 0
    while i < len(text):
        n = emoji_len(text, i)
        if n:
            if buf:
                out.append(('t', buf))
                buf = ''
            out.append(('e', text[i:i + n]))
            i += n
            continue
        if ord(text[i]) not in INVISIBLE:
            buf += text[i]
        i += 1
    if buf:
        out.append(('t', buf))
    return out


def pick_emoji_font(given):
    for f in ([given] if given else []) + EMOJI_FONTS:
        if f and os.path.exists(f):
            return f.replace(BS, '/')
    return None


def render_emoji(ch, ef_path, fs):
    # 把一个表情画成透明底彩色小图，高宽缩到 fs 以内。Segoe UI Emoji（COLR）能按任意字号画；
    # Noto Color Emoji（只有 109 像素位图）和 Apple Color Emoji（160）要用它们自己的字号再缩小，所以依次试。
    from PIL import Image, ImageDraw, ImageFont, features
    if not features.check('raqm') and any(ord(c) == 0x200D for c in ch):
        # 没有 raqm 排版引擎，ZWJ 组合拼不成一个字形，只取第一个表情，免得画成几个小人并排
        ch = ch[:emoji_one(ch, 0)]
    for sz in (fs * 2, 109, 160):
        try:
            f = ImageFont.truetype(ef_path, sz)
        except OSError:
            continue
        big = Image.new('RGBA', (sz * 3, sz * 3), (0, 0, 0, 0))
        try:
            ImageDraw.Draw(big).text((sz, sz * 2), ch, font=f, embedded_color=True, anchor='ls')
        except (OSError, ValueError):
            continue
        bb = big.getbbox()
        if not bb:
            continue
        crop = big.crop(bb)
        k = min(fs / float(crop.width), fs / float(crop.height))
        return crop.resize((max(1, int(crop.width * k)), max(1, int(crop.height * k))), Image.LANCZOS)
    return None


_BASE_CACHE = {}


def drawtext_baseline(ff, font_path, fs, work, bw=0):
    # drawtext 的 y 到底是行的哪里，各版本 ffmpeg 不一样（沙箱里的 4.4.2 是这一行墨迹的最高处，所以和文字内容有关），
    # 所以不猜：用实际要用的 ffmpeg 和字体画 Hdl（d、l 是上伸笔画，英文行基本都有），量出基线离 y 多少像素，表情钩子照这个对齐。
    # 按字体和渲染环境缓存测量结果。
    key = (str(ff), font_path, fs, bw)
    if key in _BASE_CACHE:
        return _BASE_CACHE[key]
    off = int(fs * 0.85)
    try:
        from PIL import Image
        png = Path(work) / ('_base_%d.png' % fs)
        cmd = [ff, '-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=%dx%d' % (fs * 3, fs * 3),
               '-vf', 'drawtext=fontfile=%s:text=Hdl:fontsize=%d:fontcolor=white:borderw=%d:bordercolor=black:x=%d:y=0' % (qpath(font_path), fs, bw, fs), '-frames:v', '1', str(png)]
        if run_media(cmd, capture_output=True, timeout=60).returncode == 0 and png.exists():
            im = Image.open(png).convert('L')
            rows = [y for y in range(im.height) if im.crop((0, y, im.width, y + 1)).getextrema()[1] > 128]
            if rows:
                off = rows[-1] + 1
    except Exception:
        pass
    _BASE_CACHE[key] = off
    return off


def render_line_png(path, segs, font_path, ef_path, fs, bw, boff, adv_k=1.1, st=None):
    # 一行字画成一张透明 PNG：文字用和 drawtext 同一个字体、字号、白字黑边，表情是彩色小图（不描边）。
    # boff 是基线离这一行 y 的像素数（drawtext_baseline 量出来的）。返回图片左上角相对 y 的偏移。
    # adv_k 是表情占位宽度相对字号的倍数：混在文字里用 1.1，单独排成一行时用 1.2。
    from PIL import Image, ImageDraw, ImageFont
    font = ImageFont.truetype(font_path, fs)
    asc, desc = font.getmetrics()
    pad = bw + 3
    adv = int(fs * adv_k)
    parts, total = [], 0
    for kind, s in segs:
        if kind == 't':
            w = int(font.getlength(s) + 0.5)
            parts.append((kind, s, None, w))
        else:
            im = render_emoji(s, ef_path, fs)
            if im is None:
                raise RuntimeError('表情字体画不出 U+%04X' % ord(s[0]))
            parts.append((kind, s, im, adv))
            w = adv
        total += w
    cv = Image.new('RGBA', (total + pad * 2, asc + desc + pad * 2), (0, 0, 0, 0))
    d = ImageDraw.Draw(cv)
    base = pad + asc
    x = pad
    for kind, s, im, w in parts:
        if kind == 't':
            d.text((x, base), s, font=font, fill=tuple((st or {}).get('color', (255, 255, 255))) + (255,), stroke_width=bw, stroke_fill=tuple((st or {}).get('bcolor', (0, 0, 0))) + (255,), anchor='ls')
        else:
            cv.alpha_composite(im, (x + (w - im.width) // 2, max(0, base - int(fs * 0.88) + (fs - im.height) // 2)))
        x += w
    cv.save(str(path))
    return boff - base


def emoji_lines(runs, w, font, ef_path, work, stem, y0, ff, st=None):
    # 含表情的钩子：排版时每个表情先占一个全角字的位置（PH），排完再把它们按顺序还原，每一行画一张图。
    # 句尾连续 2 个以上的表情不跟文字挤在一起，单独排成一行、画大一号、间距拉开。
    # 返回 (字号, 行数, [(png, y)])。抛 ImportError / OSError / RuntimeError 时由调用方退回「去掉表情」。
    text_runs, row = split_emoji_row(runs)
    if not text_runs:
        # 整条钩子全是表情，就只有表情那一行
        text_runs, row = [], runs
    laid = ''.join(PH if k == 'e' else t for k, t in text_runs)
    sc = (st or {}).get('scale', 1.0)
    fs, lines = layout(laid, w, sc, (st or {}).get('wk', 1.0)) if laid.strip() else (max(24, int(w * 0.075 * sc)), [])
    bw = stroke_w(fs, st)
    lh = int(fs * 1.3)
    boff = drawtext_baseline(ff, font, fs, work, bw) if lines else 0
    emos = [t for k, t in text_runs if k == 'e']
    ei = 0
    imgs = []
    for n, ln in enumerate(lines):
        segs, buf = [], ''
        for ch in ln:
            if ch == PH:
                if buf:
                    segs.append(('t', buf))
                    buf = ''
                segs.append(('e', emos[ei]))
                ei += 1
            else:
                buf += ch
        if buf:
            segs.append(('t', buf))
        pth = work / (stem + '_e' + str(n) + '.png')
        dy = render_line_png(pth, segs, font, ef_path, fs, bw, boff, st=st)
        imgs.append((pth, y0 + n * lh + dy))
    if row:
        # 表情行比文字大一号（1.35 倍，封顶到画面宽度的 12%），每个表情占 1.2 个字宽（参考爆款，表情挨得近），居中。
        # 个数多到一行放不下时再缩小，保证整行落在画面宽度的 88% 以内，不会被左右裁掉。
        rfs = min(int(fs * 1.35), int(w * 0.12))
        segs = [('e', t) for k, t in row if k == 'e']
        if segs and rfs * 1.2 * len(segs) > w * 0.88:
            rfs = max(24, int(w * 0.88 / (1.2 * len(segs))))
        pth = work / (stem + '_er.png')
        top = y0 + len(lines) * lh + int(fs * 0.15)
        render_line_png(pth, segs, font, ef_path, rfs, bw, 0, adv_k=1.2)
        imgs.append((pth, top))
    return fs, len(lines) + (1 if row else 0), imgs


def load_presets(path):
    if not path or not Path(path).exists():
        return {}
    try:
        d = json.loads(Path(path).read_text(encoding='utf-8-sig'))
    except Exception as e:
        raise SystemExit('读不了预设文件 ' + str(path) + '：' + str(e))
    out = {}
    for p in (d.get('presets') if isinstance(d, dict) else []) or []:
        if isinstance(p, dict) and isinstance(p.get('id'), str) and p['id'].strip():
            out[p['id'].strip()] = p
    return out


def measure_mean_db(ff, src, start_sec=0.0, dur_sec=15.0, speed=1.0, fallback=-24.0):
    try:
        cmd = [ff, '-hide_banner', '-nostdin']
        if start_sec > 0:
            cmd += ['-ss', '%.2f' % start_sec]
        if dur_sec > 0:
            cmd += ['-t', '%.2f' % dur_sec]
        cmd += ['-i', str(src)]
        af = (atempo_chain(speed) + ',volumedetect') if abs(float(speed) - 1.0) > 1e-6 else 'volumedetect'
        cmd += ['-af', af, '-f', 'null', '-']
        r = run_media(cmd, capture_output=True, timeout=60)
        err = r.stderr.decode('utf-8', 'replace') if isinstance(r.stderr, (bytes, bytearray)) else str(r.stderr or '')
        m = re.search(r'mean_volume:\s*([-\d.]+)\s*dB', err)
        if m:
            return float(m.group(1))
    except Exception:
        pass
    return float(fallback)


def load_hooks(path):
    try:
        d = json.loads(Path(path).read_text(encoding='utf-8-sig'))
    except Exception as e:
        raise SystemExit('读不了钩子文件 ' + str(path) + '：' + str(e))
    if not isinstance(d, dict):
        raise SystemExit('钩子文件最外层要是对象：编号 → 文字钩子')
    out = {}
    for k, v in d.items():
        k = str(k)
        if k.startswith('_'):
            continue
        if '/' in k or BS in k or '..' in k:
            raise SystemExit('钩子文件里的键不能带斜杠或 ..：' + k)
        if isinstance(v, str):
            v = {'hook': v}
        if not isinstance(v, dict):
            raise SystemExit('钩子文件里 ' + k + ' 需要文字或后期设置')
        if not str(v.get('hook') or '').strip() and not any(key in v for key in ('speed', 'bgm', 'voice', 'hookFullLen', 'bgmDuck', 'preset')):
            continue
        out[k] = v
    if not out:
        raise SystemExit('钩子文件里没有可用的条目')
    return out


def load_labels(path):
    # 反向表：编号 → 成片 id。对照 labels.ts 的 load / nameOf，pub/labels.json 的结构是
    # {prompts: {提示词指纹: 提示词编号}, videos: {成片id: {key: 提示词指纹, seq: 序号}}}，成片编号 = 提示词编号-序号
    # 只认已登记进 videos 的成片；旧任务由服务端读标签时补号，还没补上的对不上，这时直接写 video_xxx 文件名
    try:
        d = json.loads(path.read_text(encoding='utf-8-sig'))
    except Exception:
        return {}
    if not isinstance(d, dict):
        return {}
    prompts = d.get('prompts') if isinstance(d.get('prompts'), dict) else {}
    videos = d.get('videos') if isinstance(d.get('videos'), dict) else {}
    rev = {}
    for vid, e in videos.items():
        if not isinstance(e, dict) or not isinstance(e.get('key'), str) or e.get('seq') is None:
            continue
        code = prompts.get(e['key'])
        if code:
            rev[str(code) + '-' + str(e['seq'])] = str(vid)
    return rev


def resolve(key, out_dir, rev):
    if (out_dir / (key + '.mp4')).exists():
        return key
    vid = rev.get(key)
    if vid and (out_dir / (vid + '.mp4')).exists():
        return vid
    return None


def list_bgm(p, allow_empty=False):
    if p.is_file():
        return [p]
    if p.is_dir():
        fs = sorted(f for f in p.iterdir() if f.suffix.lower() in AUDIO_EXT)
        # --only-assigned 时配乐是逐条点名的，目录空不该让整批退出：没有点名的成片照常只加文字。
        if not fs and not allow_empty:
            raise SystemExit('配乐目录里没有音频文件：' + str(p))
        return fs
    raise SystemExit('找不到配乐 ' + str(p))


def atempo_chain(speed):
    # 原片变速时原声也要跟着变。atempo 单次只吃 0.5–2.0，超过就串起来（页面限 0.5–3，最多两段），只改速度不变调。
    parts, v = [], float(speed)
    while v > 2.0:
        parts.append('atempo=2.0')
        v /= 2.0
    while v < 0.5:
        parts.append('atempo=0.5')
        v /= 0.5
    parts.append('atempo=%.6f' % v)
    return ','.join(parts)


def build_cmd(ff, src, out, p):
    args = [ff, '-hide_banner', '-v', 'error', '-y', '-i', str(src)]
    idx = 1
    bgm_i = arrow_i = None
    if p['bgm']:
        args += ['-stream_loop', '-1', '-i', str(p['bgm'])]
        bgm_i = idx
        idx += 1
    voice_i = None
    if p.get('voice'):
        args += ['-i', str(p['voice'])]
        voice_i = idx
        idx += 1
    if p['arrow']:
        args += ['-i', str(p['arrow'])]
        arrow_i = idx
        idx += 1
    # 含表情的钩子：每一行是一张透明 PNG（render_line_png 画的），在下面用 overlay 叠，不走 drawtext。
    img_i = []
    for png, _y in p.get('imgs') or []:
        args += ['-i', str(png)]
        img_i.append(idx)
        idx += 1
    chains = []
    cur = '0:v'
    # 原片变速：先把画面和原声一起加减速，再叠钩子文字和箭头。drawtext / overlay 的 t 是
    # 这一步之后的帧时间戳，所以 hooks.json 里存的 start / secs 全是「变速后的成品时间轴」，和页面轨道一致。
    speed = float(p.get('speed') or 1.0)
    if abs(speed - 1.0) > 1e-6:
        chains.append('[0:v]setpts=PTS/%.6f[v0sp]' % speed)
        cur = 'v0sp'
    for n, (tf, y) in enumerate(p['lines']):
        lab = 'v' + str(n)
        chains.append('[%s]drawtext=fontfile=%s:textfile=%s:expansion=none:fontsize=%d:fontcolor=%s:borderw=%d:bordercolor=%s:x=(w-text_w)/2:y=%d:enable=%s[%s]' % (cur, qpath(p['font']), qpath(tf), p['fs'], ff_color(p.get('color') or (255, 255, 255)), p['bw'], ff_color(p.get('bcolor') or (0, 0, 0)), y, QUOTE + 'between(t,%.3f,%.3f)' % (p['hook_start'], p['hook_start'] + p['hook_secs']) + QUOTE, lab))
        cur = lab
    for n, ((_png, y), ii) in enumerate(zip(p.get('imgs') or [], img_i)):
        lab = 'e' + str(n)
        chains.append('[%s][%d:v]overlay=x=(W-w)/2:y=%d:enable=%s[%s]' % (cur, ii, y, QUOTE + 'between(t,%.3f,%.3f)' % (p['hook_start'], p['hook_start'] + p['hook_secs']) + QUOTE, lab))
        cur = lab
    if p['arrow']:
        # 箭头画在 [arrow_at, arrow_at+arrow_len] 这段里。老文件没存 arrowStart 时 arrow_at 就是 max(钩子结束, 片长-箭头时长)，
        # 和以前的 gte(t, t0) 看到的画面一致（区间末尾本来就到片尾）。
        chains.append('[%d:v]scale=%d:-1[ar]' % (arrow_i, p['aw']))
        chains.append('[%s][ar]overlay=x=(W-w)/2:y=H-h-H*0.22+%d*sin(2*PI*t*2.5):enable=%s[vo]' % (cur, p['amp'], QUOTE + 'between(t,%.3f,%.3f)' % (p['arrow_at'], p['arrow_at'] + p['arrow_len']) + QUOTE))
        cur = 'vo'
    # 音轨：原片声音 + 配乐 + 口播配音。
    # bgm_duck：人声优先动态压低混音（响度基线压低 ~11dB + 2.2kHz 人声频段让位 -2.5dB + sidechaincompress 动态避让 + 首尾淡入淡出 + alimiter 防爆音）；
    # 对无原声且无配音的视频安全回退，不引用不存在的音频流。
    mixes = []
    has_fg_audio = bool(p['audio'] or p.get('voice'))
    if p['bgm'] and p.get('bgm_duck') and has_fg_audio:
        fg_parts = []
        if p['audio']:
            a0 = (atempo_chain(speed) + ',') if abs(speed - 1.0) > 1e-6 else ''
            chains.append('[0:a]' + a0 + 'aresample=44100,aformat=channel_layouts=stereo[a0fg]')
            fg_parts.append('[a0fg]')
        if p.get('voice'):
            vst = max(0.0, float(p.get('voice_start') or 0.0))
            vln = float(p.get('voice_secs') or 0.0) or max(0.5, p['dur'] - vst)
            vln = max(0.5, min(vln, max(0.5, p['dur'] - vst)))
            chains.append('[%d:a]atrim=0:%.3f,asetpts=PTS-STARTPTS,adelay=%d:all=1,volume=1.0,aresample=44100,aformat=channel_layouts=stereo[voxfg]' % (voice_i, vln, int(round(vst * 1000))))
            fg_parts.append('[voxfg]')
        if len(fg_parts) == 1:
            chains.append(fg_parts[0] + 'asplit=2[vmain][vsc]')
        else:
            chains.append(''.join(fg_parts) + 'amix=inputs=2:duration=first:dropout_transition=0:normalize=0,asplit=2[vmain][vsc]')
        st = max(0.0, float(p.get('bgm_start') or 0.0))
        ln = p.get('bgm_secs') or 0.0
        ln = max(0.5, min(float(ln) if ln else (p['dur'] - st), max(0.5, p['dur'] - st)))
        fade_in = min(0.25, max(0.05, ln / 4.0))
        fade_out = min(1.10, max(0.3, ln / 6.0))
        ms = int(round(st * 1000))
        gain_db = float(p.get('bgm_gain_db', -11.0))
        af_bg = (
            'atrim=0:%.3f,asetpts=PTS-STARTPTS,adelay=%d:all=1,'
            'aresample=44100,aformat=channel_layouts=stereo,'
            'equalizer=f=2200:t=q:w=1.2:g=-2.5,'
            'volume=%.2fdB,'
            'afade=t=in:st=%.3f:d=%.2f,afade=t=out:st=%.3f:d=%.2f'
            % (ln, ms, gain_db, st, fade_in, max(0.0, st + ln - fade_out), fade_out)
        )
        chains.append('[%d:a]' % bgm_i + af_bg + '[bg_eq]')
        chains.append('[bg_eq][vsc]sidechaincompress=threshold=0.03:ratio=4:attack=15:release=250:makeup=1[bg_duck]')
        chains.append('[vmain][bg_duck]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.92:level=false[ao]')
        mixes = ['[ao]']
    else:
        if p['audio']:
            if abs(speed - 1.0) > 1e-6:
                # 原声跟着变速，不然音画会越跑越偏；atempo 不变调。
                chains.append('[0:a]' + atempo_chain(speed) + '[a0sp]')
                mixes.append('[a0sp]')
            else:
                mixes.append('[0:a]')
        if p['bgm']:
            # 配乐的切入点和时长（由时间轴保存）：缺省还是「从 0 开始、铺满整条」。
            # 输入用 -stream_loop -1，所以配乐比需要的短也会循环着填满，不会被截断。
            st = max(0.0, float(p.get('bgm_start') or 0.0))
            ln = p.get('bgm_secs') or 0.0
            ln = max(0.5, min(float(ln) if ln else (p['dur'] - st), max(0.5, p['dur'] - st)))
            fade = min(1.2, max(0.3, ln / 6.0))
            ms = int(round(st * 1000))
            # 原片没有音轨时配乐是唯一声源，按 2.5 倍补回来（和以前一致），不然 0.2 的音量听着像没加。
            vol = p['vol'] if (p['audio'] or p.get('voice')) else min(1.0, p['vol'] * 2.5)
            # atrim 先截时长，adelay 把起点推到 st（前面补静音），afade 用推后时间轴上的绝对秒数。
            af = ('atrim=0:%.3f,asetpts=PTS-STARTPTS,adelay=%d:all=1,volume=%.2f,afade=t=in:d=%.2f,afade=t=out:st=%.3f:d=%.2f'
                  % (ln, ms, vol, fade, max(0.0, st + ln - fade), fade))
            if p.get('bgm_duck'):
                af += ',alimiter=limit=0.92:level=false'
            chains.append('[%d:a]' % bgm_i + af + '[bg]')
            mixes.append('[bg]')
        if p.get('voice'):
            # 口播：按全音量，只截时长和起点，不加淡入淡出（说话的开头不能虚）。
            vst = max(0.0, float(p.get('voice_start') or 0.0))
            vln = float(p.get('voice_secs') or 0.0) or max(0.5, p['dur'] - vst)
            vln = max(0.5, min(vln, max(0.5, p['dur'] - vst)))
            chains.append('[%d:a]atrim=0:%.3f,asetpts=PTS-STARTPTS,adelay=%d:all=1,volume=1.0[vox]' % (voice_i, vln, int(round(vst * 1000))))
            mixes.append('[vox]')
        if mixes:
            if len(mixes) == 1:
                chains.append(mixes[0] + 'anull[ao]')
            else:
                # 有原声就以原声为准（视频本来多长就是多长）；没有原声就取最长的那条，最后 -t 兜底。
                chains.append(''.join(mixes) + 'amix=inputs=%d:duration=%s:dropout_transition=0:normalize=0[ao]' % (len(mixes), 'first' if p['audio'] else 'longest'))
    if chains:
        args += ['-filter_complex', ';'.join(chains)]
    args += ['-map', '0:v' if cur == '0:v' else '[' + cur + ']']
    if mixes:
        args += ['-map', '[ao]', '-c:a', 'aac', '-b:a', '192k']
    elif p['audio']:
        args += ['-map', '0:a', '-c:a', 'copy']
    args += ['-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-t', '%.3f' % p['dur'], str(out)]
    return args


def build_preview_cmd(ff, src, out, p, at=1.0):
    # 只画钩子文字、只出一帧，用来在 --yes 之前看一眼文字落在画面哪里。
    # 成片可能自带烧进画面的屏幕文字（Seedance 出片时就有），钩子写死在 h*0.14，会当场叠死。
    # 预览不画箭头、不混配乐，那两样不影响文字位置。
    # at 是变速后的成品时间（钩子时间窗也按这个算），原片的实际位置要乘回去：×2 倍速时成品第 1 秒 = 原片第 2 秒。
    at = at * float(p.get('speed') or 1.0)
    args = [ff, '-hide_banner', '-v', 'error', '-y', '-ss', '%.3f' % at, '-i', str(src)]
    for png, _y in p.get('imgs') or []:
        args += ['-i', str(png)]
    chains = []
    cur = '0:v'
    for n, (tf, y) in enumerate(p['lines']):
        lab = 'p' + str(n)
        chains.append('[%s]drawtext=fontfile=%s:textfile=%s:expansion=none:fontsize=%d:fontcolor=%s:borderw=%d:bordercolor=%s:x=(w-text_w)/2:y=%d[%s]' % (cur, qpath(p['font']), qpath(tf), p['fs'], ff_color(p.get('color') or (255, 255, 255)), p['bw'], ff_color(p.get('bcolor') or (0, 0, 0)), y, lab))
        cur = lab
    for n, (_png, y) in enumerate(p.get('imgs') or []):
        lab = 'pe' + str(n)
        chains.append('[%s][%d:v]overlay=x=(W-w)/2:y=%d[%s]' % (cur, n + 1, y, lab))
        cur = lab
    if chains:
        args += ['-filter_complex', ';'.join(chains), '-map', '[' + cur + ']']
    args += ['-frames:v', '1', '-q:v', '3', str(out)]
    return args


def cmd_run(a):
    ff = need_tool('ffmpeg', a.ffmpeg)
    fp = need_tool('ffprobe', a.ffprobe)
    out_dir = Path(a.output_dir)
    orig_dir = Path(a.backup_dir)
    if not out_dir.is_dir():
        raise SystemExit('找不到成片目录 ' + str(out_dir))
    hooks = load_hooks(a.hooks)
    rev = load_labels(Path(a.labels))
    # --only：页面上只勾了几条就只处理这几条，没勾的一条都不碰。认任务号，也认编号（label）。
    if a.only:
        want = {x.strip() for x in str(a.only).split(',') if x.strip()}
        picked = {}
        for k, h in hooks.items():
            label = str(h.get('label', '')) if isinstance(h, dict) else ''
            if k in want or (label and label in want):
                picked[k] = h
        rest = want - set(picked) - {str(h.get('label', '')) for h in picked.values() if isinstance(h, dict)}
        if rest:
            say('这些没在钩子文件里找到，跳过：' + '、'.join(sorted(rest)))
        if not picked:
            say('勾选的成片在钩子文件里都没有条目（钩子文字没保存？）。没有改任何东西。')
            return 2
        hooks = picked
    presets_map = load_presets(Path(a.presets_file)) if getattr(a, 'presets_file', None) else {}
    cli_preset = None
    if getattr(a, 'preset', None):
        if a.preset not in presets_map:
            raise SystemExit('找不到后期预设 ' + str(a.preset) + '（可选：' + ('、'.join(sorted(presets_map)) or '无') + '）')
        cli_preset = presets_map[a.preset]
        say('使用后期预设：' + a.preset + '（' + str(cli_preset.get('name') or '') + '）')
    bgm_root = Path(a.bgm) if (a.bgm and not a.no_bgm) else (FX_DIR / 'bgm' if (not a.no_bgm and (cli_preset and cli_preset.get('bgm') or any(isinstance(h, dict) and h.get('preset') for h in hooks.values()))) else None)
    only_assigned = bool(a.only_assigned or (cli_preset and not a.bgm))
    voice_root = Path(a.voice_dir) if a.voice_dir else None
    if bgm_root and not bgm_root.exists() and only_assigned:
        say('配乐目录不存在：' + str(bgm_root) + '。写了配乐的成片会失败，其余只加文字。')
        bgms = []
    else:
        bgms = list_bgm(bgm_root, allow_empty=only_assigned) if bgm_root else []
    if not bgm_root:
        say('本次没有指定配乐。')
    has_hooks = any(str(h.get('hook') or '').strip() for h in hooks.values())
    font = pick_font(a.font) if has_hooks else ''
    arrow = None
    if has_hooks and not a.no_arrow:
        if a.arrow:
            arrow = Path(a.arrow)
            if not arrow.exists():
                raise SystemExit('找不到箭头图 ' + str(arrow))
        else:
            arrow = FX_DIR / 'arrow.png'
            if not arrow.exists():
                FX_DIR.mkdir(parents=True, exist_ok=True)
                make_arrow_png(arrow)
                say('已生成箭头图 ' + str(arrow))
    done_file = orig_dir / 'done.json'
    try:
        done = json.loads(done_file.read_text(encoding='utf-8'))
    except Exception:
        done = {}
    items, missing = [], []
    for k, h in hooks.items():
        stem = resolve(k, out_dir, rev)
        if stem:
            items.append((k, stem, h))
        else:
            missing.append(k)
    if missing:
        say('这些编号在 ' + str(out_dir) + ' 里对不上成片：' + '、'.join(missing))
        if not a.skip_missing:
            say('先核对编号（pub/labels.json 里的编号，或 video_xxx 文件名），或加 --skip-missing 跳过它们。没有改任何东西。')
            return 2
    if not items:
        say('没有可处理的条目。')
        return 2
    work = Path(tempfile.mkdtemp(prefix='postfx_'))
    tmp_out = orig_dir / '_tmp'
    ok = fail = skip = 0
    rr = 0
    shown = False
    try:
        for k, stem, h in items:
            dst = out_dir / (stem + '.mp4')
            bak = orig_dir / (stem + '.mp4')
            # --preview 只抽一帧看文字位置，不写成片，done.json 不该拦它：改完配音/配乐/变速再回来出预览，
            # 实际叠加仍按 done.json 跳过已处理的成片，重做须显式传入 --force。
            if stem in done and not a.force and not a.preview:
                say('跳过 ' + k + '：已处理过（' + str(done[stem].get('at', '')) + '），要重做加 --force')
                skip += 1
                continue
            if a.yes and not bak.exists():
                orig_dir.mkdir(parents=True, exist_ok=True)
                shutil.copy2(dst, bak)
                if bak.stat().st_size != dst.stat().st_size:
                    bak.unlink()
                    say('失败 ' + k + '：备份大小对不上，没有动原片')
                    fail += 1
                    continue
            src = bak if bak.exists() else dst
            info = probe(fp, src)
            if not info:
                say('失败 ' + k + '：读不出视频信息 ' + str(src))
                fail += 1
                continue
            # 零宽字符（ZWSP/ZWNJ/ZWJ/WJ 等）看不见，但 layout 会把它们当字符算宽度、字体里没有的还会画成方块，先去掉；表情内部的 ZWJ 保留。
            text = ''.join(s for _kd, s in split_runs(str(h.get('hook') or '').strip())).strip()
            if has_cjk(''.join(s for kd, s in split_runs(text) if kd == 't')) and any(x in os.path.basename(font).lower() for x in LATIN_ONLY_FONTS):
                say('注意 ' + k + '：钩子里有中文，但字体 ' + os.path.basename(font) + ' 没有中文字形，会显示成方块，请用 --font 指定微软雅黑等')
            # 解析当前条目的后期预设（命令行 --preset 优先，否则看条目自带 preset）。条目里显式写的字段优先于预设默认值。
            eff_preset = cli_preset
            if eff_preset is None and isinstance(h, dict) and h.get('preset') in presets_map:
                eff_preset = presets_map[h['preset']]
            preset_obj = eff_preset if isinstance(eff_preset, dict) else {}
            def pick_num(key, default, lo, hi):
                v = h.get(key) if isinstance(h, dict) else None
                if v is None and key in preset_obj:
                    v = preset_obj.get(key)
                if v is None:
                    return default
                try:
                    return max(lo, min(float(v), hi))
                except (TypeError, ValueError):
                    return default
            # 原片变速：speed=2 是两倍速，成品时长 = 原片时长 ÷ speed。下面所有时间（钩子、箭头、
            # 配乐、配音）都用成品时间轴，和页面上按成片真实时长画的轨道是同一套数。
            speed = pick_num('speed', 1.0, 0.5, 3.0)
            dur = max(0.5, info['dur'] / speed)
            hook_full_len = bool(h['hookFullLen']) if (isinstance(h, dict) and 'hookFullLen' in h) else bool(preset_obj.get('hookFullLen', False))
            hook_start = pick_num('start', 0.0 if hook_full_len else a.hook_start, 0.0, max(0.0, dur - 0.5))
            if hook_full_len:
                hook_secs = max(0.5, dur - hook_start)
            else:
                hook_secs = pick_num('secs', a.hook_secs, 0.5, dur)
            arrow_secs = pick_num('arrowSecs', a.arrow_secs, 0.0, dur)
            # 箭头出现的时间（来自独立轨道）：存了 arrowStart 就按它放，没存还是老规则贴片尾。
            arrow_start = pick_num('arrowStart', -1.0, 0.0, max(0.0, dur - 0.5))
            if arrow_start >= 0:
                arrow_at = arrow_start
                arrow_len = max(0.5, min(arrow_secs or (dur - arrow_at), dur - arrow_at))
            else:
                arrow_len = max(0.0, min(arrow_secs, dur))
                arrow_at = max(hook_start + hook_secs, dur - arrow_len)
                # 钩子拉满全片（secs 等于片长）时，上一行会把箭头推到片尾之外，变成 24.0-24.0 等于没有。
                # 压回片内，箭头仍然只占片尾那几秒，和钩子一起出现（文字在顶部、箭头在底部，不冲突）。
                arrow_at = min(arrow_at, max(0.0, dur - arrow_len))
            need = len(text) / 16.0
            if hook_secs + 0.05 < need:
                say('注意 ' + k + '：钩子有 ' + str(len(text)) + ' 个字符，按每秒 16 个字符算至少要 '
                    + ('%.1f' % need) + ' 秒，现在设的是 ' + ('%.1f' % hook_secs) + ' 秒')
            bgm = None
            bgm_start = 0.0
            bgm_secs = 0.0
            want_bgm = h['bgm'] if (isinstance(h, dict) and 'bgm' in h) else preset_obj.get('bgm')
            if bgm_root:
                if want_bgm:
                    b = Path(str(want_bgm))
                    if not b.exists() and bgm_root.is_dir():
                        b = bgm_root / str(want_bgm)
                    if not b.exists():
                        say('失败 ' + k + '：指定的配乐找不到 ' + str(want_bgm))
                        fail += 1
                        continue
                    bgm = b
                    # 配乐从第几秒进、放多久（页面上拖时间轴存的）。缺省从 0 铺到结尾，和以前一样。
                    bgm_start = pick_num('bgmStart', 0.0, 0.0, max(0.0, dur - 0.5))
                    bgm_secs = pick_num('bgmSecs', dur - bgm_start, 0.5, max(0.5, dur - bgm_start))
                elif bgms and not only_assigned:
                    bgm = bgms[rr % len(bgms)]
                    rr += 1
            bgm_duck = bool(getattr(a, 'bgm_duck', False)) or (bool(h['bgmDuck']) if (isinstance(h, dict) and 'bgmDuck' in h) else bool(preset_obj.get('bgmDuck', False)))
            bgm_vol = pick_num('bgmVolume', a.bgm_volume, 0.05, 1.0)
            # 口播配音：文件在 --voice-dir 里，页面上生成的那条。找不到就只加文字和配乐，不让整条失败。
            voice = None
            voice_start = 0.0
            voice_secs = 0.0
            if voice_root and isinstance(h, dict) and h.get('voice'):
                vp = Path(str(h['voice']))
                if not vp.exists() and voice_root.is_dir():
                    vp = voice_root / str(h['voice'])
                if vp.exists():
                    voice = vp
                    voice_start = pick_num('voiceStart', 0.0, 0.0, max(0.0, dur - 0.5))
                    voice_secs = pick_num('voiceSecs', dur - voice_start, 0.5, max(0.5, dur - voice_start))
                else:
                    if not text:
                        say('失败 ' + k + '：指定的配音找不到 ' + str(h['voice']))
                        fail += 1
                        continue
                    say('注意 ' + k + '：配音文件找不到 ' + str(h['voice']) + '，这条不加口播')
            arrow_flag = bool(h['arrow']) if (isinstance(h, dict) and 'arrow' in h) else bool(preset_obj.get('arrow', True))
            use_arrow = bool(text) and arrow is not None and arrow_flag
            # 逐条文字样式：hooks.json 里这条带 style 就按它排；没带且有预设样式就用预设样式；都没带就是老样子。
            plain = ''.join(t for kd, t in split_runs(text) if kd == 't')
            merged_style = None
            p_st = preset_obj.get('style') if isinstance(preset_obj.get('style'), dict) else None
            h_st = h.get('style') if (isinstance(h, dict) and isinstance(h.get('style'), dict)) else None
            if p_st or h_st:
                merged_style = {}
                if p_st:
                    merged_style.update(p_st)
                if h_st:
                    merged_style.update(h_st)
            st = resolve_style(merged_style, plain, font)
            # 要了风格字体却没用上要明说，不然只会看到「字体怎么没变」：钩子里有中文（这些字体没有中文字形），或本机没找到那套字体。
            want = str((merged_style or {}).get('font') or '') if isinstance(merged_style, dict) else ''
            if want in STYLE_FONTS:
                if has_cjk(plain):
                    say('注意 ' + k + '：钩子里有中文，风格字体 ' + want + ' 不生效（没有中文字形），颜色、字号、位置照常')
                elif st['font'] == font:
                    say('注意 ' + k + '：风格字体 ' + want + ' 在本机没找到，这条用默认字体')
            y0 = int(info['h'] * st['y'])
            tl = []
            imgs = []
            fs = nlines = 0
            runs = apply_case(split_runs(text), st['case'])
            if st['case'] != 'asis':
                text = ''.join(t for _k, t in runs)
            if any(kd == 'e' for kd, _ in runs):
                # 含表情：整段钩子画成透明图叠上去。画不出来（没装 Pillow、找不到表情字体）就去掉表情只留文字，
                # 并明说，不能再让表情变成方块烧进成片。
                why = ''
                ef = pick_emoji_font(a.emoji_font)
                if not ef:
                    why = '找不到表情字体（Windows 上是 C:/Windows/Fonts/seguiemj.ttf，可用 --emoji-font 指定）'
                else:
                    try:
                        fs, nlines, imgs = emoji_lines(runs, info['w'], st['font'], ef, work, stem, y0, ff, st)
                    except ImportError:
                        why = '本机 Python 没装 Pillow（pip install pillow）'
                    except Exception as e:
                        why = '画表情出错：' + str(e)
                if why:
                    imgs = []
                    text = ''.join(t for kd, t in runs if kd == 't').strip()
                    say('注意 ' + k + '：钩子里的表情画不出来——' + why + '。这条先只加文字，表情去掉了。')
                    if not text:
                        say('失败 ' + k + '：去掉表情后钩子是空的')
                        fail += 1
                        continue
            if text and not imgs:
                fs, lines = layout(text, info['w'], st['scale'], st['wk'])
                lh = int(fs * 1.3)
                for n, ln in enumerate(lines):
                    tf = work / (stem + '_' + str(n) + '.txt')
                    tf.write_text(ln, encoding='utf-8')
                    tl.append((tf, y0 + n * lh))
                nlines = len(lines)
            bgm_gain_db = -11.0
            if bgm and bgm_duck and (info['audio'] or voice) and not a.preview:
                fg_src = src if info['audio'] else voice
                fg_speed = speed if info['audio'] else 1.0
                orig_mean = measure_mean_db(ff, fg_src, 0.0, min(dur, 30.0), speed=fg_speed, fallback=-22.0)
                bgm_mean = measure_mean_db(ff, bgm, 0.0, min(bgm_secs or dur, 30.0), speed=1.0, fallback=-16.0)
                bgm_gain_db = max(-40.0, min(12.0, round((orig_mean - 11.0) - bgm_mean, 2)))
            p = {'font': st['font'], 'color': st['color'], 'bcolor': st['bcolor'], 'lines': tl, 'imgs': imgs, 'fs': fs, 'bw': stroke_w(fs, st), 'hook_start': hook_start, 'hook_secs': hook_secs, 'arrow': arrow if use_arrow else None, 'arrow_secs': arrow_secs, 'arrow_at': arrow_at, 'arrow_len': arrow_len, 'aw': int(info['w'] * 0.22), 'amp': max(6, int(info['h'] * 0.01)), 'bgm': bgm, 'bgm_start': bgm_start, 'bgm_secs': bgm_secs, 'bgm_duck': bgm_duck, 'bgm_gain_db': bgm_gain_db, 'voice': voice, 'voice_start': voice_start, 'voice_secs': voice_secs, 'vol': bgm_vol, 'audio': info['audio'], 'dur': dur, 'speed': speed, 'src_dur': info['dur']}
            prev = None
            if a.preview:
                pdir = Path(a.backup_dir) / 'preview'
                pdir.mkdir(parents=True, exist_ok=True)
                prev = pdir / (stem + '.jpg')
                try:
                    if prev.exists():
                        prev.unlink()
                except OSError:
                    pass
                # 钩子可能不在 0 秒开始了，预览帧要落在钩子显示的时间窗里，不然抽出来是一张没字的图。
                at = min(max(0.0, dur - 0.05), max(a.preview_at, hook_start + 0.4))
                pr = run_media(build_preview_cmd(ff, src, prev, p, at), capture_output=True)
                if pr.returncode != 0 or not prev.exists():
                    say('  预览图没生成出来 ' + k + '：' + pr.stderr.decode('utf-8', 'replace')[-300:])
                    prev = None
            tmp = tmp_out / (stem + '.mp4')
            cmd = build_cmd(ff, src, tmp, p)
            say(('[处理] ' if a.yes else '[预演] ') + k + ' → ' + stem + '.mp4  ' + str(info['w']) + 'x' + str(info['h']) + ' ' + ('%.1f' % dur) + 's' + (('（原片 %.1f 秒，×%.2f）' % (info['dur'], speed)) if abs(speed - 1.0) > 1e-6 else '') + '  钩子「' + text.replace(NL, ' / ') + '」(' + str(nlines) + ' 行, 字号 ' + str(fs) + (', 常驻全片' if hook_full_len else '') + (', 表情用图叠加' if imgs else '') + ')  配乐=' + (bgm.name + '（%.1f-%.1fs%s）' % (bgm_start, bgm_start + (bgm_secs or dur), ('，人声压低 %.1fdB' % bgm_gain_db) if (bgm_duck and (info['audio'] or voice)) else '') if bgm else '无') + '  箭头=' + (('有（%.1f-%.1fs）' % (arrow_at, min(dur, arrow_at + arrow_len))) if use_arrow else '无') + ('' if info['audio'] else '  [原片无音轨]'))
            if prev:
                say('  预览：' + str(prev) + '  ← 先看这张，确认文字没压在画面里已有的字上，再加 --yes')
            if not a.yes:
                if a.show_cmd and not shown:
                    say('  第一条的 ffmpeg 命令：' + subprocess.list2cmdline(cmd))
                    shown = True
                ok += 1
                continue
            tmp_out.mkdir(parents=True, exist_ok=True)
            if tmp.exists():
                tmp.unlink()
            t0 = time.time()
            r = run_media(cmd, capture_output=True)
            if r.returncode != 0 or not tmp.exists():
                say('失败 ' + k + '：ffmpeg 退出码 ' + str(r.returncode) + '，' + r.stderr.decode('utf-8', 'replace')[-500:])
                fail += 1
                continue
            chk = probe(fp, tmp)
            if (not chk) or abs(chk['dur'] - dur) > 0.6 or ((bgm or voice or info['audio']) and not chk['audio']):
                say('失败 ' + k + '：合成结果检查没过（时长或音轨不对），没有替换 output 里的文件')
                fail += 1
                continue
            try:
                os.replace(tmp, dst)
            except OSError as e:
                say('失败 ' + k + '：替换不了（文件可能正被播放器或服务占用）：' + str(e) + '。合成结果留在 ' + str(tmp))
                fail += 1
                continue
            done[stem] = {'at': time.strftime('%Y-%m-%d %H:%M:%S'), 'label': k, 'hook': text, 'source': h.get('source', ''), 'speed': speed, 'bgm': bgm.name if bgm else '', 'arrow': use_arrow, 'backup': str(bak)}
            done_file.write_text(json.dumps(done, ensure_ascii=False, indent=1), encoding='utf-8')
            ok += 1
            say('  完成，用时 %.0f 秒，原片备份在 %s' % (time.time() - t0, bak))
    finally:
        shutil.rmtree(work, ignore_errors=True)
        if tmp_out.exists():
            try:
                tmp_out.rmdir()
            except OSError:
                pass
    if a.yes:
        say('完成 %d 条，失败 %d 条，跳过 %d 条。' % (ok, fail, skip))
        say('提醒：服务下次同步（启动时或每 10 分钟）会按处理后的文件重算 pub/archive.json 里的 sha256 和大小；已审核标记沿用，建议把处理后的成片重新看一遍。')
    else:
        say('预演结束：可处理 %d 条，跳过 %d 条，没有改任何成片。确认无误后加 --yes。' % (ok, skip))
        if a.preview:
            say('预览图在 ' + str(Path(a.backup_dir) / 'preview') + '：每条一张，看文字有没有压住画面里已有的字。有重叠就不要跑 --yes。')
    return 1 if fail else 0


def cmd_frames(a):
    ff = need_tool('ffmpeg', a.ffmpeg)
    font = pick_font(a.font)
    src = Path(a.video)
    if not src.exists():
        raise SystemExit('找不到视频 ' + str(src))
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    cols = 3
    count = max(1, int(a.secs * a.fps))
    rows = (count + cols - 1) // cols
    sheet = out / 'first_secs.jpg'
    stamp = 'drawtext=fontfile=' + QUOTE + fp_esc(font) + QUOTE + ':text=' + QUOTE + '%{pts' + BS + ':hms}' + QUOTE + ':x=8:y=8:fontsize=26:fontcolor=yellow:box=1:boxcolor=black@0.6'
    vf = 'fps=%s,scale=420:-1,%s,tile=%dx%d' % (a.fps, stamp, cols, rows)
    cmd = [ff, '-hide_banner', '-v', 'error', '-y', '-t', str(a.secs), '-i', str(src), '-vf', vf, '-frames:v', '1', '-q:v', '2', str(sheet)]
    r = run_media(cmd, capture_output=True)
    if r.returncode != 0 or not sheet.exists():
        say('抽帧失败：' + r.stderr.decode('utf-8', 'replace')[-500:])
        return 1
    say('总览图：' + str(sheet))
    say('每格左上角是它在视频里的时间，从左到右、从上到下，间隔 %s 秒。' % (1.0 / a.fps))
    say('只能读画面上的字；口播里的钩子这里看不到，需要你把文字贴出来。')
    return 0


def main():
    try:
        sys.stdout.reconfigure(errors='replace')
    except Exception:
        pass
    ap = argparse.ArgumentParser(description='成片后期：文字钩子 + 箭头 + 配乐')
    sub = ap.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('run', help='按钩子文件批量处理 output/ 里的成片（默认只预演）')
    r.add_argument('--hooks', default=str(FX_DIR / 'hooks.json'))
    r.add_argument('--preset', help='套用 scripts/fx/presets.json 中的后期预设 id（如 high_density_pov）')
    r.add_argument('--presets-file', default=str(FX_PRESETS), help='共享后期预设 JSON 路径')
    r.add_argument('--only', help='只处理这些成片：任务号或偏移里的编号，逗号分隔；不给就处理钩子文件里的全部')
    r.add_argument('--bgm', help='配乐文件，或放配乐的目录')
    r.add_argument('--no-bgm', action='store_true')
    r.add_argument('--only-assigned', action='store_true', help='只给钩子文件里写了 bgm 的成片加配乐，不按目录顺序轮流分配；没写的不动音轨')
    r.add_argument('--bgm-volume', type=float, default=0.2, help='配乐音量，原片有人声时 0.15-0.25 比较稳')
    r.add_argument('--bgm-duck', action='store_true', help='人声优先动态压低混音（基线压低 ~11dB + 2.2kHz 让位 + sidechaincompress + alimiter）')
    r.add_argument('--voice-dir', default=str(FX_DIR / 'voice'), help='口播配音文件目录（页面上用 ElevenLabs 生成的那些）')
    r.add_argument('--arrow', help='自备箭头 PNG（透明底），不给就用自动生成的黄色向下箭头')
    r.add_argument('--no-arrow', action='store_true')
    r.add_argument('--hook-secs', type=float, default=3.0)
    r.add_argument('--hook-start', type=float, default=0.0, help='钩子从第几秒开始，默认 0；钩子必须在第一帧就出现，一般不用改')
    r.add_argument('--arrow-secs', type=float, default=3.0)
    r.add_argument('--output-dir', default=str(ROOT / 'output'))
    r.add_argument('--backup-dir', default=str(ROOT / 'output_orig'))
    r.add_argument('--labels', default=str(ROOT / 'pub' / 'labels.json'))
    r.add_argument('--font')
    r.add_argument('--emoji-font', help='表情字体，默认找 C:/Windows/Fonts/seguiemj.ttf；钩子里有表情才用，需要本机 Python 装了 Pillow')
    r.add_argument('--ffmpeg')
    r.add_argument('--ffprobe')
    r.add_argument('--force', action='store_true', help='重做已处理过的（仍以备份原片为输入）')
    r.add_argument('--skip-missing', action='store_true', help='对不上成片的编号跳过，不终止')
    r.add_argument('--show-cmd', action='store_true', help='预演时打印第一条的 ffmpeg 命令')
    r.add_argument('--preview', action='store_true', help='每条抽一帧带钩子文字的效果图，确认没压住原片自带的文字后再加 --yes')
    r.add_argument('--preview-at', type=float, default=1.0, help='预览帧取第几秒，默认 1.0')
    r.add_argument('--yes', action='store_true', help='真的处理；不加只预演')
    r.set_defaults(func=cmd_run)
    f = sub.add_parser('frames', help='把对标视频前几秒抽成带时间标签的总览图')
    f.add_argument('video')
    f.add_argument('--out', required=True)
    f.add_argument('--secs', type=float, default=3.0)
    f.add_argument('--fps', type=float, default=2.0)
    f.add_argument('--font')
    f.add_argument('--ffmpeg')
    f.set_defaults(func=cmd_frames)
    a = ap.parse_args()
    sys.exit(a.func(a) or 0)


if __name__ == '__main__':
    main()
