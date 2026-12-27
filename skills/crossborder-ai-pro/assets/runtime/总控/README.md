# 总控

使用 [Skill 的任务入口](../../../SKILL.md) 调用总控。以下是供程序使用的内部文件。新版通用飞书表请用 [07 建表](../../../references/feishu.md)，保留旧版同步关闭即可。

| 文件 | 用途 |
| --- | --- |
| [gateway/buyer_prices.py](gateway/buyer_prices.py) | 比对同一买家视角下的美区商品价格 |
| [gateway/collect_skus.py](gateway/collect_skus.py) | 按日期整理妙手已采集商品和规格 |
| [gateway/confirmed_batch.py](gateway/confirmed_batch.py) | 核对已确认商品的采集、上架及可选旧表同步 |
| [gateway/dispatch_product.py](gateway/dispatch_product.py) | 交接商品原文、规格和未修改的原图 |
| [gateway/listing_brand.py](gateway/listing_brand.py) | 结合商品证据核对目标店铺的品牌要求 |
| [gateway/sheet_skus.py](gateway/sheet_skus.py) | 对接符合旧版美区结构的专用计算表 |
| [gateway/sku_images.py](gateway/sku_images.py) | 核验规格图片并生成本地带图商品清单 |
| [gateway/style_catalog.py](gateway/style_catalog.py) | 读取店内不同状态的商品和上架历史 |
| [gateway/style_guard.py](gateway/style_guard.py) | 检查同款和重复记录，判断能否继续 |
| [gateway/us_listing.py](gateway/us_listing.py) | 准备美区商品草稿并按授权执行上架 |
| [gateway/us_promotion.py](gateway/us_promotion.py) | 管理单店单商品促销并核对平台结果 |

[查看 Skill 指令](../../../SKILL.md)
