"""生成 100% 脱敏的跨境演示商品原图（美区爆款：磁吸折叠桌面补光灯）。
四张图分别对应跨境选图最典型的四种真实场景：
1. 目标 SKU 专属图（左产品特写 + 右促销杂字 -> 演示 AI 千分位 crop 裁出纯净特写）
2. 干净桌面使用场景主图（演示 AI keep 整张保留）
3. 满屏促销包邮尺码牛皮癣图（演示 AI drop 自动淘汰）
4. 其他 SKU（RGB 双只装）专属图（演示总控在导入阶段自动隔离其他规格图，防拍错货客诉）
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont


def _font(size: int):
    for candidate in (
        "C:/Windows/Fonts/msyhbd.ttc",
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/arialbd.ttf",
        "C:/Windows/Fonts/arial.ttf",
    ):
        if Path(candidate).exists():
            try:
                return ImageFont.truetype(candidate, size)
            except OSError:
                pass
    return ImageFont.load_default()


def ensure_sample_images(asset_dir: Path) -> dict[str, Path]:
    asset_dir.mkdir(parents=True, exist_ok=True)
    f_lg = _font(38)
    f_md = _font(26)
    f_sm = _font(20)

    # 图 1：Warm White - 1 Pack 专属图（左侧灯体特写 0..540‰，右侧促销参数杂字 540..1000‰）
    p1 = asset_dir / "slot1_sku_warm_1pack.png"
    if not p1.exists():
        im = Image.new("RGB", (900, 900), "#F6F4EE")
        d = ImageDraw.Draw(im)
        # 左侧纯净实拍风展台区
        d.rectangle((0, 0, 486, 900), fill="#EFECE4")
        # 暖光灯晕
        d.ellipse((70, 130, 430, 490), fill="#FFF3C4")
        d.ellipse((115, 175, 385, 445), fill="#FFE082")
        # 磁吸折叠灯臂与底座几何造型
        d.rounded_rectangle((170, 680, 330, 735), radius=14, fill="#2B2F36")
        d.polygon([(238, 680), (262, 680), (220, 340), (196, 345)], fill="#3B4048")
        d.rounded_rectangle((155, 250, 395, 292), radius=12, fill="#23272E")
        d.rounded_rectangle((168, 282, 382, 300), radius=6, fill="#FFF9DB")
        d.ellipse((232, 696, 268, 722), fill="#D4A359")  # 无极调光旋钮
        d.text((60, 785), "Warm White 3000K-5500K", fill="#2B2F36", font=f_sm)

        # 右侧干扰促销文案区（AI 裁图应把这块裁掉）
        d.rectangle((490, 0, 900, 900), fill="#1F2937")
        d.rectangle((525, 80, 865, 165), fill="#EF4444")
        d.text((552, 102), "FLASH SALE 50% OFF!", fill="#FFFFFF", font=f_md)
        d.text((530, 230), "SPECIFICATIONS:", fill="#FBBF24", font=f_md)
        d.text((530, 290), "- USB-C 2000mAh Battery\n- 180 deg Magnetic Hinge\n- Cri > 95 Eye Care\n- 1x Lamp + 1x Cable\n- FAST US WAREHOUSE", fill="#E5E7EB", font=f_sm)
        im.save(p1)

    # 图 2：商品主图 1 · 桌面居家办公实景（整张干净，AI 应判定 keep）
    p2 = asset_dir / "slot2_main_desk_scene.png"
    if not p2.exists():
        im = Image.new("RGB", (900, 900), "#1E242B")
        d = ImageDraw.Draw(im)
        # 温暖照射扇形光束
        d.polygon([(450, 210), (130, 740), (770, 740)], fill="#3A3528")
        d.polygon([(450, 210), (230, 740), (670, 740)], fill="#524830")
        # 桌面
        d.rectangle((0, 700, 900, 900), fill="#6D4C3D")
        d.rectangle((0, 700, 900, 716), fill="#8D6552")
        # 笔记本电脑示意
        d.polygon([(250, 698), (650, 698), (690, 735), (210, 735)], fill="#CBD5E1")
        d.rounded_rectangle((275, 470, 625, 698), radius=12, fill="#0F172A", outline="#94A3B8", width=5)
        d.rounded_rectangle((295, 492, 605, 675), radius=6, fill="#FFF8E7")
        # 磁吸补光灯吸在屏幕上方边缘
        d.rounded_rectangle((330, 195, 570, 232), radius=10, fill="#22262C", outline="#FBBF24", width=3)
        d.rectangle((350, 228, 550, 242), fill="#FFFBEB")
        d.text((250, 785), " Cozy Desk Setup · Zero Glare ", fill="#FDE68A", font=f_md)
        im.save(p2)

    # 图 3：商品主图 2 · 纯营销文字售后横幅（无产品视觉主体，AI 应判定 drop）
    p3 = asset_dir / "slot3_main_promo_text.png"
    if not p3.exists():
        im = Image.new("RGB", (900, 900), "#DC2626")
        d = ImageDraw.Draw(im)
        d.rectangle((35, 35, 865, 865), outline="#FEF08A", width=8)
        d.text((130, 140), "WHY BUY FROM OUR SHOP?", fill="#FEF08A", font=f_lg)
        d.text((130, 270), "1. US Local Dispatch in 24 Hours\n\n2. 30-Day Free Return Guarantee\n\n3. 24/7 VIP Customer Support\n\n4. Wholesale Inquiry Welcome", fill="#FFFFFF", font=f_md)
        d.rectangle((130, 680, 770, 775), fill="#FEF08A")
        d.text((205, 708), "FOLLOW SHOP FOR EXTRA COUPON", fill="#991B1B", font=f_md)
        im.save(p3)

    # 图 4：另一 SKU (RGB Pro - 2 Pack) 专属图（选 Warm White 1 Pack 时必须被总控自动排除！）
    p4 = asset_dir / "slot4_sku_rgb_2pack.png"
    if not p4.exists():
        im = Image.new("RGB", (900, 900), "#111827")
        d = ImageDraw.Draw(im)
        d.ellipse((60, 180, 440, 560), fill="#7C3AED")
        d.ellipse((460, 180, 840, 560), fill="#06B6D4")
        d.rounded_rectangle((170, 260, 310, 680), radius=14, fill="#1F2937", outline="#C084FC", width=4)
        d.rounded_rectangle((590, 260, 730, 680), radius=14, fill="#1F2937", outline="#22D3EE", width=4)
        d.text((185, 755), "RGB PRO · 2-PACK BUNDLE", fill="#F3F4F6", font=f_lg)
        im.save(p4)

    return {"1": p1, "2": p2, "3": p3, "4": p4}


if __name__ == "__main__":
    paths = ensure_sample_images(Path(__file__).resolve().parent / "sample_assets")
    print("已生成脱敏演示原图:", {k: str(v) for k, v in paths.items()})
