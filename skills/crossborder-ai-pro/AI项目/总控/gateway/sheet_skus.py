"""Preview or append prepared SKU names and images to the direct-mail calculator."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone

from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".sync-cache"
RECEIPTS = CACHE / "sheet-receipts.json"
BOOK = os.environ.get("CB_BOOK","")
TAB = os.environ.get("CB_TAB","")
CLI = os.environ.get("CB_LARK_CLI") or shutil.which("lark-cli") or "lark-cli"
TARGET = ["--spreadsheet-token", BOOK, "--sheet-id", TAB]
UNVERIFIED = "采购价未核对"
# Display values of preset constants in blank product rows. Every other literal
# belongs to the user, including shipping channel, weight, dimensions and cost.
# 使用前按自己的模板表头核对预置值。
DEFAULTS = {"D": "不包邮", "O": "¥0.00", "P": "¥0.00", "S": "$0.00"}


def lark(*args, payload=None):
    result = subprocess.run([CLI, *args, "--as", "user"], cwd=ROOT,
                            input=json.dumps(payload, ensure_ascii=False) if payload is not None else None,
                            capture_output=True, text=True, encoding="utf-8", timeout=150)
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
    include = "value,formula" if last_col == "B" else "value,formula,comment,data_validation"
    data = lark("sheets", "+cells-get", *TARGET, "--range", requested,
                "--include", include, "--max-chars", "5000000")
    portion = data["ranges"][0]
    if data["has_more"] or portion.get("truncated") or portion["actual_range"] != requested:
        raise RuntimeError(f"飞书未完整返回 {requested}")
    rows = {int(n): dict(zip(portion["col_indices"], cells, strict=True))
            for n, cells in zip(portion["row_indices"], portion["cells"], strict=True)}
    if set(rows) != set(range(start, end + 1)):
        raise RuntimeError(f"飞书返回的行号与请求范围不符 {requested}")
    return rows


def occupied(cell):
    return any(cell.get(k) not in (None, "", []) for k in
               ("value", "formula", "rich_text", "note", "multiple_values", "comment"))


ERRORS = {"#VALUE!", "#REF!", "#NAME?", "#DIV/0!", "#N/A", "#NUM!", "#NULL!", "#SPILL!", "#CALC!"}


def is_error(value):
    return isinstance(value, str) and value.strip() in ERRORS


def blank_template(row):
    for col, cell in row.items():
        if not occupied(cell):
            continue
        if col in ("A", "B") or cell.get("note") or cell.get("comment") or cell.get("rich_text"):
            return False
        if cell.get("formula") and col not in ("E", "J"):
            continue
        if col not in DEFAULTS or cell.get("value") != DEFAULTS[col]:
            return False
    return True


def image_tokens(cell):
    return {run["image_token"] for run in cell.get("rich_text", [])
            if run.get("type") == "embed-image" and run.get("image_token")}


def persist(receipts):
    tmp = RECEIPTS.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as file:
        json.dump(receipts, file, ensure_ascii=False, indent=2)
        file.flush()
        os.fsync(file.fileno())
    os.replace(tmp, RECEIPTS)


def excluded_rows(info):
    blocked = set()
    for merge in info.get("merged_cells", []):
        match = re.fullmatch(r"([A-Z]+)(\d+):([A-Z]+)(\d+)", merge["range"])
        if not match:
            raise ValueError(f"未知的合并范围 {merge['range']}")
        if len(match[1]) == 1 and match[1] <= "E":
            blocked.update(range(int(match[2]), int(match[4]) + 1))
    for hidden in info.get("hidden_rows", []):
        pair = str(hidden.get("rows") if isinstance(hidden, dict) else hidden).split(":")
        blocked.update(range(int(pair[0]), int(pair[-1]) + 1))
    return blocked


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
    # The raw API may preserve the OpenAPI envelope inside the CLI envelope.
    if "data" in response:
        response = response["data"]
    return response["file_token"]


def status_snapshot(row):
    return {column: row[column] for column in ("A", "B", "E", "J")}


def check_cost_dropdown(cell, index):
    rule = cell.get("data_validation") or {}
    if rule.get("type") != "list" or rule.get("multiple") or rule.get("items") != [UNVERIFIED, "已核对"]:
        raise ValueError(f"E{index} 未覆盖采购价单选规则")


def mark_cost(key, rec, index, apply):
    if not 2 <= index <= 785:
        raise ValueError("状态写入超出商品录入区")
    row = read_cells(index, index, "J")[index]
    if row["A"].get("value") != rec["name"] or rec["imageToken"] not in image_tokens(row["B"]):
        raise RuntimeError(f"SKU {key} 第 {index} 行身份变化")
    before = status_snapshot(row)
    evidence = {"key": key, "row": index, "before": before}
    if occupied(row["E"]) or occupied(row["J"]):
        return {**evidence, "action": "preserved", "after": before}
    if not apply:
        return {**evidence, "action": "preview"}
    check_cost_dropdown(row["E"], index)
    lark("sheets", "+cells-set", *TARGET, "--writes", "-", "--allow-overwrite=false",
         payload=[{"range": f"E{index}:E{index}", "cells": [[{"value": UNVERIFIED}]]}])
    after = status_snapshot(read_cells(index, index, "J")[index])
    if after != {**before, "E": {**before["E"], "value": UNVERIFIED}}:
        raise RuntimeError(f"SKU {key} 第 {index} 行 E 写后 A/B/E/J 回读不符")
    return {**evidence, "action": "written", "after": after}


def sync(prepared, receipts, apply, unchecked=(), status_sources=None):
    info = lark("sheets", "+sheet-info", *TARGET, "--include", "merges,hidden_rows")
    if info["sheet_id"] != TAB or info["sheet_name"] != "美国直邮计算表2":
        raise ValueError("目标工作表与预期不符")
    header = read_cells(1, 1, "J")[1]
    if (header["E"].get("value"), header["J"].get("value")) != ("价格已核对", "采购成本(¥)"):
        raise ValueError("E 或 J 表头变化")
    area = re.fullmatch(r"A1:([A-Z]+)(\d+)", info["range"])
    last_col, last_row = area[1], int(area[2])
    pairs = read_cells(1, last_row, "B")
    if [pairs[1][c].get("value") for c in ("A", "B")] != ["产品名", "产品图片"]:
        raise ValueError("工作表的 A、B 列表头已变化")
    boundaries = [i for i, r in pairs.items() if r["A"].get("value") == "京东渠道"]
    if not boundaries:
        raise RuntimeError("未找到商品区与运费参数区的分界")
    end = min(785, min(boundaries) - 1)
    existing = {}
    for i in range(2, end + 1):
        name = pairs[i]["A"].get("value")
        if name:
            existing.setdefault(name, []).append(i)
    excluded = excluded_rows(info)
    taken = set(excluded)
    for i in range(1, end + 1):
        # A/B 只要有任何内容就占位，但 #VALUE! 之类错误串是公式下溢，不算占位
        # 空模板的公式可能返回错误，
        # 被当成已占用会把游标整段跳过空行区，直接落到运费参数区后面
        if any(occupied(pairs[i][c]) and not is_error(pairs[i][c].get("value")) for c in ("A", "B")):
            taken.add(i)
    cursor = max(i for i in taken if i <= end) + 1
    grid = {}
    plans, conflicts, skipped = [], [], 0
    seen = set()
    for entry in prepared["rows"]:
        key, name = entry["key"], entry["name"].strip()
        if not key or not name or key in seen:
            raise ValueError("SKU 键或显示名称为空，或同一批内有重复键")
        seen.add(key)
        old = receipts["records"].get(key)
        if old and old.get("verified"):
            skipped += 1
            continue
        if old:
            name = old["name"]
            matches = [i for i in existing.get(name, [])
                       if old["imageToken"] in image_tokens(pairs[i]["B"])]
            if len(matches) == 1:
                if apply:
                    old.update(row=matches[0], verified=True)
                    persist(receipts)
                skipped += 1
                continue
            previous = pairs.get(old.get("row"), {})
            if matches or any(occupied(c) for c in previous.values()) or existing.get(name):
                conflicts.append({"key": key, "name": name, "reason": "原写入回执不明确，先核原行"})
                continue
        collisions = [i for i in existing.get(name, [])
                      if not any(rec.get("verified") and rec["row"] == i and rec["name"] == name
                                 and rec["imageToken"] in image_tokens(pairs[i]["B"])
                                 for rec in receipts["records"].values())]
        if collisions:
            conflicts.append({"key": key, "name": name, "rows": collisions})
            continue
        path, digest = image_info(entry)
        if old and digest != old["sha256"]:
            raise RuntimeError(f"上次写入结果待核对，图片已变化 {key}")
        while cursor <= end:
            # 缓存不能复用：本批前面的写入会让后续行的模板常量变成真实值，
            # 必须每次只读当前这一行再判定。
            grid = read_cells(cursor, cursor, last_col)
            if cursor not in taken and blank_template(grid[cursor]):
                check_cost_dropdown(grid[cursor]["E"], cursor)
                break
            cursor += 1
        if cursor > end:
            raise RuntimeError(f"商品区模板容量不足，待写 {len(prepared['rows'])-skipped-len(conflicts)}，仅已定位 {len(plans)} 个空行")
        plans.append((key, name, cursor, path, digest))
        cursor += 1
    result = {"mode": "apply" if apply else "preview", "skipped": skipped, "conflicts": conflicts,
              "rows": [p[2] for p in plans], "verified": 0}
    for start in range(0, len(plans) if apply else 0, 75):
        group = plans[start:start + 75]
        writes = []
        # Store all intended names, rows and actual upload tokens before submitting.
        for key, name, index, path, digest in group:
            token = receipts["images"].get(digest)
            if not token:
                token = upload_image(path)
                receipts["images"][digest] = token
                persist(receipts)
            receipts["records"][key] = {"name": name, "row": index, "imageToken": token,
                                        "sha256": digest, "verified": False, "costStatusPending": True}
            with Image.open(path) as source_image:
                width, height = source_image.size
            image = {"type": "embed-image", "text": "", "image_token": token, "image_name": path.name,
                     "image_width": width, "image_height": height}
            writes.append({"range": f"A{index}:B{index}", "cells": [[{"value": name}, {"rich_text": [image]}]]})
        persist(receipts)
        lark("sheets", "+cells-set", *TARGET, "--writes", "-", "--allow-overwrite=false", payload=writes)
        checked = read_cells(group[0][2], group[-1][2], "B")
        for key, name, index, _, _ in group:
            row = checked[index]
            rec = receipts["records"][key]
            if row["A"].get("value") != name or rec["imageToken"] not in image_tokens(row["B"]):
                raise RuntimeError(f"第 {index} 行名称或图片回读未通过，保留回执，重跑时核对")
            rec["verified"] = True
            result["verified"] += 1
        persist(receipts)
    result["costStatus"] = []
    for key, rec in receipts["records"].items():
        if status_sources is not None and key.partition(":")[0] not in status_sources:
            continue
        if not rec.get("verified") or not (rec.get("costStatusPending") or key in unchecked):
            continue
        # A row can move after sorting or insertion. Match the name AND the original embedded image.
        candidates = [i for i in existing.get(rec["name"], [])
                      if rec["imageToken"] in image_tokens(pairs[i]["B"])]
        if key in {p[0] for p in plans} and apply:
            candidates = [rec["row"]]
        if len(candidates) != 1 or candidates[0] in excluded:
            conflicts.append({"key": key, "reason": "E 状态写入前 SKU 行未唯一匹配或当前受保护"})
            continue
        try:
            evidence = mark_cost(key, rec, candidates[0], apply)
        except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as exc:
            conflicts.append({"key": key, "row": candidates[0], "reason": str(exc)})
            continue
        result["costStatus"].append(evidence)
        if apply:
            rec.update(row=candidates[0], costStatusPending=False, costStatusEvidence={
                **evidence, "checkedAt": datetime.now(timezone.utc).isoformat()})
            persist(receipts)
    return result


def main():
    import msvcrt
    from contextlib import ExitStack
    import style_guard
    import us_listing as listing
    from buyer_prices import Buyer
    from collect_skus import UIClient
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--prepared", type=Path, default=CACHE / "prepared.json")
    parser.add_argument("--unchecked-key", action="append", default=[],
                        help="经本批证据确认采购价未核对的旧自动行，传完整 SKU 键")
    args = parser.parse_args()
    prepared = json.loads(args.prepared.read_text(encoding="utf-8-sig"))
    with ExitStack() as stack:
        if args.apply:
            stack.enter_context(style_guard.shop_lock())
        lock=stack.enter_context((CACHE / "sheet.lock").open("a+b"))
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        receipts = (json.loads(RECEIPTS.read_text(encoding="utf-8")) if RECEIPTS.exists()
                    else {"spreadsheet": BOOK, "sheet": TAB, "records": {}, "images": {}})
        if receipts["spreadsheet"] != BOOK or receipts["sheet"] != TAB:
            raise ValueError("本地回执对应的飞书工作表不符")
        allowed=None
        held={}
        if args.apply:
            ui,api=UIClient(timeout=25),listing.Official()
            stack.callback(ui.close)
            stack.callback(api.client.close)
            guard=style_guard.Guard(ui,api,Buyer())
            keys=set(args.unchecked_key) | {entry["key"] for entry in prepared["rows"]}
            keys.update(key for key,r in receipts["records"].items() if r.get("costStatusPending"))
            allowed=set()
            for source in sorted({key.partition(":")[0] for key in keys}):
                if not re.fullmatch(r"[0-9]{19}",source):
                    raise ValueError("新增行缺少可核对的来源商品号")
                try:
                    guard.require(source,"sheet")
                    allowed.add(source)
                except style_guard.StyleHold:
                    held[source]=guard.results[source]
            prepared={**prepared,"rows":[e for e in prepared["rows"] if e["key"].partition(":")[0] in allowed]}
        result=sync(prepared, receipts, args.apply, set(args.unchecked_key), status_sources=allowed)
        print(json.dumps({**result,"styleHeld":held}, ensure_ascii=False))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        main()
    except (RuntimeError, ValueError, OSError, KeyError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
