"""Decide whether a US product style may enter collection, listing, and sheet writes."""

from contextlib import contextmanager
import base64
import html
import io
import msvcrt
from pathlib import Path
import re

from PIL import Image

import style_catalog as catalog
import us_listing as listing
from collect_skus import TIKTOK, query


VARIANT = re.compile(r"\b(colou?r|quantity|pack|size|pcs|pieces|count)\b|颜色|件数|尺寸", re.I)
LOGISTICS = re.compile(r"dangerous goods|batteries or cells|flammable liquid|aerosols|warning|tracking label", re.I)
MODEL = {"model", "model number", "manufacturer model number", "manufacturer part number", "型号", "货号"}
FILLER = set("this with from your that gift gifts pack pieces black white gray colour color christmas friday 2026 2027 sets product accessories small large single double new sale".split())


def norm(x):
    return " ".join(str(x or "").casefold().split())


def words(title):
    text=re.sub(r"^(?:(?:【[^】]*】|\[[^\]]*\])\s*)+","",norm(title)).strip()
    text=re.sub(r"^[\w&'-]+\s+official\b","",text)
    return {w for w in re.findall(r"[\w-]{4,}",text) if w not in FILLER and not w.isdigit()}


def attributes(p):
    return {norm(k):norm(v) for k,v in (p.get("attrs") or {}).items()
            if v and not VARIANT.search(k) and not LOGISTICS.search(k) and norm(v) not in {"none","n/a","other","unknown"}}


def model_id(attrs):
    return next((v for k,v in attrs.items() if k in MODEL and re.search(r"[a-z]",v) and re.search(r"\d",v)), "")


def pair(a, b):
    """Variants and seller SKUs never establish a new manufacturer model."""
    aa, bb = attributes(a), attributes(b)
    ma, mb = model_id(aa), model_id(bb)
    ba = norm(aa.get("brand") or a.get("brand"))
    bbname = norm(bb.get("brand") or b.get("brand"))
    same_brand = ba == bbname and ba not in ("","无品牌","unbranded","no brand")
    same_category = bool(a.get("category") and a["category"] == b.get("category"))
    overlap = sorted(k for k in aa.keys() & bb.keys() if k not in MODEL | {"brand","品牌"} and aa[k]==bb[k])
    wa, wb = words(a.get("title")), words(b.get("title"))
    share = len(wa & wb) / max(1,min(len(wa),len(wb)))
    exact = bool(a.get("pixels") and a["pixels"] == b.get("pixels"))
    have_images = bool(a.get("visual") and b.get("visual"))
    distance = (int(a["visual"],16)^int(b["visual"],16)).bit_count() if have_images else None
    similar = have_images and distance <= 7
    evidence = {"imageDistance":distance,"exactImage":exact,"sharedStructure":overlap,
                "models":[ma,mb],"categories":[a.get("category"),b.get("category")]}
    if same_brand and ma and ma == mb and have_images and (similar or overlap):
        return "same", "同品牌同一明确型号，规格结构或实图相符", evidence
    strong_structure=(len(overlap)>=3 and len(overlap)/max(1,len(aa.keys() | bb.keys()))>=.8)
    if same_category and exact and len(overlap)>=2 and (share>=.55 or same_brand or strong_structure) and not (ma and mb and ma!=mb):
        return "same", "同类目同一实图，多项结构与商品描述吻合", evidence
    if same_brand and ma and mb and ma!=mb and have_images and not similar:
        return "different", "厂商品牌相同，明确型号不同且实图不同", evidence
    if exact or similar:
        return "review", "主图相同或接近，现有型号和结构依据不足以确认同款", evidence
    branches_a,branches_b=a.get("breadcrumbs") or [], b.get("breadcrumbs") or []
    related_branch=(len(branches_a)>=2 and len(branches_b)>=2 and
                    list(map(norm,branches_a[:2]))==list(map(norm,branches_b[:2])))
    if same_category or (related_branch and (share>=.20 or len(overlap)>=2)) or (
            len(wa & wb)>=3 and share>=.42) or (len(overlap)>=2 and share>=.20):
        return "review", "商品用途或类目接近，需核实结构和具体型号；颜色、件数可能只是规格", evidence
    if not have_images or b.get("detailError") or not a.get("category") or not b.get("category"):
        return "review", "缺少可比较的实图、类目或历史详情", evidence
    return "different", "商品类目、实图及名称用途区分", evidence


@contextmanager
def shop_lock():
    catalog.ROOT.mkdir(parents=True,exist_ok=True)
    # One lock for this shop, including styles which currently have no stable manufacturer key.
    with (catalog.ROOT / ("shop-"+listing.SHOP+".lock")).open("a+b") as fp:
        fp.seek(0)
        msvcrt.locking(fp.fileno(),msvcrt.LK_NBLCK,1)
        yield


def signature(p):
    return catalog.digest({k:p.get(k) for k in ("id","title","category","attrs","brand","variants","pixels")})


def image_tag(p):
    if p.get("imagePath") and Path(p["imagePath"]).is_file():
        with Image.open(p["imagePath"]) as im:
            im.thumbnail((320,280))
            buf=io.BytesIO()
            im.convert("RGB").save(buf,"JPEG",quality=83)
        return '<img alt="商品实图" src="data:image/jpeg;base64,'+base64.b64encode(buf.getvalue()).decode()+'">'
    url = p.get("imageUrl") or ""
    if url.startswith("https://"):
        return '<img alt="原图尚未下载" src="'+html.escape(url,quote=True)+'">'
    return "<p>暂缺可读取的实图</p>"


def review_page(path, candidate, matches, reason):
    def card(p):
        title=html.escape(str(p.get("title") or "商品名称待核"))
        url="https://shop.tiktok.com/us/pdp/"+p["id"] if p["id"].isdigit() else p.get("url") or ""
        attrs=attributes(p)
        traits=" · ".join(f"{k} = {v}" for k,v in list(attrs.items())[:8])
        return (image_tag(p)+"<p>"+title+"</p><p>"+html.escape(str(p.get("status") or ""))+
                ' <a href="'+html.escape(url,quote=True)+'">'+html.escape(p["id"])+"</a></p><p>"+
                html.escape(traits or "未取得结构属性")+"<br>型号 "+html.escape(model_id(attrs) or "未提供")+"</p>")
    body=['<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>商品同款核对</title>',
          '<style>body{font:16px system-ui;max-width:1100px;margin:30px auto}article{display:grid;grid-template-columns:1fr 1fr;gap:24px;border-top:1px solid #888;padding:20px 0}img{max-width:90%;height:160px;object-fit:contain}p{overflow-wrap:anywhere}</style>',
          "<h1>商品同款核对</h1><p>"+html.escape(reason)+"</p>"]
    if not matches:
        body.extend(["<h2>候选商品</h2>",card(candidate)])
    for p,why in matches:
        body.extend(["<article><section><h2>候选商品</h2>",card(candidate),"</section><section><h2>对照商品</h2>",
                     card(p),"<p>"+html.escape(why)+"</p></section></article>"])
    path.write_text("".join(body)+"</html>",encoding="utf-8")


class StyleHold(ValueError):
    pass


class Guard:
    def __init__(self,ui,api,buyer):
        self.ui,self.api,self.buyer=ui,api,buyer
        self.profiles=None
        self.stats={}
        self.candidates={}
        self.results={}

    def candidate(self,source):
        state=listing.read_json(listing.STATE/(source+".json"),{})
        collected=listing.read_json(listing.STATE/"collection"/(source+".json"),{})
        detail=state.get("detailId") or collected.get("detailId")
        if detail:
            data=query(self.ui,TIKTOK+"getCollectItemInfo",{"detailId":detail})["shopCollectItemInfo"]
            if str(data.get("sourceItemId"))!=source:
                raise ValueError("采集箱商品与来源编号不符")
            p=catalog.from_draft(data)
        else:
            p=self.buyer.read(source,style_only=True)
        return catalog.photo({**p,"id":source,"url":"https://shop.tiktok.com/us/pdp/"+source})

    def assess(self,source,phase,fresh=False):
        root=catalog.ROOT
        abandoned=listing.read_json(root/"abandoned"/(source+".json"))
        if abandoned:
            result={"stage":"abandoned","reason":abandoned["reason"],"source":source}
            self.results[source]=result
            return result
        same=listing.read_json(root/"confirmed-same"/(source+".json"))
        if same:
            result={"stage":"same_style","id":same["matchedId"],"source":source,"reason":"使用者已确认同款",
                    "review":same["review"]}
            self.results[source]=result
            return result
        review_dir=root/"reviews"/source
        review_dir.mkdir(parents=True,exist_ok=True)
        p={"id":source,"title":"","url":"https://shop.tiktok.com/us/pdp/"+source}
        matches=[]
        try:
            if self.profiles is None or fresh:
                self.profiles,self.stats=catalog.catalog(self.ui,self.api)
            own=listing.read_json(listing.STATE/(source+".json"),{})
            reserved=listing.read_json(root/"reservations"/(source+".json"))
            direct=[v for v in self.profiles if source in v["sources"] or source==v["id"]]
            permitted_own=bool(reserved and own.get("submitIntent") and len(direct)==1 and source in direct[0]["sources"]
                               and (str(own["submitIntent"]["detailId"])==direct[0].get("detailId") or
                                    own.get("platformItemId")==direct[0]["id"]))
            if direct and not permitted_own:
                result={"source":source,"stage":"already_listed","reason":"本店原商品或发布记录明确关联此来源",
                        "ids":[v["id"] for v in direct]}
                result["existing"]=[{k:v.get(k) for k in ("id","title","sources","variants","category","imagePath","status")}
                                    for v in direct]
                self.results[source]=result
                return result
            if source not in self.candidates or fresh:
                self.candidates[source]=self.candidate(source)
            p=self.candidates[source]
            others=[v for v in self.profiles if not (permitted_own and v is direct[0])]
            owner_hold=listing.read_json(review_dir/"await-owner.json",{})
            others.extend(owner_hold.get("boxComparisons",[]))
            for sub in ("abandoned","reservations"):
                for path in (root/sub).glob("*.json"):
                    if path.stem==source:
                        continue
                    other=listing.read_json(path)
                    if not other.get("pixels") and sub=="abandoned":
                        other=catalog.photo(other)
                    others.append({**other,"id":other.get("platformItemId") or other.get("id") or path.stem,
                                   "status":"使用者已放弃" if sub=="abandoned" else "已保留原候选"})
            for other in others:
                kind,why,facts=pair(p,other)
                if kind=="same":
                    result={"source":source,"stage":"same_style","id":other["id"],"reason":why,
                            "candidate":p,"match":other,"evidence":facts}
                    self.results[source]=result
                    return result
                if kind=="review":
                    matches.append((other,why))
            # Multiple sources/reservations can refer to the same platform product.
            matches=list({v["id"]:(v,why) for v,why in matches}.values())
            incomplete=not p.get("pixels") or not p.get("title") or not attributes(p) or not p.get("variants")
            reason="候选资料缺少实图、规格或结构属性" if incomplete else "请核对候选与疑似同款的图和差别"
            ready = not incomplete and not matches
            if ready and (review_dir / "await-owner.json").is_file():
                ready = False
                reason = "本候选已交使用者核对，等待使用者对本次比对明确答复"
            token=catalog.digest([signature(p),sorted((v["id"],signature(v)) for v,_ in matches),reason])
            approved=listing.read_json(root/"confirmed-new"/(source+".json"),{})
            can_confirm=bool(p.get("pixels") and all(v.get("pixels") and not v.get("detailError") for v,_ in matches))
            if ready or (can_confirm and approved.get("review")==token):
                result={"source":source,"stage":"new_style","humanConfirmed":approved.get("review")==token,
                        "reason":"使用者已确认此批比对" if approved.get("review")==token
                        else "已与当前店铺历史、商品目录和本地保留款式核对","candidate":p}
                self.results[source]=result
                return result
        except Exception as exc:
            self.profiles=None
            reason="同款核验未完成："+str(exc)[:240]
            try:
                p=self.candidates.get(source) or self.candidate(source)
            except Exception:
                pass
            token=catalog.digest([source,reason,signature(p)])
            can_confirm=False
        result={"source":source,"stage":"style_review","reason":reason,"review":token,"canConfirm":can_confirm,
                "candidate":p,"comparisons":[{"id":v["id"],"title":v.get("title"),"reason":why,
                "imagePath":v.get("imagePath")} for v,why in matches]}
        path=review_dir/(token+".html")
        review_page(path,p,matches,reason)
        result["report"]=str(path)
        listing.write_json(review_dir/"latest.json",result)
        self.results[source]=result
        return result

    def require(self,source,phase):
        check=self.assess(source,phase,fresh=True)
        if check["stage"]!="new_style":
            raise StyleHold(check["reason"])
        listing.write_json(catalog.ROOT/"reservations"/(source+".json"),check["candidate"])


def confirm(source,token,ref,matched_id=None):
    with shop_lock():
        report=listing.read_json(catalog.ROOT/"reviews"/source/"latest.json",{})
        if not ref.strip() or not report.get("canConfirm") or report.get("review")!=token:
            raise ValueError("缺少使用者答复出处或对应的完整图文比对记录")
        decision={"source":source,"review":token,"userReply":ref,"at":listing.now()}
        if matched_id:
            if matched_id not in {r["id"] for r in report.get("comparisons",[])}:
                raise ValueError("使用者指定的本店商品不在这份图文比对内")
            decision["matchedId"]=matched_id
        folder="confirmed-same" if matched_id else "confirmed-new"
        listing.write_json(catalog.ROOT/folder/(source+".json"),decision)
