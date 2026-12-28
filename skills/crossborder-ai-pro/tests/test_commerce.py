"""In-memory ERP contract. All IDs and replies in this file are fabricated."""
import contextlib, unittest, json
from copy import deepcopy
from unittest.mock import patch
from test_ops import Scratch,sample
from ops2 import europe as eu,campaigns as flash,shops
from ops2.core import Context

class Account:
    def __init__(self,job):
        self.job=job
        self.stores=[{'shopId':s['shopId'],'name':'Example '+s['market'],'platformShopId':str(1000+i),
                        'market':s['market']} for i,s in enumerate(job.get('sites') or [job])]
        self.settings={'店铺清单':self.stores,'允许秒杀报名':True,'允许欧盟草稿':True,'允许欧盟发布':True}
        self.writes=[]
    def account(self):
        return {'total':len(self.stores),'shopList':[dict(r,platformShopName=r['name'],site=r['market'].upper(),
                 authStatus='valid',status='normal',platform='tiktok',isAccessTokenInvalid=False) for r in self.stores]}

class MockEU(Account):
    def __init__(self,job):
        super().__init__(job)
        self.raw={}
        self.drafts={}
        self.history=[]
        self.revision={}
        self.corrupt=False
        for i,r in enumerate(job['variants']):
            oid=eu.offer(r)[0]
            key=';'+str(10+i)+';20;'
            self.raw[oid]={'detailId':r['detailId'],'sourceItemId':oid,'skuMap':{
               key:{'stock':'1','sourceSkuId':r['sourceSkuId'],'sourceItemId':oid,'imgUrl':'https://example.org/photo.png',
                    'sellerSku':'','priceIncludeVat':'10.00'}},'skuPropertyList':[
                    {'attrName':'Color','attrValueList':[{'attrValueId':str(10+i),'attrValue':r['attributes']['Color']}]},
                    {'attrName':'Size','attrValueList':[{'attrValueId':'20','attrValue':r['attributes']['Size']}]}]}
        self.master=next(iter(self.raw))
        for s in job['sites']:
            sid=s['shopId']
            self.drafts[sid]=dict(deepcopy(self.raw[self.master]),shopId=sid,site=s['market'].upper(),cid='15',brandId='',
                     warehouseId=s['warehouseId'],currency='EUR',imgUrls=['https://example.org/photo.png'],certified='Y')
            self.revision[sid]='r1'
    def ui_call(self,url,body,write=False):
        if url==shops.SHOP_LIST:return self.account()
        if url==shops.COMMON or url.endswith('searchCollectBoxDetail'):
            oid=body.get('sourceItemIdKeyword') or body['filter[sourceItemIdKeyword]']
            it=self.raw[oid]
            row={'sourceItemId':oid,'status':'success','source':'1688','collectBoxDetailId':it['detailId'],
                 'commonCollectBoxDetailId':str(int(it['detailId'])+150),
                 'collectBoxDetailShopList':[{'shopId':s} for s in self.drafts] if oid==self.master else []}
            return {'total':1,'detailList':[row]}
        if url.endswith('getCollectItemInfo'):
            if body.get('shopId'):return self.official('collect_box/get_shop_collect_item_info',body)
            raw=next(r for r in self.raw.values() if r['detailId']==str(body['detailId']))
            return {'shopCollectItemInfo':deepcopy(raw)}
        if url==shops.DETAIL:
            t=self.drafts[str(body['shopId'])]
            skus=[]
            for k,v in t['skuMap'].items():
                a=eu.attr_values(t,k)
                skus.append({'salesAttributes':[{'name':key,'valueName':label['attrValue']} for key,label in a.items()],
                       'price':{'currency':'EUR','priceIncludeVat':'0.01' if self.corrupt else v['priceIncludeVat']}})
            return {'itemDetail':dict(body,site=t['site'],audit={'status':'APPROVED'},productStatus='4',skus=skus)}
        raise AssertionError(url)
    def official(self,route,body,write=False,**kwargs):
        if route=='move_collect/search_move_collect_list':
            rows=[r for r in self.history if r['sourceItemId']==body['filter']['sourceItemId']]
            return {'total':len(rows),'moveCollectDetailList':rows}
        if route=='collect_box/get_shop_collect_item_info':
            sid=str(body['shopId'])
            return {'shopCollectItemInfo':deepcopy(self.drafts[sid]),'ossMd5':self.revision[sid]}
        assert write
        if route=='collect_box/save_shop_collect_item_info':
            sid=str(body['shopId'])
            assert self.revision[sid]==body['ossMd5']
            self.writes.append(('save',sid))
            self.drafts[sid]=deepcopy(body['shopCollectItemInfo'])
            if self.corrupt:self.drafts[sid]['title']='已被他人更改'
            self.revision[sid]='r2'
            return {}
        if route=='collect_box/save_move_collect_task':
            sid=str(body['shopIds'][0])
            self.writes.append(('publish',sid))
            self.history.append({'shopId':sid,'platformItemId':str(8000+int(sid)),'sourceItemId':self.master,
                  'moveCollectTaskDetailId':sid,'collectBoxDetailId':str(body['detailIds'][0]),'status':'success'})
            return {'taskId':sid}
        raise AssertionError(route)

class EuropeanWorkflow(Scratch):
    def setUp(self):
        super().setUp()
        self.job=sample(3)
        self.job.update(operation='save')
        for s in self.job['sites']:s.update(checkedBrand=True,checkedImages=True,checkedCompliance=True,checkedDuplicate=True,
                    compliance={'certified':'Y'},reviewRef='checked locally',brandId='')
        for i,r in enumerate(self.job['variants']):r['detailId']=str(101+i)
        self.erp=MockEU(self.job)
        self.cfg=self.erp.settings
        placeholder=patch.object(eu,'connect',side_effect=lambda ctx:contextlib.nullcontext(self.erp))
        placeholder.start();self.addCleanup(placeholder.stop)
    def run_stage(self,op,commit=False):
        j=dict(self.job,operation=op)
        x=self.ctx(j,True)
        result=eu.europe(x)
        if commit:
            self.assertIsNotNone(x.proof)
            result=eu.europe(self.ctx(j,True,x.proof))
        return result
    def test_all_four(self):
        report=self.run_stage('save')
        self.assertEqual(len(report['preflight']),4)
        self.assertFalse(self.erp.writes)
        with self.assertRaises((ValueError,KeyError)):self.run_stage('publish')
        saved=self.run_stage('save',True)
        self.assertTrue(all(r['verified'] for r in saved['receipts']))
        self.assertEqual(len(self.erp.writes),4)
        for d in self.erp.drafts.values():
            self.assertEqual({v['sellerSku'] for v in d['skuMap'].values()},{'EU-PILLOW-OLIVE','EU-PILLOW-CREAM'})
        for key in [';10;20;',';11;20;']:
            self.assertEqual(sum(x['skuMap'][key]['stock'] for x in self.erp.drafts.values()),24)
        submitted=self.run_stage('publish',True)
        self.assertTrue(all(r['submitted'] and not r.get('verified') for r in submitted['receipts']))
        self.assertEqual(self.run_stage('verify')['verified'],4)
        with self.assertRaisesRegex(ValueError,'发布历史'):self.run_stage('publish',True)
        self.assertEqual(len(self.erp.writes),8)
        self.erp.corrupt=True
        self.assertEqual(self.run_stage('verify')['verified'],0)
    def test_color_mismatch_and_explicit_translation(self):
        raw=self.erp.raw[self.erp.master]
        raw['skuPropertyList'][0]['attrValueList'][0]['attrValue']='奶油色'
        with self.assertRaisesRegex(ValueError,'实际属性'):self.run_stage('save')
        change=self.job['variants'][0]
        change['sourceAttributes']={'Color':'奶油色','Size':'45 x 45 cm'}
        with self.assertRaisesRegex(ValueError,'依据'):self.run_stage('save')
        change['attributeEvidence']='人工确认对照表'
        self.assertEqual(len(self.run_stage('save')['preflight']),4)
        self.assertFalse(self.erp.writes)
    def test_site_mapping_price_stock(self):
        v=self.job['variants'][0]
        for field,bad in [('stock',20),('priceEUR','5.00'),('attributes',self.job['variants'][1]['attributes']),
                          ('sourceSkuId','3002'),('detailId','102')]:
            with self.subTest(field=field),patch.dict(v,{field:bad}),self.assertRaises(ValueError):
                self.run_stage('save')
        with patch.dict(self.erp.drafts['201'],{'currency':'USD'}),self.assertRaisesRegex(ValueError,'币种'):self.run_stage('save')
        self.erp.drafts['201']['site']='ES'
        with self.assertRaisesRegex(ValueError,'国家'):self.run_stage('save')
        self.assertFalse(self.erp.writes)
    def test_version_change_and_readback(self):
        x=self.ctx(self.job,True)
        eu.europe(x)
        self.erp.revision['203']='R99'
        with self.assertRaisesRegex(ValueError,'预览'):eu.europe(self.ctx(self.job,True,x.proof))
        self.assertFalse(self.erp.writes)
        self.erp.corrupt=True
        with self.assertRaisesRegex(ValueError,'保存回读'):self.run_stage('save',True)
        self.assertEqual(self.erp.writes,[('save','201')])

SID='1900000000000000100'
KEEP='1900000000000000101'

class MockFlash(Account):
    def __init__(self,job):
        super().__init__(job)
        self.selected=[{'platformSkuId':KEEP,'promotionPrice':'15.00','numLimit':'2','userLimit':'1','skuSubName':'保留','isSelect':1}]
        self.ident={'shopId':job['shopId'],'platformPromotionId':job['promotionId']}
        self.response='normal'
    def ui_call(self,path,body,write=False):
        if path==shops.SHOP_LIST:return self.account()
        if path.endswith('getPromotionInfo'):
            return {'promotion':dict(self.ident,title=self.job['title'],productType='2',currency='USD',status='2')}
        if path.endswith('getPromotionItemList'):
            return {'total':1,'promotionItemList':[dict(self.ident,platformItemId='201',skuList=deepcopy(self.selected),status='effective',currency='USD')]}
        if path==shops.DETAIL:return {'itemDetail':dict(body,productStatus='4',skus=[{'skuId':x} for x in (SID,KEEP)])}
        assert write and path.endswith('addOrUpdatePromotionDiscountProducts')
        merged=json.loads(body['productList'])[0]
        original,target=merged['skuList']
        assert original=={k:v for k,v in self.selected[0].items() if k!='isSelect'}
        assert target['platformSkuId']==SID
        price=target['promotionPrice']
        self.writes.append(price)
        if self.response=='disconnect':raise TimeoutError('offline')
        if self.response=='ambiguous':return {}
        if self.response.startswith('reject') or price=='11.90':
            which=KEEP if self.response=='reject-other' else SID
            return {'errorProductList':[{'platformItemId':'201','result':{'code':'17029034'},'reason':'价格超过限制 '+which}]}
        self.selected.append(dict(target,isSelect=True))
        return {'successProductIdList':['201']}

class FlashWorkflow(Scratch):
    def setUp(self):
        super().setUp()
        self.job=sample(4)
        self.job.update(operation='supplement',rows=[dict(self.job['rows'][0],skuId=SID)],acceptStepDown=True,maxAttempts=5)
        self.erp=MockFlash(self.job)
        self.cfg=self.erp.settings
        placeholder=patch.object(flash,'connect',side_effect=lambda ctx:contextlib.nullcontext(self.erp))
        placeholder.start();self.addCleanup(placeholder.stop)
    def submit(self):
        a=self.ctx(self.job,True)
        flash.flash(a)
        self.assertIsNotNone(a.proof)
        return flash.flash(self.ctx(self.job,True,a.proof))['results'][0]
    def test_explicit_sku(self):
        r=self.submit()
        self.assertEqual(r['acceptedPrice'],'11.89')
        self.assertEqual(self.erp.writes,['11.90','11.89'])
        self.assertTrue(r['verified'])
        self.job.update(operation='enroll')
        self.job['rows'][0]['price']='11.89'
        self.assertTrue(self.submit()['verified'])
        self.job['rows'][0]['price']='11.88'
        with self.assertRaisesRegex(ValueError,'价格冲突'):self.submit()
        self.assertEqual(self.erp.writes,['11.90','11.89'])
    def test_floor(self):
        self.erp.response='reject'
        self.job['rows'][0]['floor']='11.89'
        self.assertFalse(self.submit()['verified'])
        self.assertEqual(self.erp.writes,['11.90','11.89'])
    def test_different_sku(self):
        self.erp.response='reject-other'
        self.assertFalse(self.submit()['verified'])
        self.assertEqual(self.erp.writes,['11.90'])
    def test_ambiguous_ack(self):
        self.erp.response='ambiguous'
        self.assertFalse(self.submit()['verified'])
        self.assertEqual(self.erp.writes,['11.90'])
        self.job['rows'][0]['price']='11.88'
        with self.assertRaisesRegex(ValueError,'未核实'):self.submit()
        self.assertEqual(self.erp.writes,['11.90'])
    def test_unknown_receipt_even_with_new_id(self):
        self.erp.response='disconnect'
        with self.assertRaises(TimeoutError):self.submit()
        self.job.update(requestId='test-retry',operation='enroll')
        self.job['rows'][0]['price']='11.88'
        with self.assertRaisesRegex(ValueError,'未核实'):self.submit()
        self.assertEqual(self.erp.writes,['11.90'])

if __name__=='__main__':unittest.main()
