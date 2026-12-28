"""Mirror prepared SKU names and images into the EU direct-mail profit sheet.

Each SKU becomes one row block (法国/德国/意大利/西班牙). Rows are only
inserted; columns outside A/B (cost, weight, price, margins) stay blank for the
user to fill in, because no SKU price data exists in the pipeline.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".sync-cache"
RECEIPTS = CACHE / "eu-sheet-receipts.json"
US_RECEIPTS = CACHE / "sheet-receipts.json"
TARGET_SHEET = CACHE / "eu-targets.json"
BOOK = os.environ.get("CB_EU_BOOK", "")
TAB = os.environ.get("CB_EU_TAB", "")
COUNTRIES = ["法国", "德国", "意大利", "西班牙"]
CLI = os.environ.get("CB_LARK_CLI") or shutil.which("lark-cli") or "lark-cli"
TARGET = ["--spreadsheet-token", BOOK, "--sheet-id", TAB]


def lark(*args, payload=None, retries=3):
    if not BOOK or not TAB: raise RuntimeError("未指定自己的欧盟飞书表和工作表。")
    last = None
    for attempt in range(retries):
        try:
            return _lark(*args, payload=payload)
        except RuntimeError as exc:
            # 飞书批量写偶发 "cs recommited, rev is N"（版本号撞车），重试同一请求即可
            if "recommited" not in str(exc) and "rev is" not in str(exc):
                raise
            last = exc
            time.sleep(1.5 * (attempt + 1))
    raise last


def _lark(*args, payload=None):
    result = subprocess.run([CLI, *args, "--as", "user"], cwd=ROOT,
                            input=json.dumps(payload, ensure_ascii=False) if payload is not None else None,
                            capture_output=True, text=True, encoding="utf-8", timeout=180)
    output = result.stdout.strip() or result.stderr.strip()
    try:
        reply = json.loads(output)
    except ValueError as exc:
        raise RuntimeError("飞书 CLI 返回格式异常，退出码 " + str(result.returncode)) from exc
    if result.returncode or reply.get("ok") is False:
        err = reply.get("error", reply)
        raise RuntimeError(f"{err.get('type', 'feishu')} {err.get('code', '')}: {err.get('message', err.get('msg', '飞书错误'))}")
    if "code" in reply and reply["code"] != 0:
        raise RuntimeError(f"飞书错误 {reply['code']}: {reply.get('msg')}")
    return reply["data"]


def read_cells(start, end, last_col):
    requested = f"A{start}:{last_col}{end}"
    data = lark("sheets", "+cells-get", *TARGET, "--range", requested,
                "--include", "value,formula", "--max-chars", "5000000")
    portion = data["ranges"][0]
    if data.get("has_more") or portion.get("truncated") or portion["actual_range"] != requested:
        raise RuntimeError(f"飞书未完整返回 {requested}")
    rows = {int(n): dict(zip(portion["col_indices"], cells, strict=True))
            for n, cells in zip(portion["row_indices"], portion["cells"], strict=True)}
    if set(rows) != set(range(start, end + 1)):
        raise RuntimeError(f"飞书返回的行号与请求范围不符 {requested}")
    return rows


def text(cell):
    value = cell.get("value")
    if value in (None, "", []):
        return ""
    return str(value).strip()


def image_tokens(cell):
    return {run["image_token"] for run in cell.get("rich_text", [])
            if run.get("type") == "embed-image" and run.get("image_token")}


def load_receipts():
    if RECEIPTS.exists():
        data = json.loads(RECEIPTS.read_text(encoding="utf-8"))
        if data.get("spreadsheet") != BOOK or data.get("sheet") != TAB:
            raise ValueError("欧盟表回执与目标工作表不符")
        return data
    # 首次运行：继承美国表的图片凭证缓存，避免重复上传同一张图
    images = json.loads(US_RECEIPTS.read_text(encoding="utf-8")).get("images", {})
    return {"spreadsheet": BOOK, "sheet": TAB, "records": {}, "images": images}


def persist(receipts):
    tmp = RECEIPTS.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as file:
        json.dump(receipts, file, ensure_ascii=False, indent=2)
        file.flush()
        os.fsync(file.fileno())
    os.replace(tmp, RECEIPTS)


def image_info(entry):
    path = (ROOT / entry["imagePath"]).resolve()
    if not path.is_relative_to((CACHE / "images").resolve()) or path.suffix.lower() not in (".png", ".jpg", ".jpeg"):
        raise ValueError(f"图片路径不匹配 {entry['key']}")
    with path.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    return path, digest


def upload_image(path):
    data = {"file_name": path.name, "parent_type": "sheet_image",
            "parent_node": BOOK, "size": path.stat().st_size}
    response = lark("api", "POST", "/open-apis/drive/v1/medias/upload_all",
                    "--file", "file=" + path.relative_to(ROOT).as_posix(), "--data", "-", payload=data)
    if "data" in response:
        response = response["data"]
    return response["file_token"]


def mirror_index(rows):
    """Map 商品名称 -> list of first-row numbers inside existing row blocks."""
    blocks = {}
    for n in sorted(rows):
        name = text(rows[n]["A"])
        if name:
            blocks.setdefault(name, []).append(n)
    return {name: min(v) for name, v in blocks.items()}


def column_c_filled(rows, start, count):
    return any(text(rows[start + i].get("C", {})) for i in range(count))


def recover_orphans(receipts, rows):
    """收尾上次崩溃留下的块：按名称定位、数据齐全就标记 verified，否则清空重写。"""
    remaining = []
    for key, rec in receipts["records"].items():
        if rec.get("verified"):
            continue
        found = [n for n in rows
                 if text(rows[n].get("A", {})) == rec["name"]
                 and rec["imageToken"] in image_tokens(rows[n].get("B", {}))]
        if len(found) == 1:
            start = found[0]
            names = [text(rows.get(start + i, {}).get("D", {})) for i in range(len(COUNTRIES))]
            if names == COUNTRIES:
                rec.update(row=start, verified=True)
                persist(receipts)
                continue
        remaining.append((key, rec))
    return remaining


def clear_stale(receipts, rows):
    """清掉上次动表中途失败留下的半成品块（有 A/B 但 D 列国家不齐）。"""
    cleared = []
    for key, rec in list(receipts["records"].items()):
        if rec.get("verified"):
            continue
        hits = [n for n in rows if text(rows[n].get("A", {})) == rec["name"]]
        for start in hits:
            names = [text(rows.get(start + i, {}).get("D", {})) for i in range(len(COUNTRIES))]
            if names == COUNTRIES:
                continue
            # 半成品：清 A/B 与 D，让这一块变回空行
            for start_row in range(start, start + len(COUNTRIES)):
                lark("sheets", "+cells-set", *TARGET, "--range", f"A{start_row}:B{start_row}",
                     "--cells", json.dumps([[{"value": ""}, {"value": ""}]], ensure_ascii=False))
                lark("sheets", "+cells-set", *TARGET, "--range", f"D{start_row}",
                     "--cells", json.dumps([[{"value": ""}]], ensure_ascii=False))
            cleared.append(start)
            break
        receipts["records"].pop(key)
    persist(receipts)
    return cleared


def sync(prepared, receipts, apply):
    info = lark("sheets", "+sheet-info", *TARGET, "--include", "merges,hidden_rows")
    if info["sheet_id"] != TAB or info["sheet_name"] != "欧盟直邮利润表":
        raise ValueError("目标工作表与预期不符")
    hidden = set()
    for item in info.get("hidden_rows", []):
        pair = str(item.get("rows") if isinstance(item, dict) else item).split(":")
        hidden.update(range(int(pair[0]), int(pair[-1]) + 1))
    total = int(re.fullmatch(r"A1:[A-Z]+(\d+)", info["range"])[1])
    # A/B 的合并区在插入滚动后就不再对应行号，必须先解开再按块重建，否则会写进合并区。
    spans = []
    for merge in info.get("merged_cells", []):
        span = re.fullmatch(r"([A-Z]+)(\d+):([A-Z]+)(\d+)", merge["range"])
        if span[1] in ("A", "B") and span[1] == span[3]:
            spans.append((span[1], int(span[2]), int(span[4])))

    # 商品区 = A 列最后一块数据之后的下一个空行往上推；用 A/B 内容判断边界
    scan_end = min(total, 4000)
    rows = read_cells(1, scan_end, "B")
    if [text(rows[1][c]) for c in ("A", "B")] != ["商品名称", "产品图片"]:
        raise ValueError("A、B 列表头已变化")
    filled = [n for n in range(2, scan_end + 1)
              if (text(rows[n].get("A", {})) or text(rows[n].get("B", {}))) and n not in hidden]
    if not filled:
        raise RuntimeError("商品区为空，无法定位插入位置")
    last = max(filled)
    if last + 1 <= scan_end and any(text(rows[last + 1].get(c, {})) for c in "CDEFGHI"):
        raise RuntimeError(f"第 {last + 1} 行 A/B 为空但 C–I 有数据，商品区边界不明，停止插入")

    existing = mirror_index(rows)
    plans, skipped, conflicts = [], 0, []
    seen = set()
    redo = {key for key, _ in recover_orphans(receipts, rows)} if apply else set()
    for entry in prepared["rows"]:
        key, name = entry["key"], entry["name"].strip()
        if not key or not name or key in seen:
            raise ValueError("SKU 键或显示名称为空，或同一批内有重复键")
        seen.add(key)
        old = receipts["records"].get(key)
        if old and old.get("verified"):
            skipped += 1
            continue
        if name in existing and key not in redo:
            conflicts.append({"key": key, "name": name, "row": existing[name]})
            continue
        path, digest = image_info(entry)
        plans.append({"key": key, "name": name, "path": path, "digest": digest})
    result = {"mode": "apply" if apply else "preview", "skipped": skipped, "conflicts": conflicts,
              "plans": [{"key": p["key"], "name": p["name"]} for p in plans],
              "insert_at": last + 1, "unmerged": len(spans), "written": [], "verified": 0}
    if not apply or not plans:
        return result

    if redo:
        result["cleared"] = clear_stale(receipts, rows)
    for column, first, last_row in spans:
        lark("sheets", "+cells-unmerge", *TARGET, "--range", f"{column}{first}:{column}{last_row}")
    if spans:
        lark("sheets", "+cells-merge", *TARGET, "--range", f"A92:A95")
        lark("sheets", "+cells-merge", *TARGET, "--range", f"B92:B95")
        lark("sheets", "+cells-merge", *TARGET, "--range", f"A96:A103")
        lark("sheets", "+cells-merge", *TARGET, "--range", f"B96:B103")

    position = last + 1
    for index, plan in enumerate(plans):
        name, path, digest = plan["name"], plan["path"], plan["digest"]
        token = receipts["images"].get(digest)
        if not token:
            token = upload_image(path)
            receipts["images"][digest] = token
            persist(receipts)
        # 先落回执再动表：插入后崩溃也能按名称找到已插入的块
        receipts["records"][plan["key"]] = {"name": name, "row": position, "imageToken": token,
                                            "sha256": digest, "verified": False}
        persist(receipts)
        # 第一块之前先把 A/B 合并区全部解开（含上次崩溃留下的错位合并），插入后统一重建
        if index == 0 and spans:
            for col, start, end in spans:
                lark("sheets", "+cells-unmerge", *TARGET, "--range", f"{col}{start}:{col}{end}")
            spans = []
        lark("sheets", "+dim-insert", *TARGET, "--position", str(position),
             "--count", str(len(COUNTRIES)), "--inherit-style", "after")
        with Image.open(path) as source_image:
            width, height = source_image.size
        image = {"type": "embed-image", "text": "", "image_token": token, "image_name": path.name,
                 "image_width": width, "image_height": height}
        writes = []
        for offset, country in enumerate(COUNTRIES):
            row = position + offset
            writes.append({"range": f"A{row}:B{row}",
                           "cells": [[{"value": name if offset == 0 else ""},
                                      {"rich_text": [image] if offset == 0 else []}]]})
            writes.append({"range": f"D{row}", "cells": [[{"value": country}]]})
        lark("sheets", "+cells-set", *TARGET, "--writes", "-", "--allow-overwrite", payload=writes)
        end = position + len(COUNTRIES) - 1
        checked = read_cells(position, end, "D")
        rec = receipts["records"][plan["key"]]
        ok = (text(checked[position]["A"]) == name
              and token in image_tokens(checked[position]["B"])
              and [text(checked[position + i]["D"]) for i in range(len(COUNTRIES))] == COUNTRIES)
        if not ok:
            raise RuntimeError(f"第 {position}–{end} 行回读未通过，保留回执待核对")
        rec["verified"] = True
        persist(receipts)
        result["written"].append({"name": name, "row": position, "end": end})
        result["verified"] += 1
        position = end + 1
        # 后续块插入点落在当前块下方，先把本块 A/B 合并掉；合并失败不回滚已写数据，
        # 收尾统一重建（同一 rev 内连续 merge 会被服务端以 "cs recommited" 拒绝）
        try:
            lark("sheets", "+cells-merge", *TARGET, "--range", f"A{position}:A{end}")
            lark("sheets", "+cells-merge", *TARGET, "--range", f"B{position}:B{end}")
        except RuntimeError:
            result.setdefault("unmerged_blocks", []).append(position)
    return result


def main():
    import msvcrt
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--prepared", type=Path, default=CACHE / "prepared.json",
                        help="source SKU snapshot; the collector overwrites prepared.json, closed batches are archived")
    parser.add_argument("--targets", type=Path, default=TARGET_SHEET,
                        help="JSON list of SKU keys to mirror; default reads .sync-cache/eu-targets.json")
    args = parser.parse_args()
    prepared = json.loads(args.prepared.read_text(encoding="utf-8-sig"))
    if args.targets.exists():
        wanted = set(json.loads(args.targets.read_text(encoding="utf-8")))
        prepared = {**prepared, "rows": [r for r in prepared["rows"] if r["key"] in wanted]}
    with (CACHE / "sheet.lock").open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        receipts = load_receipts()
        print(json.dumps(sync(prepared, receipts, args.apply), ensure_ascii=False))
        persist(receipts)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        main()
    except (RuntimeError, ValueError, OSError, KeyError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
