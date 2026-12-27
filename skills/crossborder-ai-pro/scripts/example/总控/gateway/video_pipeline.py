"""总控 → 视频制作与多账号排期发布全链路编排器（脱敏可运行 Demo）。
支持命令：
  1. 一键演练全闭环（选图裁图 -> 写稿入库 -> 前3秒钩子成片 -> 美区排期预检）：
     python -B gateway/video_pipeline.py run demo-lamp-warm --product-id 1739900001234567890 --sku "Warm White - 1 Pack" --market us --name 磁吸补光灯
  2. 开启人工审阅卡点（停在红框裁图或脚本正文等人工拍板）：
     python -B gateway/video_pipeline.py run review-demo --product-id 1739900001234567890 --sku "Warm White - 1 Pack" --market us --name 磁吸补光灯 --mode audience --direction 2 --review-crop --review-script
     python -B gateway/video_pipeline.py resume review-demo --accept crop
     python -B gateway/video_pipeline.py resume review-demo --accept script
"""
import argparse
import base64
from contextlib import contextmanager
import html
import json
import mimetypes
import msvcrt
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

from media_crop import apply_plan, digest, import_images, model_images, preview


TOTAL_CONTROL_ROOT = Path(__file__).resolve().parents[1]
CACHE_ROOT = TOTAL_CONTROL_ROOT / ".sync-cache" / "video-workflow"
SIBLING_DEMO_SERVER = TOTAL_CONTROL_ROOT.parent / "视频工作台与分发_Demo" / "server.py"
DEFAULT_BASE = "http://127.0.0.1:18887"
MARKETS = "us uk ca au de fr it es".split()


def write_json(path: Path, value):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


@contextmanager
def file_lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as f:
        f.seek(0)
        try:
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise ValueError("该批次正在被另一进程处理，请勿并发重复执行") from exc
        yield


class WorkbenchClient:
    def __init__(self, base: str = DEFAULT_BASE):
        self.base = base
        self.http = build_opener(ProxyHandler({}))

    def bytes(self, path: str, data: bytes | None = None, content_type: str | None = None) -> bytes:
        headers = {"Content-Type": content_type} if content_type else {}
        req = Request(self.base + path, data=data, headers=headers)
        try:
            with self.http.open(req, timeout=180) as response:
                return response.read()
        except HTTPError as exc:
            msg = exc.read().decode("utf-8", errors="replace")
            raise ValueError(f"{path.split('?')[0]} HTTP {exc.code}: {msg[:300]}") from exc

    def json(self, path: str, body: dict | None = None) -> dict:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        return json.loads(self.bytes(path, data, "application/json" if data else None))

    def multipart(self, fields: list[tuple[str, str]], folder: Path, refs: list[dict]) -> tuple[bytes, str]:
        boundary = uuid4().hex
        chunks: list[bytes] = []

        def append(field: str, payload: bytes, extra: str = ""):
            head = f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"{extra}\r\n\r\n'
            chunks.extend([head.encode("utf-8"), payload, b"\r\n"])

        for k, v in fields:
            append(k, v.encode("utf-8"))
        for ref in refs:
            path = folder / ref["file"]
            data = path.read_bytes()
            if digest(data) != ref["sha256"]:
                raise ValueError("入库前素材指纹被篡改：" + path.name)
            mime = mimetypes.guess_type(path.name)[0] or "image/jpeg"
            append("file", data, f'; filename="{path.name}"\r\nContent-Type: {mime}')
            append("label", ref["label"].encode("utf-8"))
        chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
        return b"".join(chunks), "multipart/form-data; boundary=" + boundary


@contextmanager
def ensure_workbench_service(api: WorkbenchClient):
    """若本地 18887 演示服务尚未启动，则自动临时拉起并在本命令结束后安全关闭。"""
    already_up = False
    try:
        already_up = bool(api.json("/api/workspace/health").get("ok"))
    except (URLError, OSError, ValueError):
        already_up = False
    if already_up:
        yield api
        return

    if not SIBLING_DEMO_SERVER.exists():
        raise ValueError(f"未检测到工作台服务且找不到并列目录脚本：{SIBLING_DEMO_SERVER}")

    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.Popen(
        [sys.executable, "-B", str(SIBLING_DEMO_SERVER)],
        cwd=SIBLING_DEMO_SERVER.parent,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=creationflags,
    )
    try:
        for _ in range(80):
            if proc.poll() is not None:
                raise ValueError("自动启动演示工作台失败")
            try:
                if api.json("/api/workspace/health").get("ok"):
                    break
            except (URLError, OSError, ValueError):
                time.sleep(0.1)
        else:
            raise ValueError("演示工作台启动超时")
        yield api
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


def product_snapshot(api: WorkbenchClient, folder: Path, spec: dict) -> dict:
    p = api.json("/api/image/product?" + urlencode({"detailId": spec["product_id"]}))
    if not p.get("ok") or p.get("source") != "shop" or p.get("detailId") != spec["product_id"]:
        raise ValueError("未匹配本店在售 19 位商品号")
    images, excluded_notes = import_images(api, folder, p, spec["sku"])
    desc = html.unescape(re.sub(r"<[^>]+>", " ", str(p.get("description", ""))))
    desc = " ".join(desc.split())
    attrs = json.dumps(p.get("attrs") or [], ensure_ascii=False)
    return dict(
        title=p["title"],
        desc=f"目标 SKU：{spec['sku']}。\n{desc}\n{attrs}"[:3000],
        images=images,
        excludedNotes=excluded_notes,
    )


def call_model(api: WorkbenchClient, folder: Path, step: str, route: str, body: dict, retry: bool) -> dict:
    """防重复扣费锁：已存在请求单但无成功回执时，除非显式传 --retry-model，否则拒绝盲目重发。"""
    receipt = folder / f"{step}.json"
    if receipt.exists():
        return read_json(receipt)["response"]
    pending = folder / f"{step}-request.json"
    if pending.exists() and not retry:
        raise ValueError(f"{step} 已有发送记录且结果未知，为防重复扣费已拦截；核实后加 --retry-model 重发")
    cfg = api.json("/api/pub/text-config")
    if not cfg.get("has_key") or not cfg.get("consent"):
        raise ValueError("工作台未授权模型调用或缺少有效 API Key")
    record = {k: v for k, v in body.items() if k != "images"}
    if "images" in body:
        record["images"] = [
            dict(label=x["label"], previewSha256=digest(base64.b64decode(x["data"])))
            for x in body["images"]
        ]
    write_json(pending, dict(route=route, configuredModel=cfg["model"], mode=cfg.get("mode", "simulation"), input=record))
    result = api.json(route, body)
    if "images" in body and result.get("imagesUsed") != len(body["images"]):
        write_json(folder / f"{step}-error.json", result)
        raise ValueError("工作台接收的参考图数量与本地快照不一致")
    write_json(receipt, dict(configuredModel=cfg["model"], mode=cfg.get("mode", "simulation"), response=result))
    return result


def direction_settings(api: WorkbenchClient, folder: Path, spec: dict, product: dict, retry: bool) -> dict:
    if spec["mode"] == "hook":
        return {"ref": spec["brief"], "selected": spec["hooklib"] or "内置爆款钩子 · 3秒磁吸展开"}
    body = dict(title=product["title"], desc=product["desc"], market=spec["market"], researchSummary=spec["brief"])
    rows = call_model(api, folder, "directions", "/api/pub/script-directions", body, retry)["directions"]
    idx = spec["direction"]
    if not 1 <= idx <= len(rows):
        raise ValueError(f"指定方向序号 {idx} 超出候选总数 {len(rows)}")
    row = rows[idx - 1]
    return dict(selected=f"{idx}. {row['name']}", hookHint=row["hook"], outline=row["outline"])


def verify_and_save_library(api: WorkbenchClient, folder: Path, state: dict, text: str, refs: list[dict], result: dict) -> dict:
    spec, product = state["spec"], state["product"]
    for n in re.findall(r"@Image\s*(\d+)", text, re.I):
        if not 1 <= int(n) <= len(refs):
            raise ValueError(f"脚本正文引用了不存在的参考图编号 @Image {n}")
    marker = "gw" + digest(folder.name.encode("utf-8"))[:12]
    fields = [
        ("product", spec["name"]),
        ("market", spec["market"]),
        ("prompt", text),
        ("desc", marker),
        ("title", f"{state.get('direction', spec['mode'])}｜{spec['seconds']}秒"),
        ("product_context", json.dumps(dict(title=product["title"], sku=spec["sku"]), ensure_ascii=False)),
    ]
    fields.extend(("note", note) for note in result.get("notes", []))

    with file_lock(folder.parent / "library.lock"):
        prefix = f"Seedance25_{spec['name']}_{marker}_"
        existing = [i for i in api.json("/api/prompts")["items"] if i["id"].startswith(prefix)]
        if not existing:
            payload, content_type = api.multipart(fields, folder, refs)
            saved = json.loads(api.bytes("/api/prompts/save", payload, content_type))
            if not saved.get("ok") or (saved.get("assets") or {}).get("count") != len(refs):
                raise ValueError("工作台入库回执校验失败")
            write_json(folder / "save-response.json", saved)
            existing = [i for i in api.json("/api/prompts")["items"] if i["id"].startswith(prefix)]

        if len(existing) != 1:
            raise ValueError("提示词库回读未唯一匹配本批次记录")
        item = existing[0]
        filename = item["file"]
        query = "?" + urlencode({"file": filename})
        remote_files = api.json("/api/assets" + query)["files"]
        if len(remote_files) != len(refs):
            raise ValueError("回读素材组张数不匹配")
        for idx, ref in enumerate(refs, 1):
            if digest(api.bytes(f"/api/assets/{idx}" + query)) != ref["sha256"]:
                raise ValueError(f"回读 @Image {idx} 的 SHA-256 指纹与本地不符！")
        return dict(promptId=item["id"], promptFile=filename, promptKey=item["key"], references=refs)


def execute_pipeline(api: WorkbenchClient, folder: Path, args, spec: dict | None = None) -> dict:
    record = folder / "state.json"
    state = read_json(record) if record.exists() else {}
    if not state:
        if not spec:
            raise ValueError("找不到指定批次")
        state = dict(spec=spec, product=product_snapshot(api, folder, spec), stage="prepared", revision=1)
        write_json(record, state)
    elif spec and spec != state["spec"]:
        raise ValueError("该批次号已绑定其他参数，请使用 resume 续跑或更换新批次号")

    spec, product = state["spec"], state["product"]
    if args.action == "prepare":
        return state

    accept = getattr(args, "accept", None)
    change_dir = getattr(args, "change_direction", None)
    retry = getattr(args, "retry_model", False)
    confirm_pub = getattr(args, "confirm_publish", False)

    if accept and state["stage"] != "review-" + accept:
        raise ValueError(f"当前批次处于 {state['stage']} 阶段，无法确认 {accept}")

    if change_dir is not None:
        if state["stage"] != "review-script" or spec["mode"] != "audience":
            raise ValueError("仅在受众模式脚本审阅阶段支持 --change-direction 切换候选方向")
        rows = read_json(folder / "directions.json")["response"]["directions"]
        if not 1 <= change_dir <= len(rows):
            raise ValueError("候选方向序号超出范围")
        spec["direction"] = change_dir
        state.update(stage="cropped", revision=state["revision"] + 1)
        write_json(record, state)

    # Step 1 -> 2：多模态选图与千分位裁图规划
    if state["stage"] == "prepared":
        body = dict(title=product["title"], desc=product["desc"], images=model_images(folder, product["images"]))
        plans = call_model(api, folder, "crop-model", "/api/pub/crop-plan", body, retry)["plans"]
        write_json(folder / "crop.json", plans)
        preview(folder, product["images"], plans)
        state["stage"] = "review-crop" if spec["review_crop"] else "apply-crop"
        write_json(record, state)

    if state["stage"] == "review-crop" and accept != "crop":
        return state

    if state["stage"] in ("review-crop", "apply-crop"):
        plans = read_json(folder / "crop.json")
        state["preparedImages"] = apply_plan(folder, product["images"], plans)
        preview(folder, product["images"], plans)
        state["stage"] = "cropped"
        write_json(record, state)

    # Step 3：分镜脚本生成
    if state["stage"] == "cropped":
        opts = direction_settings(api, folder, spec, product, retry)
        body = dict(
            title=product["title"], desc=product["desc"], market=spec["market"],
            seconds=spec["seconds"], promptMode=spec["mode"],
            images=model_images(folder, state["preparedImages"]), **opts,
        )
        res = call_model(api, folder, f"script-r{state['revision']}", "/api/pub/video-prompts", body, retry)["results"][0]
        state.update(result=res, direction=opts.get("selected", ""))
        (folder / "script.txt").write_text(res["prompt"], encoding="utf-8")
        state["stage"] = "review-script" if spec["review_script"] else "save"
        write_json(record, state)

    if state["stage"] == "review-script" and accept != "script":
        return state

    # Step 4：提示词与有序参考图组入库校验
    if state["stage"] in ("review-script", "save"):
        text = (folder / "script.txt").read_text(encoding="utf-8-sig").strip()
        if not text:
            raise ValueError("script.txt 不能为空")
        state["library"] = verify_and_save_library(api, folder, state, text, state["preparedImages"], state["result"])
        state["stage"] = "saved"
        write_json(record, state)

    # Step 5：竖屏成片与前 3 秒英文钩子后期合成
    if state["stage"] == "saved":
        hook_text = state["result"].get("hookText", "Wait till this lamp unfolds!")
        media_res = api.json("/api/production/render-with-hook", {
            "promptFile": state["library"]["promptFile"],
            "seconds": spec["seconds"],
            "hookText": hook_text,
        })
        # 复制成片与封面到当前批次目录，方便打开 HTML 审阅页离线直接播放
        src_video = Path(media_res["videoPath"])
        local_video = f"final_hook_video.{media_res['format']}"
        shutil.copyfile(src_video, folder / local_video)
        if Path(media_res["posterPath"]).exists():
            shutil.copyfile(media_res["posterPath"], folder / "final_poster.jpg")
        media_res["localFile"] = local_video
        state["production"] = media_res
        state["stage"] = "rendered"
        write_json(record, state)

    # Step 6：美区多账号容量路由与排期发布预检（默认 Dry-Run submitted=False）
    if state["stage"] in ("rendered", "complete"):
        pub_title = state["result"].get(
            "publishTitle",
            "Cleaned up my desk setup with one magnetic snap. #DeskSetup #TikTokShopFinds",
        )
        publish_res = api.json("/api/publish/route-and-validate", {
            "videoId": state["production"]["videoId"],
            "videoSha256": state["production"]["videoSha256"],
            "market": spec["market"],
            "title": pub_title,
            "confirmPublish": confirm_pub,
        })
        state["publishPlan"] = publish_res
        state["stage"] = "complete"
        write_json(record, state)

        # 输出标准化《演练回执.json》
        receipt = {
            "batch": folder.name,
            "product": {"id": spec["product_id"], "name": spec["name"], "sku": spec["sku"], "market": spec["market"].upper()},
            "library": state["library"],
            "production": state["production"],
            "publishPlan": publish_res,
        }
        write_json(folder / "演练回执.json", receipt)
    return state


def render_review_html(folder: Path, state: dict):
    esc = lambda v: html.escape(str(v))
    spec, product = state["spec"], state["product"]
    stage_cn = {
        "prepared": "1/6 商品原件与跨SKU过滤已就绪",
        "review-crop": "2/6 暂停：等待人工审阅红框裁图",
        "cropped": "2/6 千分位裁图已完成",
        "review-script": "3/6 暂停：等待人工审阅带货脚本",
        "saved": "4/6 脚本与素材指纹已入库",
        "rendered": "5/6 前三秒钩子成片已生成",
        "complete": "6/6 全链路演练预检完成（Dry-Run 安全拦截生效中）",
    }.get(state["stage"], state["stage"])

    def img_grid(items: list[dict], show_mode: bool = False) -> str:
        cards = []
        for idx, im in enumerate(items, 1):
            badge = f" · <code>{esc(im.get('mode','raw'))}</code>" if show_mode else ""
            cards.append(
                f'<figure><img src="{esc(im["file"])}">'
                f'<figcaption><strong>@Image {idx}</strong> · {esc(im["label"])}{badge}'
                f'<br><small>SHA-256: {esc(im["sha256"][:16])}...</small></figcaption></figure>'
            )
        return '<div class="grid">' + "".join(cards) + "</div>"

    excluded_html = "".join(f"<li>{esc(n)}</li>" for n in product.get("excludedNotes", [])) or "<li>无其他规格冲突图</li>"
    sections = [
        f'<article id="s1"><small>Step 1 · 原件快照与防错过滤</small><h2>1. 商品读取与跨 SKU 专属图隔离</h2>'
        f'<p>商品号：<code>{esc(spec["product_id"])}</code> ｜ 目标规格：<strong>{esc(spec["sku"])}</strong> ｜ 市场：<strong>{esc(spec["market"].upper())}</strong></p>'
        f'<ul>{excluded_html}</ul>{img_grid(product["images"])}</article>'
    ]

    if (folder / "crop.html").exists():
        prep_html = img_grid(state["preparedImages"], show_mode=True) if "preparedImages" in state else "<p>等待执行 <code>resume --accept crop</code> 应用裁切框...</p>"
        sections.append(
            f'<article id="s2"><small>Step 2 · 0-1000 千分位视觉规划</small><h2>2. AI 选图与无损原图裁切</h2>'
            f'<p><a href="crop.html" target="_blank">👉 打开红框裁切对照页 (crop.html)</a> · <a href="crop.json" target="_blank">查看千分位坐标 (crop.json)</a></p>'
            f'{prep_html}</article>'
        )

    if (folder / "script.txt").exists():
        script_body = (folder / "script.txt").read_text(encoding="utf-8-sig")
        lib_note = ""
        if "library" in state:
            lib_note = f'<p class="ok">✅ 已原子入库并逐张回读核对图片 SHA-256：<code>{esc(state["library"]["promptId"])}</code></p>'
        sections.append(
            f'<article id="s3"><small>Step 3 & 4 · 分镜提示词与指纹入库</small><h2>3. TikTok 分镜脚本与素材绑定</h2>'
            f'<p>采用方向：<strong>{esc(state.get("direction", ""))}</strong> · <a href="script.txt" target="_blank">编辑 script.txt</a></p>'
            f'<pre>{esc(script_body)}</pre>{lib_note}</article>'
        )

    if "production" in state:
        prod = state["production"]
        media_tag = (
            f'<video controls autoplay loop muted playsinline poster="final_poster.jpg" src="{esc(prod["localFile"])}"></video>'
            if prod["format"] == "mp4" else
            f'<img src="{esc(prod["localFile"])}" alt="竖屏动态样片">'
        )
        sections.append(
            f'<article id="s4"><small>Step 5 · 成片渲染与前3秒英文钩子后期</small><h2>4. 竖屏样片审阅（720×1280）</h2>'
            f'<div class="video-pair"><div>{media_tag}</div><div>'
            f'<table><tr><th>视频编号</th><td><code>{esc(prod["videoId"])}</code> ({esc(prod["format"].upper())})</td></tr>'
            f'<tr><th>前 3 秒视觉钩子</th><td><strong>{esc(prod["hookApplied"]["text"])}</strong></td></tr>'
            f'<tr><th>无字幕原片指纹</th><td><code>{esc(prod["sourceSha256"][:24])}...</code></td></tr>'
            f'<tr><th>钩子成片指纹</th><td><code>{esc(prod["videoSha256"][:24])}...</code></td></tr></table>'
            f'<label>审片批注</label><textarea data-step="成片与钩子" placeholder="例如：前三秒钩子字号加大、换男声配音..."></textarea>'
            f'</div></div></article>'
        )

    if "publishPlan" in state:
        plan = state["publishPlan"]
        rt = plan["route"]
        acc = rt["selectedAccount"]
        val = plan["validation"]
        quota_rows = "".join(
            f'<tr><td><code>{esc(u)}</code></td><td>{q["used"]} / {q["limit"]}</td><td>{esc(q["status"])}</td></tr>'
            for u, q in rt["quotaSnapshot"].items()
        )
        status_banner = '<p class="warn"><strong>本地演示 · 未发布</strong>　使用虚构账号计算可用时段，未连接任何发布平台。</p>'
        sections.append(
            f'<article id="s5"><small>Step 6 · 多账号容量路由与 Dry-Run 发布护栏</small><h2>5. 美区账号排期与合规预检回执</h2>'
            f'{status_banner}'
            f'<table><thead><tr><th>矩阵账号</th><th>当日已排 / 上限</th><th>路由结果</th></tr></thead><tbody>{quota_rows}</tbody></table>'
            f'<p>命中账号：<strong>{esc(acc["username"])}</strong> (<code>{esc(acc["creatorId"])}</code>) ｜ '
            f'排期时间：<strong>{esc(rt["scheduledLocal"])}</strong> (间隔保护 ≥ {rt["minGapMinutes"]} 分钟)</p>'
            f'<p>预检草稿单号：<code>{esc(val["draftId"])}</code> · <a href="演练回执.json" target="_blank">查看完整《演练回执.json》</a></p>'
            f'<pre>{esc(json.dumps(val["payloadPreview"], ensure_ascii=False, indent=2))}</pre>'
            f'<label>排期审核意见</label><textarea data-step="排期发布" placeholder="例如：确认无误可发布 / 改到美西时间晚8点..."></textarea>'
            f'</article>'
        )

    html_doc = (
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<title>{esc(spec["name"])} · 跨境 AI 总控 本地演示</title>'
        '<style>*{box-sizing:border-box}body{margin:0;background:#f7f6f0;color:#202a25;font:15px/1.68 "Microsoft YaHei",system-ui,sans-serif}'
        'header{background:#184b3a;color:#fff;padding:28px max(5vw,20px)}header p{margin:4px 0;color:#d6e8df}'
        'h1{margin:6px 0;font-size:clamp(22px,3.2vw,34px)}h2{margin:4px 0 12px;font-size:21px}'
        'main{max-width:1180px;margin:24px auto;display:grid;grid-template-columns:220px minmax(0,1fr);gap:22px;padding:0 18px}'
        'aside{position:sticky;top:16px;align-self:start;background:#fff;border:1px solid #d8ded5;border-radius:10px;padding:14px}'
        'aside a{display:block;padding:6px 8px;color:#1d4d3b;text-decoration:none;border-radius:6px;font-size:14px}'
        'aside a:hover{background:#e6efe9}article{background:#fff;border:1px solid #d8ded5;border-radius:10px;padding:22px;margin-bottom:16px}'
        'small{color:#2f6b53;font-weight:700}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:14px;margin-top:12px}'
        'figure{margin:0;border:1px solid #e5e9e2;border-radius:8px;padding:8px;background:#fafbf9}'
        'figure img{width:100%;height:170px;object-fit:contain;background:#eef1ec;border-radius:4px}'
        'figcaption{font-size:12.5px;margin-top:6px;color:#374151}pre{white-space:pre-wrap;background:#f3f5ef;padding:13px;border-radius:6px;font-size:13px}'
        'table{width:100%;border-collapse:collapse;margin:10px 0;font-size:14px}th,td{border-bottom:1px solid #dfe4dc;padding:8px;text-align:left}'
        'th{background:#eef3ed}.video-pair{display:grid;grid-template-columns:230px 1fr;gap:20px;align-items:start}'
        '.video-pair video,.video-pair img{width:100%;border-radius:10px;background:#111;box-shadow:0 6px 18px rgba(0,0,0,.14)}'
        '.ok{background:#ecfdf5;border-left:4px solid #059669;padding:10px 12px;border-radius:4px}'
        '.warn{background:#fffbeb;border-left:4px solid #d97706;padding:10px 12px;border-radius:4px}'
        'textarea{width:100%;min-height:60px;margin-top:6px;padding:8px;border:1px solid #b6c4b9;border-radius:6px;font:inherit}'
        'button{width:100%;margin-top:12px;padding:9px;background:#184b3a;color:#fff;border:0;border-radius:6px;cursor:pointer;font-weight:600}'
        '@media(max-width:800px){main{display:block}.video-pair{grid-template-columns:1fr}}</style>'
        f'<header><p>跨境 AI 总控自动化 · 批次 {esc(folder.name)}</p>'
        f'<div style="font-weight:bold;color:#08766d">跨境 AI 总控　/　虚构商品演练　/　未付费 · 未提交</div><h1>{esc(spec["name"])}（{esc(spec["sku"])}）· 选图到排期逐步审阅</h1>'
        f'<p>当前状态：{esc(stage_cn)}</p></header>'
        '<main><aside><nav>'
        '<a href="#s1">1. 原图导入与SKU防错</a><a href="#s2">2. 千分位选图裁图</a>'
        '<a href="#s3">3. 脚本与指纹入库</a><a href="#s4">4. 竖屏样片与钩子</a><a href="#s5">5. 矩阵排期与预检</a>'
        '</nav><button id="exportBtn">导出修改意见 JSON</button></aside>'
        '<section>' + "".join(sections) + '</section></main>'
        '<script>document.getElementById("exportBtn").onclick=()=>{const notes=[...document.querySelectorAll("textarea")]'
        '.map(t=>({step:t.dataset.step,comment:t.value.trim()})).filter(x=>x.comment);'
        'const blob=new Blob([JSON.stringify({batch:' + json.dumps(folder.name) + ',notes},null,2)],{type:"application/json"});'
        'const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download="review-notes.json";a.click();};</script></html>'
    )
    (folder / "全流程审阅.html").write_text(html_doc, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="action", required=True)
    for action in ("prepare", "run", "resume"):
        sub = subs.add_parser(action)
        sub.add_argument("batch", help="稳定的制作批次号（字母、数字、连字符）")
        sub.add_argument("--base-url", default=DEFAULT_BASE)
        if action == "resume":
            sub.add_argument("--accept", choices=["crop", "script"])
            sub.add_argument("--change-direction", type=int)
            sub.add_argument("--retry-model", action="store_true")
            continue
        sub.add_argument("--product-id", required=True, help="本店 19 位在售商品号")
        sub.add_argument("--sku", required=True, help="目标 SKU 规格全名")
        sub.add_argument("--market", required=True, choices=MARKETS)
        sub.add_argument("--name", required=True, help="产品短名")
        sub.add_argument("--mode", choices=["audience", "hook"], default="hook")
        sub.add_argument("--direction", type=int, help="受众模式选用的方向序号（1..3）")
        sub.add_argument("--brief", default="")
        sub.add_argument("--hooklib", default="")
        sub.add_argument("--seconds", choices=[10, 15, 20, 30], default=15, type=int)
        sub.add_argument("--review-crop", action="store_true")
        sub.add_argument("--review-script", action="store_true")

    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", args.batch):
        parser.error("批次号仅限 1–64 位字母、数字、下划线或连字符")

    spec = None
    if args.action != "resume":
        if not re.fullmatch(r"[0-9]{19}", args.product_id):
            parser.error("请传入 19 位本店在售商品号（演示商品号：1739900001234567890）")
        if (args.mode == "audience") != (args.direction is not None):
            parser.error("受众模式 (--mode audience) 必须搭配 --direction 序号")
        spec = {k: v for k, v in vars(args).items() if k not in ("batch", "action", "base_url", "confirm_publish")}

    folder = CACHE_ROOT / ("V-" + args.batch)
    if args.action == "resume" and not (folder / "state.json").exists():
        parser.error(f"找不到原批次记录：{folder}")
    folder.mkdir(parents=True, exist_ok=True)

    if not re.fullmatch(r"http://127\.0\.0\.1:\d{1,5}", args.base_url):
        parser.error("仅限本机演示端口")
    client = WorkbenchClient(args.base_url)
    with file_lock(folder / "run.lock"), ensure_workbench_service(client) as api:
        state = execute_pipeline(api, folder, args, spec)
        render_review_html(folder, state)

    summary = {
        "stage": state["stage"],
        "batchFolder": str(folder),
        "reviewPage": str(folder / "全流程审阅.html"),
        "sku": state["spec"]["sku"],
        "candidateImages": len(state["product"]["images"]),
        "promptId": state.get("library", {}).get("promptId"),
        "videoFile": state.get("production", {}).get("localFile"),
        "scheduledAccount": state.get("publishPlan", {}).get("route", {}).get("selectedAccount", {}).get("username"),
        "submittedToLive": state.get("publishPlan", {}).get("submitted"),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError) as exc:
        sys.exit(f"[总控拦截] {exc}")
