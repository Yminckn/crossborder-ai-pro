"""按当前用户导入和核对工作簿。同步只追加已预览的商品，不保存云端位置。"""
import argparse
import csv
import io
import tempfile
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import unicodedata
from urllib.parse import urlsplit

TEMPLATE = Path(__file__).resolve().parents[1] / "assets" / "templates" / "跨境运营飞书模板.xlsx"
TEMPLATE_SHA = "b25f3d6948f8b122e908d7d77ada2f441a0af75bac076ad35dad42ac2d18cfc1"
US, EU, ORDERS, GUIDE = "美国直邮利润表", "欧盟直邮利润表", "1688采购跟踪", "使用说明"
MARKETS = {"us": (US, ("美国",), 2, 101), "eu": (EU, ("法国", "德国", "意大利", "西班牙"), 3, 402)}
EXAMPLE = "DEMO-EU-PILLOW-45"
UNCHECKED = "采购价未核对"
HEADERS = {
    ORDERS: ["1688订单号", "当前状态", "发货时间（页面原文）", "核对时间（北京时间）", "核对说明", "SKU 编号", "内部备注"]
}
for tab, name, area, unit in [(US, "产品名", "市场", "$"), (EU, "商品名称", "国家", "€")]:
    HEADERS[tab] = [name, "产品图片", "SKU 编号", area, "价格已核对", f"单件实收({unit})", f"汇率(¥/{unit})",
                    "单件履约费(¥)", "其他费用(¥)", "采购成本(¥)", "折算收入(¥)", "单件成本(¥)", "单件利润(¥)", "利润率", "核算状态"]


def ensure(ok, message):
    if not ok:
        raise ValueError(message)


def template():
    ensure(TEMPLATE.is_file() and not TEMPLATE.is_symlink()
           and hashlib.sha256(TEMPLATE.read_bytes()).hexdigest() == TEMPLATE_SHA,
           "模板缺失或已被修改。请重新解压原版，编辑时使用副本。")
    return TEMPLATE


def workbook_id(url):
    p = urlsplit(url.strip())
    m = re.fullmatch(r"/sheets/([a-zA-Z0-9_-]{6,120})/?", p.path)
    ensure(p.scheme == "https" and re.fullmatch(r"(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)", p.netloc.lower())
           and m, "请从自己有权操作的电子表格复制 https 链接，路径需含 /sheets/ 。知识库和多维表格链接不可直接使用。")
    return m.group(1)


def find_cli():
    candidates = [os.environ.get("LARK_CLI"), shutil.which("lark-cli.exe"), shutil.which("lark-cli"),
                  Path.home() / ".local/bin/lark-cli.exe", Path.home() / ".cherrystudio/bin/lark-cli.exe"]
    appdata=Path(os.environ.get("APPDATA",""))
    if appdata.is_absolute():
        # The versioned Windows binary works without a shell wrapper or changing PATH.
        root=appdata/"CherryStudio/Toolchain/mise/installs/github-larksuite-cli"
        try:
            versions=[(tuple(map(int,p.name.split('.'))),p) for p in root.iterdir()
                       if re.fullmatch(r'[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}',p.name) and p.is_dir() and
                       not p.is_symlink() and p.resolve().is_relative_to(root.resolve())]
            for _,folder in sorted(versions,reverse=True):
                exe=folder/"lark-cli.exe"
                if not exe.is_symlink() and exe.resolve().is_relative_to(folder.resolve()):candidates.append(exe)
        except OSError:
            pass
    for entry in candidates:
        if entry and Path(entry).is_absolute() and Path(entry).is_file() and (os.name != "nt" or Path(entry).suffix.lower() == ".exe"):
            return str(entry)
    return None


def cli(command, *args, payload=None, mode="sheets", folder=None):
    tool = find_cli()
    ensure(tool and Path(tool).is_absolute() and Path(tool).is_file()
           and (os.name != "nt" or Path(tool).suffix.lower() == ".exe"),
           "未找到 lark-cli。可以先手动导入模板。自动操作需安装并登录 lark-cli，可用 LARK_CLI 指定程序的完整路径。")
    env = dict(os.environ, LARKSUITE_CLI_NO_UPDATE_NOTIFIER="1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER="1")
    try:
        result = subprocess.run([tool, mode, command, *args, "--as", "user", "--format", "json"],
                                input=json.dumps(payload, ensure_ascii=False).encode() if payload is not None else b"",
                                capture_output=True, timeout=170, env=env, cwd=folder or TEMPLATE.parent)
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise RuntimeError("飞书客户端未能运行或等待超时，请核实当前账号和云端结果。") from exc
    if result.returncode == 10:
        raise RuntimeError("飞书要求额外确认。请在本机核实账号、授权和目标表，不会自动重试。")
    ensure(not result.returncode, f"飞书命令 {command} 未通过，退出码 {result.returncode}。请检查当前账号、权限、CLI 版本和网络。")
    try:
        reply = json.loads(result.stdout)
    except ValueError as exc:
        raise RuntimeError("无法识别飞书回执，请检查客户端版本。") from exc
    ensure(isinstance(reply, dict) and (reply.get("ok") is True or reply.get("code") == 0)
           and reply.get("ok") is not False and reply.get("code", 0) == 0
           and reply.get("identity", "user") == "user" and isinstance(reply.get("data"), dict),
           "飞书未返回当前用户的成功回执。")
    return reply["data"]


def title_text(value):
    return "".join(c for c in str(value) if not unicodedata.category(c).startswith("C"))[:90]


def locate(token):
    data = cli("+workbook-info", "--spreadsheet-token", token)
    tabs = {}
    for name in (US, EU, ORDERS, GUIDE):
        found = [s for s in data["sheets"] if (s.get("title") or s.get("sheet_name") or s.get("name")) == name]
        ensure(len(found) == 1, f"必须有且只有一个「{name}」。请用 feishu template 定位本版模板并导入自己的表格。")
        item = found[0]
        sid = item.get("sheet_id") or item.get("id")
        ensure(sid and re.fullmatch(r"[A-Za-z0-9_-]+", sid) and sid not in tabs.values()
               and item.get("is_hidden") is not True and item.get("resource_type", "sheet") == "sheet",
               name + " 的标识、可见性或类型不符。")
        tabs[name] = sid
    return title_text(data.get("title") or data.get("name") or "飞书工作簿"), tabs


def grid(target, end, width):
    letters = "ABCDEFGHIJKLMNO"[:width]
    area = f"A1:{letters[-1]}{end}"
    layout = cli("+sheet-info", *target, "--range", area, "--include", "merges,hidden_rows,hidden_cols")
    ensure(not any(layout.get(k) for k in ("hidden_rows", "hidden_columns", "hidden_cols", "merged_cells", "merges")),
           "模板范围内有隐藏行列或合并区域，请先人工核对。")
    data = cli("+cells-get", *target, "--range", area, "--include", "value,formula,comment,data_validation",
               "--max-chars", "5000000")
    ensure(not data.get("has_more") and not data.get("truncated") and len(data["ranges"]) == 1,
           "飞书只返回了部分数据，无法安全定位。")
    part = data["ranges"][0]
    ensure(not part.get("truncated") and not part.get("has_more") and part["actual_range"] == area,
           "未读全目标区间 " + area)
    cols = part["col_indices"]
    ensure(sorted(cols) == list(letters), "列号不完整。")
    rows = {}
    for key, values in zip(part["row_indices"], part["cells"], strict=True):
        index = int(key)
        ensure(index not in rows, "行号重复。")
        ensure(all(c is None or isinstance(c, dict) for c in values), "单元格格式无法识别。")
        rows[index] = {c: (v or {}) for c, v in zip(cols, values, strict=True)}
    ensure(set(rows) == set(range(1, end + 1)), "行号不完整。")
    return rows


def value(row, col):
    return row[col].get("value")


def occupied(cell):
    return any(cell.get(k) not in (None, "", [], {}) for k in
               ("value", "formula", "rich_text", "note", "multiple_values", "comment", "comments", "image_token"))


def verify_formulas(target, start, end):
    area = f"K{start}:O{end}"
    info = cli("+formula-verify", *target, "--range", area, "--exit-on-error")
    if (info.get("has_more") or info.get("status") == "partial") and start < end:
        mid = (start + end) // 2
        verify_formulas(target, start, mid)
        verify_formulas(target, mid + 1, end)
        return
    ensure(info.get("status") == "success" and not info.get("has_more"), f"公式区 {area} 尚未通过检查。")


def target_of(token, sid):
    return ("--spreadsheet-token", token, "--sheet-id", sid)


def read_table(token, tabs, name):
    target = target_of(token, tabs[name])
    end = {US: 101, EU: 402, ORDERS: 1}[name]
    rows = grid(target, end, len(HEADERS[name]))
    ensure([value(rows[1], c) for c in sorted(rows[1])] == HEADERS[name], name + " 的表头和模板不一致。")
    if name == ORDERS:
        return rows
    for i in range(2, end + 1):
        ensure(all(rows[i][c].get("formula") for c in "KLMNO"), f"请核对{name}第 {i} 行的 K 至 O 列公式。")
    if name == EU:
        sample = rows[2]
        ensure(value(sample, "C") == EXAMPLE and value(sample, "D") == "德国"
               and "抱枕" in str(value(sample, "A")), "欧盟第 2 行需保留原抱枕示例，避免把真实商品错当示例。")
        profit = str(value(sample, "M")).replace("¥", "").replace("￥", "").strip()
        ensure(re.fullmatch(r"65(?:\.0+)?", profit), "示例计算结果异常，核对欧盟 M2（应为 65 元）及模板公式。")
    verify_formulas(target, 2, end)
    return rows


def check(token):
    title, tabs = locate(token)
    print(f"正在核对「{title}」 · 工作簿尾号 {token[-5:]}")
    for tab in (US, EU, ORDERS):
        read_table(token, tabs, tab)
        print("已核对", tab, "表头" if tab == ORDERS else "表头与公式")
    print("四张表已定位，德国抱枕示例的单件利润为 65 元。")


def create():
    src = template()
    try:
        result = cli("+workbook-import", "--file", "./" + src.name, "--name", "跨境运营工作簿")
        ensure(result.get("ready") is True and result.get("job_status") == 0 and not result.get("timed_out"), "尚未确认导入完成。")
        url = result.get("url")
        token = result.get("token") or (workbook_id(url) if url else None)
        ensure(token and re.fullmatch(r"[A-Za-z0-9_-]{6,120}", token), "缺少新工作簿标识。")
        if url:
            ensure(workbook_id(url) == token, "导入链接与工作簿标识不一致。")
            print("新副本链接", url.split("?")[0].split("#")[0])
        else:
            print("请在当前账号的云空间中打开「跨境运营工作簿」。")
        check(token)
    except Exception:
        print("导入或核对未完成。请先查看自己的云空间，避免重复新建。")
        raise


def clean(text, field, limit):
    ensure(isinstance(text, str), f"{field} 必须是文本，长编号请保留引号。")
    text = text.strip()
    normalized = unicodedata.normalize("NFKC", text)
    ensure(text and len(text) <= limit and not normalized.lstrip().startswith(("=", "+", "-", "@", "'"))
           and not any(unicodedata.category(c).startswith("C") for c in text),
           f"{field} 为空、过长或含不安全的格式。")
    return text


def products(items):
    known = {}
    for item in items:
        key = clean(item.get("key") or item.get("SKU 编号") or item.get("sku"), "SKU 编号", 110)
        name = clean(item.get("name") or item.get("商品名称") or item.get("产品名"), "商品名称", 220)
        ensure(key.casefold() != EXAMPLE.casefold(), "抱枕示例编号保留给第 2 行。")
        ensure(key not in known or known[key] == name, "同一 SKU 编号有多个名称，请先核对。")
        known[key] = name
    ensure(known, "没有读到商品。")
    return list(known.items())


def load_file(path):
    ensure(path.is_file() and path.stat().st_size <= 5_000_000, "请选择不超过 5 MB 的 CSV 或 JSON。")
    with path.open(encoding="utf-8-sig", newline="") as src:
        if path.suffix.lower() == ".csv":
            return products(csv.DictReader(src))
        ensure(path.suffix.lower() == ".json", "仅支持 UTF-8 的 CSV 或 JSON。")
        data = json.load(src)
        return products(data["rows"] if isinstance(data, dict) else data)


def make_plan(market, items, rows):
    name, countries, start, end = MARKETS[market]
    wanted = dict(items)
    taken = set()
    free = []
    for i in range(start, end + 1):
        row = rows[i]
        if all(not occupied(row[c]) for c in "ABCDEFGHIJ"):
            free.append(i)
            continue
        key = str(value(row, "C") or "").strip()
        if key not in wanted:
            continue
        country = value(row, "D")
        ensure(country in countries and value(row, "A") == wanted[key] and (key, country) not in taken,
               f"{name}第 {i} 行商品名称、市场或编号有冲突。请人工核对，未提交新行。")
        taken.add((key, country))
    todo = [(key, title, country) for key, title in items for country in countries if (key, country) not in taken]
    ensure(len(todo) <= len(free), f"本次需 {len(todo)} 行，模板只剩 {len(free)} 行。请另建副本。")
    ensure(len(todo) <= 50, "一次最多写 50 行，请拆分为更小的批次。欧盟每个新 SKU 需要 4 行。")
    return [(i, *entry) for i, entry in zip(free, todo)], len(taken)



def image_sources(source, items):
    """只接受随 prepared.json 生成的同级 images 文件夹，过滤外来文件路径。"""
    ensure(source and source.is_file() and source.suffix.lower() == ".json" and not source.is_symlink()
           and source.stat().st_size <= 5_000_000, "带图追加需要本机生成的 prepared.json。")
    folder = source.resolve().parent / "images"
    ensure(folder.is_dir() and not folder.is_symlink() and folder.resolve() == folder, "图片目录不符。")
    records = json.loads(source.read_text(encoding="utf-8-sig"))["rows"]
    ensure(products(records) == items, "商品文件已改变，请重新选取。")
    files = {}
    for row in records:
        key = clean(row.get("key"), "SKU 编号", 110)
        ref = row.get("imagePath") or ""
        ensure(re.fullmatch(r"\.sync-cache/images/[a-f0-9]{64}\.(?:png|jpg)", ref), "请使用原始商品图片清单。")
        path = folder / Path(ref).name
        ensure(key not in files or files[key] == path, "同一 SKU 指向不同图片。")
        files[key] = path
    return files


def checked_image(path):
    try:
        from PIL import Image
    except ImportError as exc:
        raise RuntimeError("带图追加需要 Pillow。可以只追加文字，再手动放图。") from exc
    ensure(path and path.is_file() and not path.is_symlink() and path.resolve() == path
           and path.stat().st_size <= 10_000_000, "请检查本机图片位置和大小。")
    raw = path.read_bytes()
    with Image.open(io.BytesIO(raw)) as pic:
        ensure(pic.format in ("JPEG", "PNG") and pic.width * pic.height <= 25000000, "请使用常规 JPG 或 PNG。")
        dims = pic.size
        pic.verify()
    return hashlib.sha256(raw).hexdigest(), dims, raw


def photo_plan(files, plan):
    if not files:
        return {}
    proofs = {}
    for i, key, _, _ in plan:
        if key not in proofs:
            digest, dims, _ = checked_image(files.get(key))
            proofs[key] = (digest, dims)
    return proofs


def upload_photos(token, files, proofs):
    result, uploaded = {}, {}
    for key, (digest, dims) in proofs.items():
        path = files[key]
        now, _, raw = checked_image(path)
        ensure(now == digest, "预览后商品图片已变，请先核对。")
        if digest not in uploaded:
            name = "sku-" + digest[:12] + path.suffix
            with tempfile.TemporaryDirectory() as tmp:
                (Path(tmp) / name).write_bytes(raw)
                data = cli("POST", "/open-apis/drive/v1/medias/upload_all", "--file", "file=./" + name, "--data", "-",
                           payload={"file_name": name, "parent_type": "sheet_image", "parent_node": token, "size": len(raw)},
                           mode="api", folder=tmp)
            doc = data.get("data", data)
            ensure(doc.get("file_token"), "图片缺少上传回执。")
            uploaded[digest] = {"type": "embed-image", "text": "", "image_name": name,
                                "image_token": doc["file_token"], "image_width": dims[0], "image_height": dims[1]}
        result[key] = uploaded[digest]
    return result


def regions(plan, photos=None):
    blocks = []
    for i, key, title, country in plan:
        cells = [{"value": title}]
        if photos:
            cells.append({"rich_text": [photos[key]]})
        last = "B" if photos else "A"
        blocks.append({"range": f"A{i}:{last}{i}", "cells": [cells]})
        blocks.append({"range": f"C{i}:E{i}", "cells": [[{"value": v} for v in (key, country, UNCHECKED)]]})
    return blocks


def preview(token, market, items):
    title, tabs = locate(token)
    name = MARKETS[market][0]
    rows = read_table(token, tabs, name)
    plan, skipped = make_plan(market, items, rows)
    return title, tabs[name], plan, skipped


def sync(token, market, items, approval=None, interactive=False, files=None):
    name = MARKETS[market][0]
    current = preview(token, market, items)
    title, sid, plan, skipped = current
    print(f"目标「{title}」 · 尾号 {token[-5:]} · {name}。新增 {len(plan)} 行，跳过已有 {skipped} 行。")
    if not plan:
        print("没有需要写入的新行。")
        return
    for i, key, product, country in plan:
        print(f"第 {i} 行  {country}  {key}  {product}  {UNCHECKED}")
    proofs = photo_plan(files, plan)
    if proofs:
        print("将上传下列原图到目标工作簿，写入空行的 A 至 E 列。仅使用有权分享的图片。")
        for key in proofs:
            print(key, files[key], proofs[key][0][:12])
    else:
        print("只写空行的 A、C、D、E 列。请在 B 列手动放图。")
    print("请在 F 到 J 列填写金额和汇率。")
    fingerprint = json.dumps([token, market, current, proofs], ensure_ascii=False).encode()
    code = hashlib.sha256(fingerprint).hexdigest()[:8]
    if interactive:
        approval = input(f"确认写入请输入 {code}，按回车取消  ").strip()
    if not approval:
        print("仅预览，未写入。" if interactive else f"仅预览，未写入。确认本次预览后可为原命令追加 --confirm {code}")
        return
    ensure(approval == code, "确认码不符或预览已变化，未写入。")
    ensure(current == preview(token, market, items), "目标或待写行已变化，请重新预览，未写入。")
    try:
        photos = upload_photos(token, files, proofs)
        if photos:
            ensure(current == preview(token, market, items), "图片已上传，但目标行发生变化，请人工核对。")
        cli("+cells-set", *target_of(token, sid), "--writes", "-", "--allow-overwrite=false", payload=regions(plan, photos))
        _, tabs = locate(token)
        ensure(tabs[name] == sid, "目标工作表已变化。")
        rows = read_table(token, tabs, name)
        for i, key, product, country in plan:
            ensure([value(rows[i], c) for c in "ACDE"] == [product, key, country, UNCHECKED],
                   f"第 {i} 行回读不符。")
            if photos:
                present = [piece.get("image_token") for piece in rows[i]["B"].get("rich_text", [])
                           if piece.get("type") == "embed-image"]
                ensure(photos[key]["image_token"] in present, f"第 {i} 行图片未核实。")
        ensure(not make_plan(market, items, rows)[0], "存在未核实的新增行。")
    except Exception:
        print("提交结果待核实，可能只有部分写入。请查看上述行并重新预览，切勿直接重试。")
        raise
    print(f"已回读确认 {len(plan)} 个新行。请核对实收、费用及采购价。")


def offline(market, items):
    name, countries, start, _ = MARKETS[market]
    print(f"离线预览 · {name} · 真实商品从第 {start} 行开始。此预览没有读取已有记录。")
    print("商品名称\t产品图片\tSKU 编号\t市场\t价格已核对")
    for key, title in items:
        for country in countries:
            print("\t".join((title, "", key, country, UNCHECKED)))


def show_template():
    path = template()
    print("模板位置", path)
    print("把文件导入自己的飞书电子表格或另存副本后填写，欧盟第 2 行是德国抱枕示例。")


def choose_cli():
    if find_cli():
        return True
    print("如未安装飞书 CLI，可选 1 手工导入，无需提供密码或密钥。")
    selected = input("已安装但未找到时，拖入本机可信的 lark-cli.exe，回车取消  ").strip().strip('"')
    if not selected:
        return False
    path = Path(selected)
    ensure(path.is_absolute() and path.name.lower() == "lark-cli.exe" and path.is_file(), "请选择可信的 lark-cli.exe 文件。")
    os.environ["LARK_CLI"] = str(path)
    return True


def menu():
    print("飞书工作簿  ·  请先核对当前飞书账号\n1  查看模板位置，手动导入\n2  导入为全新云端副本"
          "\n3  检查已有副本\n4  预览或追加单件商品\n5  预览或追加 CSV / JSON 商品")
    choice = input("输入序号，按回车退出  ").strip()
    if choice in ("2", "3") and not choose_cli():
        return
    if choice == "1":
        show_template()
        if os.name == "nt":
            os.startfile(str(template().parent))
    elif choice == "2":
        print("将把附带抱枕示例的模板导入当前 lark-cli 用户的云空间。请先用 lark-cli auth status 核对账号。")
        if input("输入 创建 继续，按回车取消  ").strip() == "创建":
            create()
    elif choice == "3":
        check(workbook_id(input("粘贴自己的飞书电子表格链接  ")))
    elif choice in ("4", "5"):
        market = {"1": "us", "2": "eu"}.get(input("1 美国，2 欧盟四国  ").strip())
        ensure(market, "请选择 1 或 2。")
        if choice == "4":
            items = products([{"key": input("SKU 编号  "), "name": input("商品名称  ")}])
        else:
            source = Path(input("拖入本机 UTF-8 商品文件，按回车  ").strip().strip('"'))
            items = load_file(source)
        url = input("粘贴自己导入的表格链接，只想离线查看请直接按回车  ").strip()
        if url:
            if not choose_cli():
                return
            files = None
            if choice == "5" and source.suffix.lower() == ".json":
                if input("如需连同本机 prepared.json 中的原图上传，输入 带图，回车只写文字  ").strip() == "带图":
                    files = image_sources(source, items)
            sync(workbook_id(url), market, items, interactive=True, files=files)
        else:
            offline(market, items)
    elif choice:
        raise ValueError("请输入 1 到 5。")


def main():
    ap = argparse.ArgumentParser(description="为自己的账号导入、核对和追加跨境运营商品")
    ap.add_argument("action", choices=["menu", "template", "create", "check", "preview", "sync"], nargs="?", default="menu")
    ap.add_argument("--url", help="自己的飞书电子表格链接")
    ap.add_argument("--market", choices=MARKETS)
    ap.add_argument("--sku")
    ap.add_argument("--name")
    ap.add_argument("--input", type=Path, help="CSV 或 prepared.json 文件")
    ap.add_argument("--with-images", action="store_true", help="仅从本机 prepared.json 核对并追加商品原图")
    ap.add_argument("--confirm", help="创建时输入 创建，追加时提供预览给出的本次确认码")
    args = ap.parse_args()
    ensure(not args.with_images or args.action == "sync", "带图只适用于 sync 的预览与写入。")
    if args.action == "menu":
        menu()
    elif args.action == "template":
        show_template()
    elif args.action == "create":
        show_template()
        if args.confirm == "创建":
            create()
        else:
            print("尚未导入。请确认 lark-cli 当前登录的用户，确认要新建时加 --confirm 创建。")
    elif args.action == "check":
        check(workbook_id(args.url or ""))
    else:
        ensure(args.market, "请用 --market us 或 --market eu 指定市场。")
        ensure(not (args.input and (args.sku or args.name)), "请只选单件商品或批量文件。")
        items = load_file(args.input) if args.input else products([{"key": args.sku, "name": args.name}])
        if args.action == "preview":
            offline(args.market, items)
        else:
            files = image_sources(args.input, items) if args.with_images else None
            sync(workbook_id(args.url or ""), args.market, items, args.confirm, files=files)


if __name__ == "__main__":
    try:
        main()
    except (EOFError, KeyboardInterrupt):
        sys.exit("操作中断。如已提交，请先核对云端记录。")
    except (OSError, KeyError, TypeError, AttributeError, csv.Error):
        sys.exit("文件无法读取或回执结构异常。请检查文件、飞书权限和客户端版本。")
    except (ValueError, RuntimeError) as err:
        sys.exit(str(err))
