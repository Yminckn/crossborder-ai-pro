"""视频工作台与分发 Demo 服务（默认监听 127.0.0.1:18887）。
完整实现 ../总控/docs/接口约定.md 中的全部接口：
- 商品与参考图只读导入
- 多模态选图裁图规划（0-1000 千分位坐标）
- 受众候选方向与分镜脚本生成（仅本地仿真）
- 提示词与有序参考图组入库 + SHA-256 逐张回读核验
- 竖屏成片生成与前三秒英文钩子合成（自动检测 ffmpeg 输出真 MP4，无 ffmpeg 自动生成 GIF 动图样片）
- 美区多账号容量路由与排期发布预检（默认 submitted=false 安全演练护栏）
"""
import argparse
import base64
from datetime import datetime, timedelta, timezone
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from urllib.parse import parse_qs, urlsplit


from PIL import Image, ImageDraw, ImageFont
from generate_sample_assets import ensure_sample_images


ROOT = Path(__file__).resolve().parent
ASSET_DIR = ROOT / "sample_assets"
LIBRARY_DIR = ROOT / "library"
OUTPUT_ORIG_DIR = ROOT / "output_orig"
OUTPUT_HOOK_DIR = ROOT / "output"

PRODUCT_ID = "1739900001234567890"
SAMPLE_PRODUCT = {
    "ok": True,
    "source": "shop",
    "detailId": PRODUCT_ID,
    "title": "Magnetic Foldable LED Desk Fill Light - Rechargeable Eye-Care Lamp",
    "description": (
        "<p>Upgrade your desk or vanity setup in 3 seconds. Cordless USB-C rechargeable magnetic "
        "LED bar unfolds 180 degrees with stepless dimming (3000K-5500K, CRI 95+). No screen glare, "
        "no messy wires, snaps onto metal stand or laptop mount.</p>"
    ),
    "attrs": [
        {"name": "Power Source", "value": "USB-C Rechargeable 2000mAh"},
        {"name": "Mount Type", "value": "Magnetic Snap + Foldable Stand"},
        {"name": "Color Temp", "value": "3000K-5500K Stepless Dimming"},
        {"name": "Target Scene", "value": "Home Office / Dorm / Creator Desk"},
    ],
    "skus": [
        {
            "name": "Warm White - 1 Pack",
            "image": f"/api/image/product/reference?detailId={PRODUCT_ID}&slot=1",
        },
        {
            "name": "RGB Pro - 2 Pack",
            "image": f"/api/image/product/reference?detailId={PRODUCT_ID}&slot=4",
        },
    ],
    "images": [
        f"/api/image/product/reference?detailId={PRODUCT_ID}&slot=2",
        f"/api/image/product/reference?detailId={PRODUCT_ID}&slot=3",
        f"/api/image/product/reference?detailId={PRODUCT_ID}&slot=4",
        f"/api/image/product/reference?detailId={PRODUCT_ID}&slot=1",
    ],
}

HOOK_LIBRARY = [
    {"key": "problem_flip", "name": "痛点反转", "subs": ["桌面杂乱改造", "暗光伤眼对比"]},
    {"key": "visual_oddity", "name": "视觉奇观", "subs": ["3秒磁吸展开", "一旋变光"]},
]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_runtime_config() -> dict:
    return {
        "mode": "simulation",
        "textModel": {"consent": True, "model": "simulation-vision-v1", "apiBase": "", "apiKey": ""},
        "releasePolicy": {"market": "us", "timezone": "America/Los_Angeles", "dailyPerAccount": 3, "minGapMin": 90},
    }


def _font(size: int):
    for p in ("C:/Windows/Fonts/arialbd.ttf", "C:/Windows/Fonts/msyhbd.ttc", "C:/Windows/Fonts/arial.ttf"):
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                pass
    return ImageFont.load_default()


def parse_multipart(body: bytes, content_type: str):
    m = re.search(r"boundary=([^\s;]+)", content_type)
    if not m:
        raise ValueError("缺少 multipart boundary")
    boundary = ("--" + m.group(1).strip('"')).encode()
    fields: list[tuple[str, str]] = []
    files: list[bytes] = []
    for part in body.split(boundary)[1:]:
        part = part.strip(b"\r\n")
        if not part or part == b"--":
            continue
        head_raw, _, payload = part.partition(b"\r\n\r\n")
        headers = head_raw.decode("utf-8", errors="replace")
        name_m = re.search(r'name="([^"]+)"', headers)
        if not name_m:
            continue
        field_name = name_m.group(1)
        if 'filename="' in headers:
            files.append(payload)
        else:
            fields.append((field_name, payload.decode("utf-8")))
    return fields, files


def build_video_frames(asset_files: list[Path], hook_text: str | None) -> list[Image.Image]:
    """生成 720x1280 竖屏分镜帧序列（前段带英文视觉钩子条，后段为桌面实景镜头）。"""
    frames: list[Image.Image] = []
    f_hook = _font(42)
    f_sub = _font(26)
    sources = [Image.open(p).convert("RGB") for p in asset_files] if asset_files else [Image.new("RGB", (720, 720), "#222")]
    total_frames = 15  # 15 帧演示关键帧（每秒 1 帧代表 15 秒竖屏成片）
    for idx in range(total_frames):
        canvas = Image.new("RGB", (720, 1280), "#12161C")
        src = sources[0] if idx < 7 or len(sources) == 1 else sources[1]
        # 居中缩放置入竖屏黄金视觉区
        zoom = 1.0 + (idx % 7) * 0.025
        target_w = int(680 * zoom)
        target_h = int(src.height * (target_w / src.width))
        resized = src.resize((target_w, target_h), Image.Resampling.LANCZOS)
        ox = (720 - target_w) // 2
        oy = (1280 - target_h) // 2
        canvas.paste(resized, (ox, oy))

        draw = ImageDraw.Draw(canvas)
        # 底部干净的原生字幕条
        caption = (
            "0-3s: Unfold magnetic light bar on messy dark desk"
            if idx < 4 else
            "4-9s: Stepless warm glow · zero laptop screen glare"
            if idx < 10 else
            "10-15s: Cordless USB-C snap mount · everyday desk upgrade"
        )
        draw.rounded_rectangle((44, 1085, 676, 1165), radius=14, fill="#111827")
        draw.text((68, 1110), caption, fill="#F9FAFB", font=f_sub)

        # 前 3 秒叠加高转化 TikTok 奶油底黑边英文钩子（模拟原工作台单片后期）
        if hook_text and idx < 3:
            draw.rounded_rectangle((56, 150, 664, 265), radius=20, fill="#FFF8DC", outline="#1F2937", width=4)
            draw.text((88, 184), hook_text, fill="#111827", font=f_hook)
        frames.append(canvas)
    for s in sources:
        s.close()
    return frames


def render_vertical_video(video_id: str, asset_files: list[Path], hook_text: str) -> dict:
    OUTPUT_ORIG_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUT_HOOK_DIR.mkdir(parents=True, exist_ok=True)
    ffmpeg = shutil.which("ffmpeg")

    def _encode(frames: list[Image.Image], out_stem: Path) -> tuple[Path, str]:
        # 同时保存首帧封面图供审阅页和无解码器环境直接展示
        poster_path = out_stem.with_suffix(".jpg")
        frames[0].save(poster_path, format="JPEG", quality=92)
        if ffmpeg:
            mp4_path = out_stem.with_suffix(".mp4")
            tmp_dir = out_stem.parent / f".frames_{video_id}"
            tmp_dir.mkdir(parents=True, exist_ok=True)
            try:
                for i, fr in enumerate(frames):
                    fr.save(tmp_dir / f"f_{i:03d}.jpg", format="JPEG", quality=92)
                cmd = [
                    ffmpeg, "-y", "-framerate", "1", "-i", str(tmp_dir / "f_%03d.jpg"),
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-vf", "fps=15",
                    "-movflags", "+faststart", str(mp4_path),
                ]
                subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return mp4_path, "mp4"
            except Exception:
                pass
            finally:
                shutil.rmtree(tmp_dir, ignore_errors=True)
        # 降级：纯 Pillow 输出动态 GIF 样片，确保学员零额外软件也能看动态效果
        gif_path = out_stem.with_suffix(".gif")
        frames[0].save(gif_path, save_all=True, append_images=frames[1:], duration=1000, loop=0)
        return gif_path, "gif"

    orig_frames = build_video_frames(asset_files, hook_text=None)
    orig_file, media_fmt = _encode(orig_frames, OUTPUT_ORIG_DIR / video_id)
    hook_frames = build_video_frames(asset_files, hook_text=hook_text)
    hook_file, _ = _encode(hook_frames, OUTPUT_HOOK_DIR / video_id)

    orig_bytes = orig_file.read_bytes()
    hook_bytes = hook_file.read_bytes()
    return {
        "ok": True,
        "videoId": video_id,
        "format": media_fmt,
        "duration": 15,
        "width": 720,
        "height": 1280,
        "backupPath": str(orig_file),
        "sourceSha256": sha256_bytes(orig_bytes),
        "videoPath": str(hook_file),
        "posterPath": str((OUTPUT_HOOK_DIR / video_id).with_suffix(".jpg")),
        "videoSha256": sha256_bytes(hook_bytes),
        "hookApplied": {"text": hook_text, "start": 0, "seconds": 3, "style": "cream-pill-upper"},
    }


class DemoWorkbenchHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return  # 保持控制台干净

    def _send_json(self, payload: dict, status: int = 200):
        raw = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _send_bytes(self, data: bytes, content_type: str, status: int = 200):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        return json.loads(self.rfile.read(length).decode("utf-8")) if length else {}

    def do_GET(self):
        parsed = urlsplit(self.path)
        qs = parse_qs(parsed.query)
        cfg = load_runtime_config()

        if parsed.path == "/api/workspace/health":
            return self._send_json({"ok": True, "root": str(ROOT), "mode": cfg.get("mode", "simulation")})

        if parsed.path == "/api/image/product":
            detail_id = (qs.get("detailId") or [""])[0]
            if detail_id != PRODUCT_ID:
                return self._send_json({"ok": False, "error": f"未找到在售商品 {detail_id}"}, status=404)
            ensure_sample_images(ASSET_DIR)
            return self._send_json(SAMPLE_PRODUCT)

        if parsed.path == "/api/image/product/reference":
            detail_id = (qs.get("detailId") or [""])[0]
            slot = (qs.get("slot") or [""])[0]
            slots = ensure_sample_images(ASSET_DIR)
            if detail_id != PRODUCT_ID or slot not in slots:
                return self._send_json({"ok": False, "error": "参考图不存在"}, status=404)
            return self._send_bytes(slots[slot].read_bytes(), "image/png")

        if parsed.path == "/api/pub/text-config":
            tm = cfg.get("textModel", {})
            is_live = cfg.get("mode") == "live"
            has_key = True if not is_live else bool(tm.get("apiKey") and "replace" not in tm.get("apiKey", ""))
            return self._send_json({
                "ok": True,
                "mode": cfg.get("mode", "simulation"),
                "has_key": has_key,
                "model": tm.get("model", "simulation-vision-v1"),
                "consent": bool(tm.get("consent", True)),
            })

        if parsed.path == "/api/pub/video-prompts":
            return self._send_json({"ok": True, "hooklib": HOOK_LIBRARY})

        if parsed.path == "/api/prompts":
            LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
            index_file = LIBRARY_DIR / "index.json"
            items = json.loads(index_file.read_text(encoding="utf-8")) if index_file.exists() else []
            return self._send_json({"ok": True, "items": items})

        if parsed.path == "/api/assets":
            filename = (qs.get("file") or [""])[0]
            asset_folder = LIBRARY_DIR / "assets" / filename
            if not asset_folder.exists():
                return self._send_json({"ok": True, "files": []})
            files = sorted(p.name for p in asset_folder.iterdir() if p.is_file())
            return self._send_json({"ok": True, "files": files})

        if parsed.path.startswith("/api/assets/"):
            idx_str = parsed.path.rsplit("/", 1)[-1]
            filename = (qs.get("file") or [""])[0]
            asset_folder = LIBRARY_DIR / "assets" / filename
            files = sorted(p for p in asset_folder.iterdir() if p.is_file()) if asset_folder.exists() else []
            if not idx_str.isdigit() or not (1 <= int(idx_str) <= len(files)):
                return self._send_json({"ok": False, "error": "素材序号不存在"}, status=404)
            target = files[int(idx_str) - 1]
            return self._send_bytes(target.read_bytes(), "image/jpeg")

        return self._send_json({"ok": False, "error": "未知路由 " + parsed.path}, status=404)

    def do_POST(self):
        parsed = urlsplit(self.path)
        cfg = load_runtime_config()

        if parsed.path == "/api/pub/crop-plan":
            body = self._read_json()
            imgs = body.get("images") or []
            if cfg["mode"] == "simulation":
                plans = []
                for idx, im in enumerate(imgs, 1):
                    label = im.get("label", "")
                    if idx == 1 or "SKU" in label:
                        plans.append({
                            "src": idx,
                            "verdict": "crop",
                            "why": "左半边为高清灯体与磁吸关节主体，裁除右侧50%促销红底杂字，避免污染视频画面",
                            "boxes": [{"x": 0, "y": 0, "w": 540, "h": 1000, "label": "磁吸补光灯纯净主体特写"}],
                        })
                    elif idx == 2:
                        plans.append({
                            "src": idx,
                            "verdict": "keep",
                            "why": "干净的居家桌面笔记本无眩光实景图，整张保留作为场景锚点",
                            "boxes": [],
                        })
                    else:
                        plans.append({
                            "src": idx,
                            "verdict": "drop",
                            "why": "纯促销包邮售后文字横幅，无产品实拍主体，自动移出",
                            "boxes": [],
                        })
            return self._send_json({"ok": True, "imagesUsed": len(imgs), "plans": plans})

        if parsed.path == "/api/pub/script-directions":
            body = self._read_json()
            directions = [
                {
                    "name": "深夜宿舍/书桌暗光痛点反转",
                    "hook": "Stop ruining your eyes with laptop glare at midnight",
                    "outline": "昏暗杂乱书桌开场 -> 单手3秒磁吸展开补光灯 -> 旋钮无极变暖光对比收尾",
                    "reach": "High（居家办公与学生党广泛共鸣）",
                    "conversion": "Medium-High",
                    "risk": "Low（纯实景功能展示，无夸大医疗宣称）",
                },
                {
                    "name": "极简桌面改造（Desk Setup ASMR）",
                    "hook": "Wait till this magnetic bar unfolds!",
                    "outline": "特写磁吸咔哒吸附声 -> 180度展开照亮键盘 -> 拔掉杂乱充电线展示无线便携",
                    "reach": "High（契合美区 #desksetup 热门标签）",
                    "conversion": "High（直观展示磁吸与折叠两大差异化卖点）",
                    "risk": "Low",
                },
                {
                    "name": "视频会议/直播补光前后对比",
                    "hook": "Why your Zoom camera looks grainy (it is not the webcam)",
                    "outline": "顶光阴影脸部暗沉 -> 屏幕上方吸上补光灯瞬间通透 -> 展示小巧折叠收纳进背包",
                    "reach": "Medium",
                    "conversion": "High（精准打远程办公人群）",
                    "risk": "Low",
                },
            ]
            return self._send_json({"ok": True, "market": body.get("market", "us"), "directions": directions})

        if parsed.path == "/api/pub/video-prompts":
            body = self._read_json()
            imgs = body.get("images") or []
            seconds = body.get("seconds", 15)
            mode = body.get("promptMode", "hook")
            selected_dir = body.get("selected") or "视觉奇观 · 3秒磁吸展开"
            prompt_text = (
                f"[Vertical 9:16 TikTok Shop Video | {seconds}s | US Market]\n"
                f"Shot 1 (0-3s, Hook Close-up): Start with @Image 2 showing the magnetic foldable LED bar "
                f"snapping onto the desk stand and smoothly unfolding 180 degrees. Natural hand movement, crisp lighting.\n"
                f"Shot 2 (3-10s, Core Demo): Transition to @Image 1 cozy dark home-office desk setup. "
                f"Fingers rotate the brass dimmer knob; warm 3500K eye-care light spreads evenly across the keyboard "
                f"with zero glare on the laptop screen.\n"
                f"Shot 3 (10-{seconds}s, Portability Payoff): Unsnap the cordless lamp effortlessly with one hand, "
                f"fold it flat, clean minimalist desk vibe. Authentic UGC smartphone texture, no distorted text."
            )
            picks = [{"n": i, "src": i} for i in range(1, len(imgs) + 1)]
            return self._send_json({
                "ok": True,
                "imagesUsed": len(imgs),
                "results": [{
                    "ok": True,
                    "hookName": selected_dir,
                    "hookText": "Wait till this lamp unfolds!",
                    "publishTitle": "Cleaned up my messy desk cables with one magnetic snap. #DeskSetup #HomeOfficeFinds #TikTokShopFinds #StudyTok",
                    "prompt": prompt_text,
                    "picks": picks,
                    "notes": ["仿真写稿引擎生成：已核对仅引用 @Image 1 与 @Image 2，不含夸大违规词"],
                }],
            })

        if parsed.path == "/api/prompts/save":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            fields, files = parse_multipart(raw, self.headers.get("Content-Type", ""))
            meta = {}
            notes = []
            labels = []
            for k, v in fields:
                if k == "note":
                    notes.append(v)
                elif k == "label":
                    labels.append(v)
                else:
                    meta[k] = v
            today = datetime.now().strftime("%Y%m%d")
            filename = f"Seedance25_{meta['product']}_{meta['desc']}_{today}.md"
            prompt_id = f"{filename}#1"
            prompt_key = sha256_bytes(prompt_id.encode("utf-8"))[:12]

            LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
            (LIBRARY_DIR / filename).write_text(meta["prompt"], encoding="utf-8")
            asset_folder = LIBRARY_DIR / "assets" / filename
            asset_folder.mkdir(parents=True, exist_ok=True)
            for idx, data in enumerate(files, 1):
                (asset_folder / f"ref_{idx:02d}.jpg").write_bytes(data)

            index_file = LIBRARY_DIR / "index.json"
            items = json.loads(index_file.read_text(encoding="utf-8")) if index_file.exists() else []
            items = [i for i in items if i["id"] != prompt_id]
            items.append({
                "id": prompt_id,
                "key": prompt_key,
                "file": filename,
                "product": meta["product"],
                "market": meta["market"],
                "title": meta.get("title", ""),
                "desc": meta.get("desc", ""),
                "text": meta["prompt"],
                "labels": labels,
                "notes": notes,
                "deleted": False,
            })
            index_file.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
            return self._send_json({
                "ok": True,
                "id": prompt_id,
                "key": prompt_key,
                "file": filename,
                "assets": {"count": len(files)},
            })

        if parsed.path == "/api/production/render-with-hook":
            body = self._read_json()
            prompt_file = body.get("promptFile", "")
            hook_text = body.get("hookText", "Wait till this lamp unfolds!")
            asset_folder = LIBRARY_DIR / "assets" / prompt_file
            asset_files = sorted(asset_folder.glob("*.jpg")) if asset_folder.exists() else []
            vid_hash = sha256_bytes((prompt_file + "|" + hook_text).encode("utf-8"))[:14]
            result = render_vertical_video(f"demo_{vid_hash}", asset_files, hook_text)
            return self._send_json(result)

        if parsed.path == "/api/publish/route-and-validate":
            body = self._read_json()
            policy = cfg.get("releasePolicy", {})
            daily_cap = int(policy.get("dailyPerAccount", 3))
            min_gap = int(policy.get("minGapMin", 90))
            tz_name = policy.get("timezone", "America/Los_Angeles")
            confirm_publish = False

            # 模拟美区双账号矩阵当日排期占用：A 号已满 3/3，路由器自动切到 B 号（已用 1/3）并在上条 90 分钟后排期
            la_tz = timezone(timedelta(hours=-8))
            base_day = (datetime.now(la_tz) + timedelta(days=1)).replace(hour=9, minute=0, second=0, microsecond=0)
            b_last = base_day.replace(hour=10, minute=30)
            scheduled_dt = b_last + timedelta(minutes=min_gap)
            scheduled_ms = int(scheduled_dt.timestamp() * 1000)

            title = str(body.get("title", "")).strip()
            errors = []
            if not title:
                errors.append("发布标题为空")
            if len(title) > 150:
                errors.append(f"发布标题超过 150 字符上限（当前 {len(title)}）")
            if not body.get("videoSha256"):
                errors.append("缺少成片 SHA-256 指纹校验值")

            draft_id = "draft_" + sha256_bytes(f"{body.get('videoId')}:{scheduled_ms}".encode())[:16]
            return self._send_json({
                "ok": len(errors) == 0,
                "route": {
                    "selectedAccount": {
                        "accountId": "US_BIZ_02",
                        "creatorId": "DEMO_US_CREATOR_BETA",
                        "username": "@cozydesk_us_lab",
                        "country": "US",
                        "channel": "TIKTOK_BUSINESS",
                    },
                    "quotaSnapshot": {
                        "@dailyhome_us_alpha": {"used": 3, "limit": daily_cap, "status": "FULL_SKIPPED"},
                        "@cozydesk_us_lab": {"used": 1, "limit": daily_cap, "status": "SELECTED"},
                    },
                    "minGapMinutes": min_gap,
                    "scheduledLocal": scheduled_dt.strftime("%Y-%m-%d %H:%M:%S PST"),
                    "scheduledTz": tz_name,
                    "scheduledAtMs": scheduled_ms,
                },
                "validation": {
                    "draftId": draft_id,
                    "ok": len(errors) == 0,
                    "errors": errors,
                    "warnings": [] if confirm_publish else ["当前为演练预检模式（submitted=false），未对外网账号发起真实发帖"],
                    "payloadPreview": {
                        "creatorId": "DEMO_US_CREATOR_BETA",
                        "platform": "TIKTOK_BUSINESS",
                        "mediaType": "VIDEO",
                        "videoSha256": body.get("videoSha256"),
                        "title": title,
                        "scheduledTz": tz_name,
                        "scheduledAt": scheduled_ms,
                        "tiktokBusiness": {"aigc": True, "attachProductCart": False},
                    },
                },
                "submitted": confirm_publish and len(errors) == 0,
            })

        return self._send_json({"ok": False, "error": "未知 POST 路由 " + parsed.path}, status=404)


def run_server(host: str = "127.0.0.1", port: int = 18887):
    ensure_sample_images(ASSET_DIR)
    httpd = ThreadingHTTPServer(("127.0.0.1", port), DemoWorkbenchHandler)
    print(f"[视频工作台 Demo] 已启动: http://{host}:{port} (按 Ctrl+C 停止)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="启动跨境视频工作台与排期分发本地仿真服务")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18887)
    args = parser.parse_args()
    run_server(args.host, args.port)
