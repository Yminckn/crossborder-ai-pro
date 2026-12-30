"""Purely local regression checks. Run python -B -m unittest discover -s tests."""
import csv, json, os, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
from copy import deepcopy
from datetime import datetime,timezone,timedelta

SKILL=Path(__file__).resolve().parents[1]/'配套'
sys.path.insert(0,str(SKILL/'scripts'))
import pro, operations
from ops2 import core,shops,orders,campaigns,distribution,production
from ops2.core import Context,load,dump

def sample(number):
    job=load(next((SKILL/'assets/operations').glob('%02d-*'%number)))
    job.pop('example')
    job['requestId']='test-%02d'%number
    return job

class Scratch(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.cfg={'许可':True}
    def ctx(self,job=None,online=False,approval=None):
        return Context(job or {'action':'flash','requestId':'T'},self.root,root=self.root,
                       online=online,approval=approval,config=self.cfg)
    def accepted(self):
        a=self.ctx(online=True)
        self.assertFalse(a.authorize('许可',{'a':1}))
        b=self.ctx(online=True,approval=a.proof)
        self.assertTrue(b.authorize('许可',{'a':1}))
        return b

class Guard(Scratch):
    def test_reuse_or_changed(self):
        calls=[]
        x=self.accepted()
        for _ in range(2):
            self.assertEqual(x.once('test',42,'a',lambda:calls.append(42) or {'sent':True}),{'sent':True})
        self.assertEqual(calls,[42])
        with self.assertRaisesRegex(ValueError,'不同操作'):x.once('test',42,'b',lambda:self.fail())
    def test_unclear_outcome_survives_process(self):
        x=self.accepted()
        def drop():raise TimeoutError
        with self.assertRaises(TimeoutError):x.once('order','A','q',drop,guard='SKU')
        y=self.accepted()
        with self.assertRaisesRegex(ValueError,'结果未知'):y.once('order','A','q',lambda:self.fail(),guard='SKU')
        with self.assertRaisesRegex(ValueError,'未核实'):y.once('order','B','p',lambda:self.fail(),guard='SKU')
    def test_bound_preview(self):
        x=self.ctx(online=True)
        data=self.root/'表.json'
        dump(data,[1,2])
        x.path(data.name)
        x.authorize('许可',[])
        dump(data,[2,1])
        y=self.ctx(online=True,approval=x.proof)
        y.path(data.name)
        with self.assertRaisesRegex(ValueError,'预览'):y.authorize('许可',[])
        dump(data,[1,2]); y.path(data.name)
        self.cfg['许可']=False
        with self.assertRaisesRegex(ValueError,'开关|开启'):y.authorize('许可',[])
        with self.assertRaisesRegex(ValueError,'核对'):y.once('test','a','a',lambda:self.fail())
        self.cfg['许可']=True
        y.authorize('许可',[])
        dump(data,[])
        with self.assertRaisesRegex(ValueError,'原文件'):y.once('test','a','a',lambda:self.fail())
    def test_age(self):
        x=self.ctx(online=True)
        x.authorize('许可',[])
        path=x.out/'核对记录.json'
        dump(path,{**load(path),'at':'2001-01-01T10:00:00Z'})
        with self.assertRaisesRegex(ValueError,'30 分钟'):
            self.ctx(online=True,approval=x.proof).authorize('许可',[])
    def test_examples_secrets_and_keys(self):
        for k in ['refresh_token','ApiKey','密钥','app-secret','authorization','Cookie']:
            with self.assertRaises(ValueError):operations.check_keys({'data':[{'prefs':{k:'sample'}}]})
        with self.assertRaisesRegex(ValueError,'示例'):
            self.ctx(dict(sample(3),example=True),True)
        with self.assertRaises(ValueError):self.ctx(dict(sample(3),example='false'))
        with self.assertRaises(ValueError):self.ctx(dict(sample(3),requestId='../test'))
        with self.assertRaises(ValueError):self.ctx().path('@example/../runtime-manifest.json')
        path=self.root/'invalid.json'
        path.write_text('{"a":1,"a":2}')
        with self.assertRaises(ValueError):load(path)
    def test_csv_xlsx_roundtrip(self):
        source=[{'skuId':'1900000000000000001','name':'=1+2','acceptCap':True}]
        path=self.root/'明细.xlsx'
        core.write_table(path.with_suffix('.csv'),source)
        self.assertIn("'=1+2",path.with_suffix('.csv').read_text('utf-8-sig'))
        if not core.write_book(path,source):self.skipTest('Excel module optional')
        self.assertEqual(core.read_rows(path),source)
        import openpyxl
        for column,bad in [('platformOrderSn',1900000000000000001),('value','=1+2')]:
            book=openpyxl.Workbook()
            book.active.append([column]);book.active.append([bad]);book.save(path);book.close()
            with self.assertRaises(ValueError):core.read_rows(path)
    def test_approval_requires_online(self):
        x=self.ctx()
        self.assertFalse(x.authorize('许可',[]))
        self.assertFalse((x.out/'核对记录.json').exists())
        with self.assertRaises(ValueError):self.ctx(approval=x.proof)

class Supply(Scratch):
    def test_sales_boundary(self):
        def entry(t,n,m='fr'):
            return {'url':'https://shop.tiktok.com/'+m+'/pdp/1000000000000000001',
                    'soldExact':n,'observedAt':f'2026-04-15T{t}:00:00Z'}
        end='2026-04-15T16:00:00Z'
        def rank(*rows):return shops.rank(rows,end)
        self.assertFalse(rank(entry(10,1),entry(16,11))[0]['eligible'])
        self.assertTrue(rank(entry(10,1),entry(16,12))[0]['eligible'])
        self.assertFalse(shops.rank([entry(10,1),entry(16,12)],end,threshold=18)[0]['eligible'])
        for rows in ([entry('09',1),entry(16,17)],[entry(10,1),entry(16,'100+')],
                    [entry(10,10),entry(11,60),entry(12,1),entry(13,11)]):
            self.assertFalse(rank(*rows)[0]['eligible'])
        self.assertEqual(len(rank(entry(10,1),entry(11,25,'us'))),2)
        with self.assertRaises(ValueError):rank(entry(10,1),entry(10,2))
    def test_monitor_defaults_and_examples(self):
        job=sample(1)
        self.assertEqual(job.pop('threshold'),10)
        self.assertEqual(load(SKILL/'assets/jobs/01-导入销量.json')['threshold'],10)
        output=shops.monitor(self.ctx(job))
        states={r['increment']:r['eligible'] for r in output['observations']}
        self.assertIs(states[10],False)
        self.assertIs(states[11],True)
        self.assertEqual(output['qualified'],2)
    def test_confirmation_exclusion(self):
        pid='1000000000000000001'
        data={'confirmations':[{'groupId':'g','productId':pid,'market':'es','confirmedAt':'2026-04-14T10:00:00Z'}]}
        dump(self.root/'data/targets.json',data)
        dump(self.root/'data/live.json',{'g':{'samples':[{'products':[{'id':pid,'url':'https://shop.tiktok.com/es/pdp/'+pid}]}]}})
        with patch.object(pro,'WATCH',self.root):
            self.assertEqual(shops.confirmed_pool()[0]['market'],'es')
            data['autoConfirmationPolicy']={'excluded':['g:'+pid]}
            dump(self.root/'data/targets.json',data)
            self.assertEqual(shops.confirmed_pool(),[])
    def test_page_integrity(self):
        opts=({},'data',lambda r:r['id'])
        for rows in [[1,1],[1]]:
            with self.assertRaises(ValueError):
                shops.pages(lambda body:{'total':2,'data':[{'id':n} for n in rows]},*opts)
    def test_orders(self):
        j=sample(5)
        original=j.pop('before')
        stamp=j.pop('beforeAt')
        original[0]['address']='private-xyz'
        j['orders'][0]['customerName']='surname-xyz'
        old=dict(j,mode='save',orders=original,capturedAt=stamp)
        x=self.ctx(old)
        self.assertIsNone(orders.orders(x)['newOrders'])
        with self.assertRaisesRegex(ValueError,'已有基准'):orders.orders(x)
        result=orders.orders(self.ctx(j))
        self.assertEqual([result[k] for k in ('orders','packages','newOrders','statusChanges')],[3,4,2,1])
        with self.assertRaisesRegex(ValueError,'更晚'):
            orders.orders(self.ctx(dict(j,mode='advance',capturedAt=stamp)))
        incomplete=[a for a in j['orders'] if a['platformOrderSn']!='A100']
        with self.assertRaises(ValueError):orders.orders(self.ctx(dict(j,mode='advance',orders=incomplete)))
        self.assertEqual(orders.orders(self.ctx(dict(j,mode='advance')))['newOrders'],2)
        self.assertEqual(orders.orders(self.ctx(j))['newOrders'],0)
        for p in self.root.rglob('*'):
            if p.is_file():
                for term in (b'private-xyz',b'surname-xyz'):self.assertNotIn(term,p.read_bytes())
    def test_owners_same_order(self):
        one=sample(5)['orders'][0]
        self.assertEqual(len(orders.normalize([one,dict(one,site='DE',shopId='201')],{'110':'us','201':'de'})),2)
        with self.assertRaises(ValueError):orders.normalize([dict(one,site='fr')],{'110':'us'})
    def test_sixtyfour(self):
        source=sample(4)['rows'][0]
        prices=[dict(source,productId=str(1000+i//8),skuId=str(2000+i)) for i in range(512)]
        result=campaigns.flash(self.ctx(dict(sample(4),rows=prices)))
        self.assertEqual((result['ready'],result['blocked']),(512,0))
        self.assertEqual(len({r['productId'] for r in result['items']}),64)
        with self.assertRaisesRegex(ValueError,'重复'):campaigns.prepare(prices+prices[:1],'us')
        with self.assertRaisesRegex(ValueError,'匹配'):campaigns.prepare(prices,'us',{'2000':{'productId':'300'}})
        self.assertEqual(campaigns.prepare([dict(source,acceptCap=False)],'us')[0]['ready'],False)
        self.assertEqual(campaigns.prepare([dict(source,floor='12.00')],'us')[0]['ready'],False)
    def test_cost_limits(self):
        job=sample(7)
        x=job['items'][0]
        q={'id':x['id'],'price':None}
        with self.assertRaises(ValueError):production.cost_table([x],[q],'1000')
        with self.assertRaises(ValueError):production.cost_table([x],[dict(q,price=x['maxPrice'])],'0.01')
        with self.assertRaises(ValueError):production.selector(job,[x,x])
        m=dict(x,confirmedPrice='0.01',priceProof='offline',priceCheckedAt='2001-01-01T10:00:00Z')
        with self.assertRaises(ValueError):production.cost_table([m],[q],'1000',True)
        m['priceCheckedAt']=core.now()
        self.assertEqual(core.money(production.cost_table([m],[q],'10',True)[0]),'0.01')

if __name__=='__main__':unittest.main()
