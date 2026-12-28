"""公开版的隔离与操作约束测试，仅使用临时目录和模拟服务。"""
from pathlib import Path
from unittest.mock import patch
import hashlib, importlib.util, json, os, sys, tempfile, unittest, zipfile
import xml.etree.ElementTree as ET
APP=Path(__file__).resolve().parent.parent
sys.path.insert(0,str(APP/'配套/scripts'))
import pro, accounts, recheck, workspace, operations, skill_link
from ops2 import shops

def fixture(sid='42',pid='7001',site='US',**overrides):
    return {'shopId':sid,'platformShopId':pid,'platformShopName':'演练店'+site,'site':site,
            'platform':'tiktok','authStatus':'valid','status':'normal','isAccessTokenInvalid':False,**overrides}

class Client:
    def __init__(self,*items):self.items=list(items)
    def ui_call(self,route,body):
        assert route==shops.SHOP_LIST and body['platform']=='tiktok'
        return {'total':len(self.items),'shopList':self.items}

class Public(unittest.TestCase):
    def setUp(self):
        self.cfg=pro.read(pro.SKILL/'默认配置.json')
        self.items=accounts.list_own(Client(fixture(),fixture('49','7020','FR')))
    def test_empty(self):
        self.assertFalse(any(v for k,v in self.cfg.items() if k.startswith(('允许','启用'))))
        self.assertFalse(any(self.cfg['各站发布账号'].values()))
        self.assertFalse(self.cfg['店铺清单'])
        self.assertFalse(self.cfg['妙手店铺编号'])
        self.assertEqual(self.cfg['双击第二页'],'妙手工作台')
        self.assertFalse(self.cfg['自动同步视频状态'])
    def test_owned_active_only(self):
        rows=accounts.list_own(Client(fixture(),fixture('44',status='disabled'),fixture('45',isAccessTokenInvalid=1),
            fixture('46',platform='irrelevant'),fixture('47',authStatus='expired'),fixture('48',site='XX')))
        self.assertEqual(rows,[self.items[0]])
    def test_cannot_cross_accounts_or_market(self):
        for sid,region,default in [('52','us',False),('42','it',False),('49','fr',True)]:
            with self.assertRaises(ValueError):accounts.bind(self.cfg,self.items,sid,region,default)
    def test_unique_store(self):
        with self.assertRaises(ValueError):accounts.list_own(Client(fixture(),fixture()))
        ok=accounts.bind(self.cfg,self.items,'42','us')
        self.assertEqual(len(accounts.bind(ok,self.items,'42','us')['店铺清单']),1)
        with self.assertRaises(ValueError):accounts.bind(ok,accounts.list_own(Client(fixture(pid='9090'))),'42','us')
    def test_new_default_stops_writes(self):
        old=accounts.bind(self.cfg,self.items,'42','us',True)
        flags=['允许采集到妙手','允许真实上架和促销','允许秒杀报名','启用飞书同步']
        old.update(dict.fromkeys(flags,True))
        other=accounts.list_own(Client(fixture('56','7021')))
        new=accounts.bind(old,other,'56','us',True)
        self.assertFalse(any(new[k] for k in flags))
        self.assertTrue(all(old[k] for k in flags))
        self.assertEqual(shops.shop_info(new,'56','us')['platformShopId'],'7021')
        with self.assertRaises(ValueError):shops.verify_shops(Client(fixture()),[other[0]])
    def test_inherited_provider_keys_removed(self):
        keys='AUTONIMBUS_API_KEY KANHAI_API_KEY LINGTU_CLI_KEY LINGTU_API_KEY IMAGE_API_KEY TEXT_API_KEY GEELARK_TOKEN ELEVENLABS_API_KEY VOLCENGINE_SPEECH_API_KEY'.split()
        with patch.dict(os.environ,dict.fromkeys(keys,'synthetic')):
            env=pro.environment(self.cfg,{})
            self.assertFalse(any(k in env for k in keys))
            self.assertEqual([env['CB_'+s+'_PORT']for s in ('ERP','VIDEO','WATCH')],['1','1','1'])
    def test_no_credentials_in_jobs(self):
        for k in ('Authorization','cookie','api_key','accessToken','密钥','令牌'):
            with self.assertRaises(ValueError):operations.check_keys({'a':[{'b':{k:'dummy'}}]})
    def test_transfer_scope(self):
        old='D:/Old/AI项目'
        self.assertEqual(workspace.remake(old+'/data/a.png',old),(pro.ROOT/'data/a.png').as_posix())
        for value in [old+'-other/a.png',old+'/../x','https://example.com/a.png','正文 '+old]:
            self.assertEqual(workspace.remake(value,old),value)
    def test_local_link_is_idempotent(self):
        with tempfile.TemporaryDirectory()as t:
            p0,ok=skill_link.connect(Path(t))
            self.assertTrue(ok)
            self.assertFalse(skill_link.connect(Path(t))[1])
            p0.write_text('existing','utf-8')
            with self.assertRaises(ValueError):skill_link.connect(Path(t))
            self.assertEqual(p0.read_text(),'existing')
    def test_workbook(self):
        f=APP/'配套/assets/templates/跨境运营飞书模板.xlsx'
        with zipfile.ZipFile(f)as z:
            self.assertFalse(any(p.startswith(('xl/media/','xl/drawings/','xl/externalLinks/'))for p in z.namelist()))
            xml=b''.join(z.read(n)for n in z.namelist())
            self.assertIn(b'crossborder-ai-pro/issues',xml)
            root=ET.fromstring(z.read('xl/worksheets/sheet2.xml'))
            self.assertIn(b'DEMO-EU-PILLOW-45',xml)
            self.assertEqual(float(root.findtext('.//{*}c[@r="M2"]/{*}v')),65)
            self.assertTrue(root.findtext('.//{*}c[@r="M402"]/{*}f'))
            for n in range(3,403):
                row=root.find('.//{*}row[@r="'+str(n)+'"]')
                self.assertTrue(all(not c.findtext('{*}v')for c in row.findall('{*}c')if c.get('r')[0]in 'ABCDEFGHIJ'))
    def test_tool_verification(self):
        spec=importlib.util.spec_from_file_location('runtime_setup',APP/'准备运行环境.py')
        setup=importlib.util.module_from_spec(spec);spec.loader.exec_module(setup)
        with tempfile.TemporaryDirectory()as t:
            d=Path(t)
            with zipfile.ZipFile(d/'demo.zip','w')as z:
                z.writestr('irrelevant','skip')
                z.writestr(setup.PREFIX+'one/item','dummy')
            expected=hashlib.sha256(b'dummy').hexdigest()
            self.assertEqual(setup.unpack(d/'demo.zip',d/'trial',{'one/item':expected}),1)
            self.assertEqual(len([p for p in (d/'trial').rglob('*')if p.is_file()]),1)
            with self.assertRaises(ValueError):setup.unpack(d/'demo.zip',d/'other',{'one/item':'incorrect'})
            with zipfile.ZipFile(d/'unsafe.zip','w')as z:z.writestr(setup.PREFIX+'../item','dummy')
            with self.assertRaises(ValueError):setup.unpack(d/'unsafe.zip',d/'tmp',{'../item':expected})
            self.assertFalse((d/'item').exists())
    def test_windows_setup_without_processor_env(self):
        spec=importlib.util.spec_from_file_location('runtime_setup',APP/'准备运行环境.py')
        setup=importlib.util.module_from_spec(spec);spec.loader.exec_module(setup)
        self.assertTrue(setup.supports_portable('win32','','win-amd64'))
        self.assertTrue(setup.supports_portable('win32','AMD64','win-amd64'))
        self.assertFalse(setup.supports_portable('linux','x86_64','linux-x86_64'))
        self.assertFalse(setup.supports_portable('win32','','win32'))
        self.assertFalse(setup.supports_portable('win32','ARM64','win-arm64'))
    def test_order_of_preview(self):
        sample=next((APP/'配套/assets/operations').glob('01-*'))
        job=pro.read(sample)
        with self.assertRaises(ValueError):operations.run_job(job,sample.parent,online=True)
        with self.assertRaises(ValueError):operations.run_job({'action':'monitor','template':True},sample.parent,online=True)
    def test_manifest_safety(self):
        listing=pro.read(pro.SKILL/'发行文件.json')
        self.assertGreaterEqual(len(listing),100)
        for p in listing:
            self.assertFalse(set(p.split('/')) & {'本机','tools','本机设置.json','preferences.json','.runtime','__pycache__','profile','sessions','cookies.json'})
        with self.assertRaises(ValueError):recheck.check_files(APP,{'../anything':'bad'})

if __name__=='__main__':unittest.main()
