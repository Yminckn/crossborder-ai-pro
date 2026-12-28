#!/usr/bin/env python3
"""灵途发布 CLI：把本机 output/ 里的成片排到灵途账号上。

默认全部只读或只校验，真发必须 --yes。

    python scripts/publish_cli.py list
    python scripts/publish_cli.py accounts
    python scripts/publish_cli.py products --id ACCOUNT_ID
    python scripts/publish_cli.py plan plan.json
    python scripts/publish_cli.py go   plan.json --yes

计划文件格式：
{
  "scheduledTz": "America/Los_Angeles",
  "items": [
    {"video": "video_xxx", "accountId": "ACCOUNT_ID", "productId": "PRODUCT_ID",
     "title": "标题", "at": "YYYY-MM-DD 09:00", "source": "SHOP", "channel": "shop"}
  ]
}

服务端约束（publisher.ts）：提前量 ≥ 10 分钟，最远 14 天，confirm 必须为 true。
"""

import argparse
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import os
BASE = "http://127.0.0.1:" + str(int(os.environ.get("CB_VIDEO_PORT", "8787")))
MIN_LEAD = timedelta(minutes=10)
HORIZON = timedelta(days=14)


def get(path, params=None):
    url = BASE + path + ("?" + urllib.parse.urlencode(params) if params else "")
    try:
        with urllib.request.urlopen(url, timeout=40) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")[:300]
        raise SystemExit(f"HTTP {e.code} {path}\n{body}")
    except Exception as e:
        raise SystemExit(f"连不上本机服务 {BASE}：{type(e).__name__}: {e}\n请执行「启动工作台.cmd start video」并检查服务状态")


def post(path, payload):
    req = urllib.request.Request(
        BASE + path, data=json.dumps(payload).encode(), method="POST",
        headers={"content-type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            return r.status, json.loads(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8", "replace") or "{}")
    except Exception as e:
        return -1, {"error": f"{type(e).__name__}: {e}"}


def cmd_list(_):
    d = get("/api/pub/videos")
    fs = d.get("files") or []
    free = [f for f in fs if not f.get("published")]
    print(f"成片 {len(fs)} 条，未发布 {len(free)} 条\n")
    for f in free[:40]:
        print(f"  {f['id']}  {f['bytes']/1048576:6.1f}MB  {f.get('label','')}")
    if len(free) > 40:
        print(f"  …另有 {len(free)-40} 条")


def cmd_accounts(args):
    ch = getattr(args, "channel", "shop")
    d = get("/api/pub/accounts", {"channel": "business"} if ch == "business" else None)
    lst = (d.get("data") or {}).get("list") or []
    print(f"可用账号 {len(lst)} 个（渠道 {ch}）\n")
    for a in lst:
        print(f"  id={a.get('id')}  {a.get('username')}  region={a.get('selectionRegion')}")


def cmd_products(args):
    d = get("/api/pub/products", {"id": args.id, "pageSize": 20,
                                  **({"source": "showcase"} if args.showcase else {})})
    ps = (d.get("data") or {}).get("products") or []
    print(f"账号 {args.id} 的商品 {len(ps)} 个\n")
    for p in ps:
        price = (p.get("price") or {}).get("amount")
        print(f"  {p.get('id')}  {str(p.get('title'))[:70]}  ${price}")


def load_plan(path):
    p = Path(path)
    if not p.exists():
        raise SystemExit(f"计划文件不存在：{p}")
    data = json.loads(p.read_text(encoding="utf-8"))
    items = data.get("items") or []
    if not items:
        raise SystemExit("计划里没有 items")
    return data


def validate(data):
    tz_name = data.get("scheduledTz") or "America/Los_Angeles"
    try:
        tz = ZoneInfo(tz_name)
    except Exception:
        raise SystemExit(f"时区不认识：{tz_name}")

    videos = {f["id"]: f for f in (get("/api/pub/videos").get("files") or [])}
    def acct_map(ch):
        q = {"channel": "business"} if ch == "business" else None
        return {str(a.get("id")): a for a in ((get("/api/pub/accounts", q).get("data") or {}).get("list") or [])}
    accts_by_ch = {"shop": acct_map("shop"), "business": acct_map("business")}
    now = datetime.now(tz)
    rows, errs = [], []

    for i, it in enumerate(data["items"], 1):
        vid = it.get("video", "")
        ch = it.get("channel", "shop")
        aid = str(it.get("accountId", ""))
        pid = str(it.get("productId", ""))
        title = (it.get("title") or "").strip()
        at_raw = it.get("at", "")

        err, warn = [], []
        v = videos.get(vid)
        if not v:
            err.append(f"视频不存在 {vid[:24]}")
        elif v.get("published"):
            warn.append("这条已有发布记录（要发到别的账号请忽略此提示）")
        accts = accts_by_ch.get(ch) or {}
        if aid not in accts:
            err.append(f"账号 {aid} 不在 {ch} 渠道的可用列表（该渠道现有 {len(accts)} 个）")
        if not pid:
            err.append("缺 productId")
        if not title:
            err.append("缺标题")
        try:
            at = datetime.strptime(at_raw, "%Y-%m-%d %H:%M").replace(tzinfo=tz)
            if at < now + MIN_LEAD:
                err.append(f"时间太近，至少要提前 {int(MIN_LEAD.total_seconds()//60)} 分钟")
            if at > now + HORIZON:
                err.append(f"超过 {HORIZON.days} 天窗口")
        except Exception:
            err.append(f"时间格式应为 YYYY-MM-DD HH:MM（收到 {at_raw!r}）")
            at = None

        rows.append({"i": i, "it": it, "at": at, "err": err, "warn": warn, "v": v})
        if err:
            errs.append(i)

    print(f"计划 {len(rows)} 条，时区 {tz_name}，现在 {now:%Y-%m-%d %H:%M}\n")
    for r in rows:
        it = r["it"]
        mark = "OK  " if not r["err"] else "拒  "
        when = f"{r['at']:%Y-%m-%d %H:%M}" if r["at"] else "—"
        size = f"{r['v']['bytes']/1048576:.1f}MB" if r["v"] else "—"
        print(f"  [{mark}] {r['i']}. {it.get('video','')[:26]} {size:>8} → 账号{it.get('accountId')} @ {when}")
        print(f"        标题：{str(it.get('title'))[:60]}")
        for e in r["err"]:
            print(f"        ! {e}")
        for w in r.get("warn") or []:
            print(f"        · {w}")
    return rows, errs, tz_name


def cmd_plan(args):
    rows, errs, _ = validate(load_plan(args.plan))
    if errs:
        print(f"\n{len(errs)} 条不合格，先改计划。")
        return 1
    print("\n全部合格。加 go 并带 --yes 才会真发。")
    return 0


def cmd_go(args):
    data = load_plan(args.plan)
    rows, errs, tz_name = validate(data)
    if errs:
        print(f"\n{len(errs)} 条不合格，已中止，什么都没发。")
        return 1
    if not args.yes:
        print("\n没有 --yes，什么都没发。")
        return 0

    print("\n开始逐条发布（每条独立，失败不影响后面的）…\n")
    ok = bad = 0
    for r in rows:
        it = r["it"]
        draft = {
            "videoId": it["video"],
            "accountId": str(it["accountId"]),
            "creatorId": (it.get("creatorId") or ""),
            "username": it.get("username", ""),
            "scheduledAt": int(r["at"].timestamp() * 1000),
            "scheduledTz": tz_name,
            "title": it["title"],
            "product": {"productId": str(it["productId"]), "title": it.get("productTitle", ""),
                        "source": it.get("source", "SHOP")},
            "isAiGenerated": it.get("isAiGenerated", True),
            "channel": it.get("channel", "shop"),
            "id": it.get("draftId", ""),
        }
        code, resp = post("/api/pub/publish-one", {"confirm": True, "draft": draft})
        if 200 <= code < 300 and not (resp.get("error")):
            print(f"  成功 {r['i']}. {it['video'][:26]} → {r['at']:%m-%d %H:%M}")
            ok += 1
        else:
            msg = (resp.get("error") or {}).get("message") if isinstance(resp.get("error"), dict) else resp.get("error")
            print(f"  失败 {r['i']}. {it['video'][:26]} — HTTP {code} {msg}")
            bad += 1
    print(f"\n完成：成功 {ok}，失败 {bad}")
    return 0 if bad == 0 else 1


def main():
    ap = argparse.ArgumentParser(description="灵途发布 CLI")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list", help="未发布的成片").set_defaults(fn=cmd_list)
    pa = sub.add_parser("accounts", help="可用账号")
    pa.add_argument("--channel", choices=["shop", "business"], default="shop")
    pa.set_defaults(fn=cmd_accounts)
    p = sub.add_parser("products", help="某账号的商品")
    p.add_argument("--id", required=True)
    p.add_argument("--showcase", action="store_true")
    p.set_defaults(fn=cmd_products)
    p = sub.add_parser("plan", help="校验计划，不发")
    p.add_argument("plan")
    p.set_defaults(fn=cmd_plan)
    p = sub.add_parser("go", help="真的发布（需 --yes）")
    p.add_argument("plan")
    p.add_argument("--yes", action="store_true")
    p.set_defaults(fn=cmd_go)
    args = ap.parse_args()
    sys.exit(args.fn(args) or 0)


if __name__ == "__main__":
    main()
