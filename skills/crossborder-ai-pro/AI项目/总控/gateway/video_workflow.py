"""总控 → 视频分工助手。prepare 只读，run/resume 从原批次执行。"""
import argparse
import base64
from contextlib import contextmanager
import html
import json
import mimetypes
import msvcrt
from pathlib import Path
import re
import sys
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, build_opener, ProxyHandler
from uuid import uuid4

from workbench_media import apply_plan, digest, import_images, model_images, preview


ROOT = Path(__file__).resolve().parents[1] / ".sync-cache" / "video-workflow"
import os
BASE = "http://127.0.0.1:" + str(int(os.environ.get("CB_VIDEO_PORT", "8787")))
MARKETS = "us uk ca au it de fr es nl pl pt".split()


def write(path, value):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


@contextmanager
def lock(path):
    with path.open("a+b") as f:
        f.seek(0)
        try:
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise ValueError("该批次或工作台提示词库正在处理，请沿原批次续跑") from exc
        yield


class Workbench:
    def __init__(self, base=BASE):
        self.base = base
        self.http = build_opener(ProxyHandler({}))

    def bytes(self, path, data=None, content_type=None):
        headers = {"Content-Type": content_type} if content_type else {}
        req = Request(self.base + path, data=data, headers=headers)
        try:
            with self.http.open(req, timeout=900) as response:
                return response.read()
        except HTTPError as exc:
            msg = exc.read().decode("utf-8", errors="replace")
            raise ValueError(f"{path.split('?')[0]} HTTP {exc.code} {msg[:350]}") from exc

    def json(self, path, body=None):
        data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        return json.loads(self.bytes(path, data, "application/json" if data else None))

    def multipart(self, fields, folder, refs):
        boundary = uuid4().hex
        chunks = []

        def append(field, payload, content=""):
            head = f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"{content}\r\n\r\n'
            chunks.extend([head.encode(), payload, b"\r\n"])

        for key, value in fields:
            append(key, value.encode())
        total = 0
        for ref in refs:
            path = folder / ref["file"]
            data = path.read_bytes()
            if digest(data) != ref["sha256"] or len(data) > 10 * 1024**2:
                raise ValueError("素材发生变化或超过工作台 10 MB 上限 " + path.name)
            total += len(data)
            if total > 120 * 1024**2:
                raise ValueError("素材总大小超过工作台 120 MB 上限")
            mime = mimetypes.guess_type(path.name)[0]
            append("file", data, f'; filename="image"\r\nContent-Type: {mime}')
            append("label", ref["label"].encode())
        chunks.append(f"--{boundary}--\r\n".encode())
        return b"".join(chunks), "multipart/form-data; boundary=" + boundary


def product_snapshot(api, folder, spec):
    p = api.json("/api/image/miaoshou?" + urlencode({"detailId": spec["product_id"]}))
    if not p.get("ok") or p.get("source") != "shop" or p.get("detailId") != spec["product_id"]:
        raise ValueError("未匹配本店在售商品号")
    images = import_images(api, folder, p, spec["sku"])
    desc = html.unescape(re.sub(r"<[^>]+>", " ", str(p.get("description", ""))))
    desc = " ".join(desc.split())
    attrs = json.dumps(p.get("attrs") or [], ensure_ascii=False)
    return dict(title=p["title"], desc=f"目标 SKU：{spec['sku']}。\n{desc}\n{attrs}"[:3000], images=images)


def call_model(api, folder, step, route, body, retry):
    """An interrupted paid call can be replayed only when explicitly requested."""
    receipt = folder / (step + ".json")
    if receipt.exists():
        return read(receipt)["response"]
    pending = folder / (step + "-request.json")
    if pending.exists() and not retry:
        status = "上次模型响应未通过检查" if (folder / (step + "-error.json")).exists() else "已有请求且结果未知"
        raise ValueError(f"{step} {status}，核实后用 resume --retry-model 再发")
    cfg = api.json("/api/pub/text-config")
    if not cfg.get("has_key") or not cfg.get("model") or not cfg.get("consent"):
        raise ValueError("请在视频工作台配置文本模型并启用调用")
    record = {k: v for k, v in body.items() if k != "images"}
    if "images" in body:
        record["images"] = [dict(label=x["label"], previewSha256=digest(base64.b64decode(x["data"])))
                            for x in body["images"]]
    write(pending, dict(route=route, configuredModel=cfg["model"], input=record))
    result = api.json(route, body)
    if "images" in body and result.get("imagesUsed") != len(body["images"]):
        write(folder / (step + "-error.json"), result)
        raise ValueError("工作台接收的图数与快照不符")
    if route.endswith("/video-prompts") and not (result.get("results") and result["results"][0].get("ok")):
        write(folder / (step + "-error.json"), result)
        raise ValueError("工作台写稿失败 " + str(result.get("results", []))[:300])
    write(receipt, dict(configuredModel=cfg["model"], response=result))
    return result


def direction_settings(api, folder, spec, product, retry):
    if spec["mode"] == "hook":
        if not spec["hooklib"]:
            return {"ref": spec["brief"], "voice": spec["voice"], "pace": spec["pace"]}
        lib = api.json("/api/pub/video-prompts")
        name, _, sub = spec["hooklib"].partition(" / ")
        matches = [c for c in lib["hooklib"] if c["name"] == name and (not sub or sub in c["subs"])]
        if len(matches) != 1:
            raise ValueError("工作台找不到所选钩子分类 " + spec["hooklib"])
        return dict(ref=spec["brief"], voice=spec["voice"], pace=spec["pace"], hooklib=spec["hooklib"],
                    hooklibKey=matches[0]["key"], bench=spec["bench"])
    body = dict(title=product["title"], desc=product["desc"], market=spec["market"], researchSummary=spec["brief"])
    rows = call_model(api, folder, "directions", "/api/pub/script-directions", body, retry)["directions"]
    index = spec["direction"]
    if not 1 <= index <= len(rows):
        raise ValueError(f"指定方向 {index} 超出返回的 {len(rows)} 条候选方向")
    row = rows[index-1]
    detail = "\n".join(label + "：" + row[key] for label, key in
                       [("开头", "hook"), ("内容", "outline"), ("放量", "reach"), ("转化", "conversion"), ("风险", "risk")])
    return dict(researchSummary=spec["brief"], directions=detail, selected=f"{index}. {row['name']}")


def bound_refs(prompt, result, images, mode):
    if mode == "audience":
        refs = images
    else:
        picks = result.get("picks")
        if not isinstance(picks, list):
            raise ValueError("工作台结果缺少有效的选图清单")
        srcs = [p["src"] for p in picks]
        if ([p["n"] for p in picks] != list(range(1, len(picks)+1)) or len(srcs) != len(set(srcs))
                or any(type(n) is not int or not 1 <= n <= len(images) for n in srcs)):
            raise ValueError("工作台重新编号的图片映射无效")
        refs = [images[n-1] for n in srcs]
    if any(not 1 <= int(n) <= len(refs) for n in re.findall(r"@Image\s*(\d+)", prompt, re.I)):
        raise ValueError("正文引用了素材组以外的图片编号")
    return refs


def save_verified(api, folder, state, text, refs, result):
    spec, product = state["spec"], state["product"]
    marker = "gw" + digest(folder.name.encode())[:16]
    fields = [("product", spec["name"]), ("market", spec["market"]), ("prompt", text), ("desc", marker),
              ("title", f'{result.get("hookName", spec["mode"])}｜{spec["seconds"]} 秒'),
              ("product_context", json.dumps(dict(title=product["title"], desc=product["desc"]), ensure_ascii=False))]
    fields.extend(("note", note) for note in result.get("notes", []))
    intent = folder / "save-request.json"
    submission = dict(prompt=text, refs=[r["sha256"] for r in refs], marker=marker)
    if intent.exists() and read(intent) != submission:
        raise ValueError("入库请求已发送，请用原正文与素材回查")
    with lock(folder.parent / "library.lock"):
        prefix = "Seedance25_" + spec["name"] + "_" + marker + "_"

        def matches():
            return [i for i in api.json("/api/prompts")["items"] if i["id"].startswith(prefix)]

        items = matches()
        if not items:
            if intent.exists():
                raise ValueError("入库结果未知，工作台暂未查到原记录，已保留原请求")
            payload, content_type = api.multipart(fields, folder, refs)
            write(intent, submission)
            saved = json.loads(api.bytes("/api/prompts/save", payload, content_type))
            if not saved.get("ok") or not saved.get("file") or (saved.get("assets") or {}).get("count", 0) != len(refs):
                raise ValueError("工作台入库回执不完整")
            write(folder / "save-response.json", saved)
            items = matches()
        if len(items) != 1:
            raise ValueError("原生提示词库中未唯一找到本批脚本")
        item = items[0]
        if item.get("deleted") or item["text"] != text or item["market"] != spec["market"] or item["product"] != spec["name"]:
            raise ValueError("回读的脚本、产品或市场不匹配")
        filename, slot = item["id"].rsplit("#", 1)
        if slot != "1":
            raise ValueError("回读的脚本位置不匹配")
        query = "?" + urlencode({"file": filename})
        if refs and len(api.json("/api/assets" + query)["files"]) != len(refs):
            raise ValueError("回读素材组张数不匹配")
        for n, ref in enumerate(refs, 1):
            if digest(api.bytes(f"/api/assets/{n}" + query)) != ref["sha256"]:
                raise ValueError(f"回读 @Image {n} 内容不匹配")
        return dict(promptId=item["id"], promptFile=filename, promptKey=item["key"], references=refs)


def execute(api, folder, args, spec=None):
    record = folder / "state.json"
    state = read(record) if record.exists() else {}
    if not state:
        if not spec:
            raise ValueError("找不到该批次")
        state = dict(spec=spec, product=product_snapshot(api, folder, spec), stage="prepared", revision=1)
        write(record, state)
    elif spec and spec != state["spec"]:
        raise ValueError("批次号已由不同制作要求占用，请沿原批次 resume 或使用新批次号")
    spec, product = state["spec"], state["product"]
    if args.action == "prepare" or state["stage"] == "complete":
        return state
    accept = getattr(args, "accept", None)
    change = getattr(args, "change_direction", None)
    brief = getattr(args, "change_brief", None)
    retry = getattr(args, "retry_model", False)
    if accept and state["stage"] != "review-" + accept:
        raise ValueError("当前步骤与确认的审阅项不一致")
    if change is not None or brief is not None:
        if state["stage"] != "review-script" or accept or (folder / "save-request.json").exists():
            raise ValueError("请在脚本审阅、提交入库前单独修改写稿方向")
        if change is not None:
            if spec["mode"] != "audience":
                raise ValueError("内置规则可用 --change-brief 改写作要求")
            rows = read(folder / "directions.json")["response"]["directions"]
            if not 1 <= change <= len(rows):
                raise ValueError("请选择已有方向编号")
            spec["direction"] = change
        if brief is not None:
            if not brief.strip() or spec["mode"] != "hook":
                raise ValueError("内置规则用 --change-brief 填入对标说明；受众模式用 --change-direction 选方向")
            spec["brief"] = brief
        state.update(stage="cropped", revision=state["revision"]+1)
        write(record, state)
    if state["stage"] == "prepared":
        body = dict(title=product["title"], desc=product["desc"], images=model_images(folder, product["images"]))
        plan = call_model(api, folder, "crop-model", "/api/pub/crop-plan", body, retry)["plans"]
        write(folder / "crop.json", plan)
        preview(folder, product["images"], plan)
        state["stage"] = "review-crop" if spec["review_crop"] else "apply-crop"
        write(record, state)
    if state["stage"] == "review-crop" and accept != "crop":
        return state
    if state["stage"] in ("review-crop", "apply-crop"):
        plan = read(folder / "crop.json")
        state["preparedImages"] = apply_plan(folder, product["images"], plan)
        preview(folder, product["images"], plan)
        state["stage"] = "cropped"
        write(record, state)
    if state["stage"] == "cropped":
        options = direction_settings(api, folder, spec, product, retry)
        body = dict(title=product["title"], desc=product["desc"], market=spec["market"], seconds=spec["seconds"],
                    promptMode=spec["mode"], variant=1, count=1, maxChars=spec["max_chars"],
                    images=model_images(folder, state["preparedImages"]), **options)
        result = call_model(api, folder, f'script-{state["revision"]}', "/api/pub/video-prompts", body, retry)["results"][0]
        state.update(result=result, direction=options.get("selected") or result.get("hookName", ""))
        (folder / "script.txt").write_text(result["prompt"], encoding="utf-8")
        state["stage"] = "review-script" if spec["review_script"] else "save"
        write(record, state)
    if state["stage"] == "review-script" and accept != "script":
        return state
    text = (folder / "script.txt").read_text(encoding="utf-8-sig").strip()
    if not text or len(text.encode("utf-16-le")) // 2 > spec["max_chars"] or re.search(r"^" + chr(96)*3, text, re.M):
        raise ValueError("正文为空、超出本批字符上限或含独立代码围栏，请修正 script.txt")
    refs = bound_refs(text, state["result"], state["preparedImages"], spec["mode"])
    state["library"] = save_verified(api, folder, state, text, refs, state["result"])
    state["stage"] = "complete"
    write(record, state)
    return state


def report(folder, state):
    esc = html.escape
    def gallery(images):
        cards = []
        for n, im in enumerate(images, 1):
            cards.append(f'<figure><img src="{esc(im["file"])}"><figcaption>{n}. {esc(im["label"])}'
                         f'<small>来自原图 {im["src"]}</small></figcaption></figure>')
        return '<div class="grid">' + ''.join(cards) + '</div>'

    stage = {"prepared": "商品和候选图已就绪", "apply-crop": "待应用裁切框", "review-crop": "等待审阅裁图",
             "cropped": "裁图已完成", "review-script": "等待审阅脚本", "save": "等待入库核对",
             "complete": "提示词与素材已入库核对"}[state["stage"]]
    product, spec = state["product"], state["spec"]
    body = [f'<h1>{esc(spec["name"])} · {esc(spec["sku"])}</h1>',
            f'<p>{esc(spec["product_id"])} · {esc(spec["market"].upper())} · {stage}</p>',
            '<h2>第 6 步　选图与裁图</h2>', f'<p>{esc(product["title"])}</p>', gallery(product["images"])]
    if (folder / "crop.html").exists():
        body.append('<p><a href="crop.html">看每张图的判定与裁切框</a> · <a href="crop.json">裁图计划</a></p>')
    if "preparedImages" in state:
        body += ['<h3>送去写稿的参考图</h3>', gallery(state["preparedImages"])]
    body += ['<h2>第 7 步　生成脚本</h2>',
             f'<p>{"受众脚本" if spec["mode"] == "audience" else "内置规则"} · {spec["seconds"]} 秒</p>']
    if (folder / "directions.json").exists():
        body.append('<p><a href="directions.json">查看全部候选方向</a></p>')
    if "result" in state:
        body += [f'<p>{esc(state["direction"])}</p>', '<p><a href="script.txt">打开可修改的脚本正文</a></p>',
                 '<pre>' + esc((folder / "script.txt").read_text(encoding="utf-8-sig")) + '</pre>']
    if "library" in state:
        entry = state["library"]
        body += ['<h3>视频生成页可载入的素材组</h3>', '<p>' + esc(entry["promptId"]) + '</p>',
                 gallery(entry["references"])]
    paths = [p for p in folder.glob("*-request.json") if p.name != "save-request.json"]
    if paths:
        body.append('<h3>模型调用记录</h3>')
        for p in sorted(paths, key=lambda f: f.stat().st_mtime_ns):
            call = read(p)
            body.append(f'<p><a href="{esc(p.name)}">{esc(call.get("route", p.stem))}</a> · '
                        f'{esc(call.get("configuredModel", ""))}</p>')
    body.append('<p><a href="state.json">批次状态与素材对应关系</a></p>')
    (folder / "流程明细.html").write_text('<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1"><title>选图与脚本明细</title>'
        '<style>body{font:16px/1.55 system-ui;color:#202b30;max-width:1080px;margin:36px auto;padding:0 20px}'
        'h2{border-top:1px solid #ced9da;padding-top:22px}h1{font-size:30px}a{color:#125d65}'
        '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:14px}'
        'figure{margin:0}img{width:100%;height:155px;object-fit:contain;background:#f4f6f6}'
        'small{display:block;color:#4e6366}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f4f6f6;'
        'padding:16px}p{overflow-wrap:anywhere}</style><main>' + ''.join(body) + '</main></html>', encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="action", required=True)
    for action in ("prepare", "run", "resume"):
        sub = subs.add_parser(action)
        sub.add_argument("batch", help="稳定的制作批次号")
        if action == "resume":
            sub.add_argument("--accept", choices=["crop", "script"])
            sub.add_argument("--change-direction", type=int)
            sub.add_argument("--change-brief", help="内置规则按新的要求重写正文")
            sub.add_argument("--retry-model", action="store_true")
            continue
        sub.add_argument("--product-id", required=True, help="本店19位在售商品号")
        sub.add_argument("--sku", required=True, help="妙手规格全名")
        sub.add_argument("--market", required=True, choices=MARKETS)
        sub.add_argument("--name", required=True, help="工作台提示词库产品短名")
        sub.add_argument("--mode", choices=["audience", "hook"], default="hook")
        sub.add_argument("--direction", type=int, help="受众脚本采用的候选序号，从 1 开始")
        sub.add_argument("--brief", default="", help="钩子模式的对标说明或受众模式的调研摘要")
        sub.add_argument("--hooklib", default="", help="工作台一级名称或 一级 / 二级")
        sub.add_argument("--bench", action="store_true", help="沿工作台所选钩子分类抽取对标")
        sub.add_argument("--voice", choices=["free", "none"], default="free")
        sub.add_argument("--pace", choices=["free", "fast"], default="free")
        sub.add_argument("--seconds", choices=[10, 15, 20, 25, 30, 45, 60], default=30, type=int)
        sub.add_argument("--max-chars", default=8000, type=int)
        sub.add_argument("--review-crop", action="store_true")
        sub.add_argument("--review-script", action="store_true")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,70}", args.batch):
        parser.error("批次号限 1–70 个英文字母、数字、下划线或连字符")
    spec = None
    if args.action != "resume":
        if not re.fullmatch(r"[0-9]{19}", args.product_id) or not args.sku.strip():
            parser.error("请填写本店 19 位商品号与规格全名")
        if not args.name.strip() or len(args.name.encode("utf-16-le")) > 80 or re.search(r'[\x00-\x1f\\/:*?"<>|_]', args.name) or args.name != args.name.strip():
            parser.error("提示词库产品短名不符合工作台命名要求")
        if (args.mode == "audience") != (args.direction is not None) or args.direction is not None and not 1 <= args.direction <= 15:
            parser.error("受众模式需要指定 --direction 正序号")
        if args.bench and not args.hooklib or args.mode == "audience" and (args.hooklib or args.pace != "free" or args.voice != "free"):
            parser.error("钩子设置仅用于内置规则，对标还需指定 --hooklib")
        if not 4000 <= args.max_chars <= 30000:
            parser.error("工作台提示词字符上限范围 4000–30000")
        spec = {k: v for k, v in vars(args).items() if k not in ("batch", "action")}
    folder = ROOT / ("V-" + args.batch)
    if args.action == "resume" and not (folder / "state.json").exists():
        parser.error("找不到原批次")
    folder.mkdir(parents=True, exist_ok=True)
    with lock(folder / "run.lock"):
        state = execute(Workbench(), folder, args, spec)
        report(folder, state)
    print(json.dumps(dict(stage=state["stage"], folder=str(folder), sku=state["spec"]["sku"],
                          candidateImages=len(state["product"]["images"]), direction=state.get("direction"),
                          promptId=state.get("library", {}).get("promptId")), ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as exc:
        sys.exit(str(exc))
