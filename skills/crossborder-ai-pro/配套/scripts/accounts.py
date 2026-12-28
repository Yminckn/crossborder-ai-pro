"""通过当前登录的妙手账号读取可用店铺，仅在本人确认后保存指定店铺的非敏感标识。"""
import argparse, re
import pro
from ops2 import shops
def list_own(client):
    rows=shops.pages(lambda form:client.ui_call(shops.SHOP_LIST,form),{'platform':'tiktok'},'shopList',lambda r:str(r['shopId']))
    found=[]
    for item in rows:
        if item.get('platform')!='tiktok' or item.get('site') not in ('US','DE','FR','IT','ES'):continue
        if item.get('authStatus')!='valid' or item.get('status')!='normal' or str(item.get('isAccessTokenInvalid')).lower() in ('true','1'):continue
        sid=str(item.get('shopId') or '')
        pid=str(item.get('platformShopId') or '')
        name=item.get('platformShopName')
        if not all(re.fullmatch('[0-9]{1,25}',s) for s in (sid,pid)) or not isinstance(name,str) or not name.strip():continue
        found.append({'shopId':sid,'platformShopId':pid,'name':name,'market':item['site'].lower()})
    return found
def bind(cfg,rows,sid,market,default=False):
    chosen=[v for v in rows if v['shopId']==sid and v['market']==market]
    pro.require(len(chosen)==1,'当前账号未找到唯一有效的指定站点和店铺')
    item=chosen[0]
    pro.require(not default or market=='us','自动上架的默认店仅适用美区。欧盟四站使用各自店铺清单。')
    entries=list(cfg.get('店铺清单',[]))
    previous=[v for v in entries if v['shopId']==sid]
    pro.require(not previous or previous==[item],'原店铺信息不一致，请核对账号、平台编号和站点，不会自动替换')
    if not previous:entries.append(item)
    c={**cfg,'店铺清单':entries}
    if default:
        # Changing the primary shop does not pass on the write permissions of another shop.
        if str(c.get('妙手店铺编号',''))!=sid:
            c.update({'允许真实上架和促销':False,'允许采集到妙手':False,'允许秒杀报名':False,'启用飞书同步':False})
        c.update({'妙手店铺编号':sid,'平台店铺编号':item['platformShopId'],'平台店铺名称':item['name']})
    return c
def main(args):
    p=argparse.ArgumentParser(description='按本人已登录的妙手网页读取店铺。只在当前电脑保存本次选中的店铺标识。')
    p.add_argument('action',choices=['list','bind'])
    p.add_argument('--shop')
    p.add_argument('--market',choices=['us','de','fr','it','es'])
    p.add_argument('--default-us',action='store_true')
    p.add_argument('--save',action='store_true')
    p.add_argument('--online',action='store_true')
    a=p.parse_args(args)
    if a.action=='list' and not a.online:
        cfg=pro.check_workspace()
        pro.emit({'已绑定':cfg['店铺清单'],'默认美区店铺':cfg['妙手店铺编号'],'提示':'查询当前登录账号的有效店铺可用 shops list --online'})
        return
    pro.require(a.online and not pro.VERIFY,'请先确认登录账号与站点，联网查看需要 --online')
    if a.action=='bind':pro.require(a.shop and a.market,'绑定需要 --shop 和 --market')
    client=shops.ERP()
    try:rows=list_own(client)
    finally:client.close()
    if a.action=='list':
        pro.emit({'当前有效店铺':rows,'已写入':False});return
    with pro.mutex():
        cfg=bind(pro.check_workspace(),rows,a.shop,a.market,a.default_us)
        if a.save:pro.save(pro.CFG,cfg)
    pro.emit({'已保存到本机':a.save,'设为默认美区':a.default_us,'绑定预览':next(v for v in rows if v['shopId']==a.shop),'已操作远程店铺':False})
