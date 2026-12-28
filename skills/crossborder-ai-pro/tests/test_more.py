"""Supplementary user-level checks of totals, time windows and evidence. No account is used."""
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import patch
from test_ops import Scratch, sample
from ops2 import campaigns, discovery, distribution, europe, orders, research, sheets, shops, sourcing
from ops2.core import load,dump
from ops2.reports import table
import pro

class Commerce(Scratch):
    def test_empty_first_run(self):
        with patch.object(pro,'WATCH',self.root):
            self.assertEqual(shops.confirmed_pool(),[])
            (self.root/'data').mkdir()
            file=self.root/'data/targets.json'
            dump(file,{'confirmations':[]})
            self.assertEqual(shops.confirmed_pool(),[])
            dump(file,{'confirmations':[{'productId':'101'}]})
            with self.assertRaisesRegex(ValueError,'采样文件'):shops.confirmed_pool()

    def test_europe_sku_and_site_totals(self):
        j=sample(3)
        j['variants'][1]['attributes'].update(Color='Cream',Size='50 x 50 cm')
        ctx=self.ctx(j)
        r=europe.europe(ctx)
        profits=[]
        for v in j['variants']:
            for m,n in v['allocation'].items():
                profits.append(n*(Decimal(v.get(m+'PriceEUR',v['priceEUR']))-Decimal(v['costEUR'])))
        self.assertEqual(sum(profits),Decimal(r['projectedEUR']))
        self.assertEqual(len(r['byColor']),1)
        self.assertEqual(len(r['byVariant']),2)
        self.assertEqual(len(r['byMarket']),4)
        self.assertEqual(r['totalStock'],sum(sum(v['allocation'].values()) for v in j['variants']))
        for k in ('byMarket','byColor','byVariant'):
            self.assertEqual(sum(Decimal(v['projectedEUR']) for v in r[k]),sum(profits))
        self.assertEqual(load(ctx.out/'各颜色库存与利润.json'),r['byColor'])
        file=ctx.out/'07欧盟SKU.json'
        x=sheets.sheets(self.ctx({'action':'sheets','requestId':'profit','items':str(file),'market':'eu'}))
        self.assertEqual(x['count'],8)
        self.assertEqual(len({(a['sku'],a['country']) for a in x['rows']}),8)
        self.assertIn('第 3 行',x['state'])

    def test_materials_only(self):
        j=sample(11)
        j.update(query={},inventory=[],snapshots=[],sizes=[])
        r=sourcing.sourcing(self.ctx(j))
        self.assertIn('未执行查重',r['state'])
        self.assertFalse(r['allowAutoPublish'])
        self.assertTrue(r['listing']['title'])

    def test_prices_exclude_blocked(self):
        j=sample(4)
        j['rows'][0]['acceptCap']=False
        ctx=self.ctx(j)
        r=campaigns.flash(ctx)
        first=r['items'][0]
        self.assertEqual((first['requested'],first['suggested'],first['price']),('12.90','11.90',None))
        self.assertFalse(first['ready'])
        self.assertTrue(all(bool(v['price'])==v['ready'] for v in load(ctx.out/'秒杀核价.json')))

    def test_tier_consistency(self):
        j=sample(2)
        q=j['quotes'][0]
        v=discovery.tier_quotes([q,dict(q,minQty=9,priceCNY='5.00')],10,{'100000000001'})
        self.assertEqual(v[0]['totalCNY'],'58.00')
        with self.assertRaisesRegex(ValueError,'重叠'):discovery.tier_quotes([q,q],1,{'100000000001'})

class Windows(Scratch):
    def test_order_timestamps_and_incomplete_snapshots(self):
        j=sample(5)
        row=j['orders'][0]
        end=datetime.fromisoformat(j['capturedAt'].replace('Z','+00:00'))
        points=[end.isoformat(), int((end-timedelta(hours=1)).timestamp()),int((end-timedelta(hours=20)).timestamp()*1000),
                (end-timedelta(hours=48)).isoformat(),(end-timedelta(hours=168)).isoformat(),None,
                (end+timedelta(hours=1)).isoformat(),'2026/05/14 13:58:00','invalid']
        data=[dict(row,orderedAt=t,platformOrderSn='A1'+str(i)) for i,t in enumerate(points)]
        j.update(orders=data,orderOffset='+08:00')
        r=orders.orders(self.ctx(j))
        self.assertEqual((r['orders'],r['last48hOrders'],r['last168hOrders'],r['unknownTimeOrders']),(9,4,5,3))
        self.assertEqual(r['last168h'][0]['orders'],5)
        self.assertEqual(orders.orders(self.ctx(dict(j,orderOffset='')))['unknownTimeOrders'],4)
        with self.assertRaisesRegex(ValueError,'上次订单'):orders.orders(self.ctx(dict(j,before=[dict(row,shopId='902')])))
        with self.assertRaisesRegex(ValueError,'orderOffset'):orders.orders(self.ctx(dict(j,orderOffset='+25:31')))

    def test_conflicting_package_time(self):
        j=sample(5)
        j.update(orders=[dict(j['orders'][0],orderedAt=j['capturedAt']),dict(j['orders'][1],orderedAt=j['beforeAt'])])
        j.pop('capturedAt')
        result=orders.orders(self.ctx(j))
        self.assertEqual((result['orders'],result['packages'],result['unknownTimeOrders']),(1,2,1))
        self.assertIn('导入时间',result['timeSource'])

    def test_research_selection_and_time(self):
        j=sample(6)
        rows,hits=research.rank_videos(j['references'],10000000)
        self.assertEqual(len(rows),3)
        self.assertEqual(len(hits),1)
        self.assertEqual(len(research.recent_videos(rows,j['asOf'])),1)
        self.assertEqual(research.recent_videos(rows,'2026-05-14T19:00:00Z'),[])
        j['facts']['de']['product']='A \n B'
        chosen=research.shortlist(research.matrix(j['facts']))
        self.assertEqual(len({(x['hook'],x['action']) for x in chosen}),12)
        beats=research.shot_sheet(chosen[0],'de',j['facts']['de'])
        self.assertEqual((len(beats),beats[0]['start'],beats[-1]['end']),(10,0,15))
        self.assertEqual(sum(bool(x['lineStarts']) for x in beats),4)

class Proof(Scratch):
    def test_market_and_canonical(self):
        r={'username':'example','market':'de','productId':'98765'}
        url=distribution.post_url('example','45678')
        page='<link rel="canonical" href="'+url+'"><article><a href="'+url+'">sample</a><a href="https://shop.tiktok.com/de/pdp/98765">look</a></article>'
        check=lambda text:distribution.public_check(r,'45678',text)
        self.assertIn('productUrl',check(page))
        self.assertNotIn('productUrl',check(page.replace('/de/','/fr/')))
        self.assertNotIn('productUrl',check(page.replace('/45678','/98765',1)))
        self.assertNotIn('productUrl',check(page.replace('a href','a hidden href')))
        self.assertNotIn('productUrl',check(page.replace('href="https://shop','href="https://bad.shop')))

    def test_latest_post_alias_and_ownership(self):
        x=sample(10)['rows'][0]
        y=dict(x,platformPostId='12345',play=600,fetchedAt='2026-05-14T01:00:00Z')
        z=dict(y,postId='',play=601,fetchedAt='2026-05-14T02:00:00Z')
        rows,scripts=distribution.aggregate([z,x,y])
        self.assertEqual((len(rows),rows[0]['play'],scripts[0]['high600']),(1,601,1))
        with self.assertRaisesRegex(ValueError,'归属'):distribution.aggregate([y,dict(z,username='other')])
        with self.assertRaisesRegex(ValueError,'多个作品号'):distribution.aggregate([y,dict(y,platformPostId='09876')])

    def test_input_leak_and_html(self):
        for url in ['https://127.0.0.1/a.png','https://example.com/a.jpg?token=x','https://user@test.example.org/test','https://server.internal/a.jpg']:
            with self.assertRaises(ValueError):discovery.public_picture(url)
        self.assertNotIn('<script>',table([{'sku':'<script>alert(1)</script>'}],'sku'))

class Setup(Scratch):
    def test_local_cli_priority(self):
        import os,feishu
        directory=self.root/'CherryStudio/Toolchain/mise/installs/github-larksuite-cli'
        for v in ('1.0.9','1.0.99','4.0.0-beta','invalid','1.0.100'):
            target=directory/v
            target.mkdir(parents=True)
            if v!='1.0.100':(target/'lark-cli.exe').touch()
        with patch.object(feishu.Path,'home',return_value=self.root),patch.object(feishu.shutil,'which',return_value=None),patch.dict(os.environ,{'APPDATA':str(self.root),'LARK_CLI':''}):
            self.assertEqual(feishu.find_cli(),str(directory/'1.0.99/lark-cli.exe'))
            other=directory/'1.0.9/lark-cli.exe'
            with patch.dict(os.environ,{'LARK_CLI':str(other)}):
                self.assertEqual(feishu.find_cli(),str(other))
                self.assertEqual(pro.environment({})['CB_LARK_CLI'],str(other))

    def test_local_timeout_readable(self):
        from ops2 import editor
        import subprocess
        with patch.object(pro,'need',return_value='ffmpeg'),patch.object(editor.subprocess,'run',side_effect=subprocess.TimeoutExpired('sensitive-file-name',100)):
            with self.assertRaisesRegex(ValueError,'100 秒') as failure:editor.ff([],self.root,100)
            self.assertNotIn('sensitive',str(failure.exception))
