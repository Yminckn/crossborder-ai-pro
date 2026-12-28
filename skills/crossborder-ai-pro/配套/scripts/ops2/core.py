"""Local files and durable, per-object write receipts shared by the seven workflows."""
from __future__ import annotations
import csv, hashlib, json, os, re, sqlite3, tempfile
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from urllib.parse import urlsplit

import pro

SITES = {'us':'美国','de':'德国','fr':'法国','it':'意大利','es':'西班牙'}
EU = ('de','fr','it','es')
TZ = dict(zip(SITES,('America/Los_Angeles','Europe/Berlin','Europe/Paris','Europe/Rome','Europe/Madrid')))
CENT = Decimal('0.01')

def need(ok, why):
    if not ok:
        raise ValueError(why)

def now():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')

def stamp(value):
    need(isinstance(value,str),'时间需要带时区的 ISO 日期时间')
    t = datetime.fromisoformat(value.replace('Z','+00:00'))
    need(t.utcoffset() is not None,'时间必须带时区')
    return t.astimezone(timezone.utc)

def number(x, label, low=0, high=1000000000):
    try:
        d = Decimal(str(x).strip())
        need(d.is_finite() and Decimal(str(low)) <= d <= Decimal(str(high)),label+' 超出范围')
    except (InvalidOperation,TypeError):
        raise ValueError(label+' 需要有效数字') from None
    return d

def integer(x,label,low=0,high=1000000000):
    v=number(x,label,low,high)
    need(v==int(v),label+' 需要整数')
    return int(v)

def amount(v,label='金额',minimum=0):
    d=number(v,label,minimum)
    need(d==d.quantize(CENT),label+' 最多保留两位小数')
    return d

def money(d):
    return str(Decimal(str(d)).quantize(CENT,rounding=ROUND_HALF_UP))

def exact(v,label='编号',length=False):
    need(isinstance(v,str) and re.fullmatch('[0-9]{19}' if length else '[0-9]{1,32}',v) and int(v)>0,
         label+' 必须以完整数字文本提供，不能使用科学计数法或浮点数')
    return v

def clean(v,label,limit=160):
    need(isinstance(v,str) and 0<len(v.strip())<=limit and not re.search(r'[\x00-\x08\x0b-\x1f\x7f]',v),label+' 缺失或格式错误')
    return v.strip()

def tag(v):
    need(isinstance(v,str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,72}',v),'任务编号请用 1 到 73 位英文、数字、连字符和下划线')
    return v

def site(v):
    k=str(v).lower()
    need(k in SITES,'市场仅支持 us、de、fr、it、es')
    return k

def https(v):
    u=urlsplit(clean(v,'HTTPS 来源链接',2048))
    need(u.scheme=='https' and u.hostname and not u.username and not u.password and not u.port and '\\' not in v,'需要无账号信息的 HTTPS 链接')
    return u

def encode(data):
    return json.dumps(data,ensure_ascii=False,sort_keys=True,allow_nan=False,separators=(',',':'))

def digest(data):
    return hashlib.sha256(encode(data).encode()).hexdigest()

def filehash(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda:f.read(1024*1024),b''): h.update(chunk)
    return h.hexdigest()

def safe_replace(path,data):
    path.parent.mkdir(parents=True,exist_ok=True)
    fd,name=tempfile.mkstemp(dir=path.parent,prefix='.writing-',suffix='.partial')
    try:
        with os.fdopen(fd,'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(name,path)
    finally:
        Path(name).unlink(missing_ok=True)

def dump(path,obj):
    safe_replace(path,(json.dumps(obj,ensure_ascii=False,indent=2,allow_nan=False)+'\n').encode())

def load(path):
    def keys(pairs):
        result={}
        for k,v in pairs:
            need(k not in result,'JSON 中有重复字段 '+k[:65])
            result[k]=v
        return result
    need(path.is_file() and path.stat().st_size<=64*1024*1024,'缺少数据文件或文件超过 64 MiB')
    return json.loads(path.read_text(encoding='utf-8-sig'),object_pairs_hook=keys,
                      parse_constant=lambda s:need(False,'JSON 中含有无效数字'))

def read_rows(path):
    if path.suffix.lower()=='.json':
        return load(path)
    if path.suffix.lower()=='.csv':
        with path.open(encoding='utf-8-sig',newline='') as f:
            reader=csv.DictReader(f)
            fields=reader.fieldnames or []
            rows=list(reader)
            need(fields and len(fields)==len(set(fields)) and all(None not in r for r in rows),'CSV 表头重复或列数不符')
            return rows
    need(path.suffix.lower()=='.xlsx','仅支持 .json、.csv 或 .xlsx')
    try:
        import openpyxl
    except ImportError:
        raise ValueError('读取 Excel 需 openpyxl，也可以导出 UTF-8 CSV') from None
    wb=openpyxl.load_workbook(path,read_only=True,data_only=False,keep_links=False)
    try:
        it=iter(wb.active.rows)
        headers=[str(c.value or '').strip() for c in next(it,[])]
        need(headers and all(headers) and len(headers)==len(set(headers)),'Excel 首行需唯一且非空的列名')
        rows=[]
        for line in it:
            if all(c.value is None for c in line):continue
            need(not any(c.data_type=='f' for c in line),'请将公式转为核对后的值再导入')
            for field,c in zip(headers,line):
                if re.search('id$|sku$|ordersn$|^apppackageno$|编号|单号|包裹号|商品号',field,re.I) and c.value is not None:
                    need(isinstance(c.value,str),'请将编号在导入前按文本存储，避免 Excel 舍入')
            rows.append({k:c.value if type(c.value) is bool else str(c.value) if c.value is not None else '' for k,c in zip(headers,line)})
        return rows
    finally:
        wb.close()

def write_table(path,rows,headers=None):
    from io import StringIO
    def cell(v):
        text=encode(v) if isinstance(v,(dict,list)) else '' if v is None else str(v)
        return "'"+text if text.lstrip().startswith(('=','+','-','@')) or re.fullmatch(r'\d{15,}',text) else text
    headers=headers or list(dict.fromkeys(k for row in rows for k in row))
    if not headers:return
    buf=StringIO(newline='')
    writer=csv.writer(buf)
    writer.writerow([cell(h) for h in headers])
    for row in rows:writer.writerow([cell(row.get(h)) for h in headers])
    safe_replace(path,buf.getvalue().encode('utf-8-sig'))

def write_book(path,rows,headers=None):
    headers=headers or list(dict.fromkeys(k for row in rows for k in row))
    if not headers:return None
    try:
        from openpyxl import Workbook
        from openpyxl.cell import WriteOnlyCell
        from openpyxl.styles import Font,PatternFill,Alignment
        from openpyxl.utils import get_column_letter
    except ImportError:return None
    from io import BytesIO
    wb=Workbook(write_only=True)
    ws=wb.create_sheet('运营明细')
    ws.freeze_panes='B2'
    ws.auto_filter.ref='A1:'+get_column_letter(len(headers))+str(len(rows)+1)
    for i,h in enumerate(headers,1):
        ws.column_dimensions[get_column_letter(i)].width=min(48,max(15,len(h)*2+6,24 if str(h).lower().endswith('id') else 18))
    def make(v,first=False):
        if isinstance(v,(dict,list)):v=encode(v)
        if isinstance(v,int) and abs(v)>=10**14:v=str(v)
        c=WriteOnlyCell(ws,value=v)
        if isinstance(v,str):c.data_type='s'
        if first:
            c.font=Font(name='Microsoft YaHei',color='FFFFFF',bold=True)
            c.fill=PatternFill('solid',fgColor='164F59')
        c.alignment=Alignment(vertical='center',wrap_text=True)
        return c
    ws.append([make(h,True) for h in headers])
    for r in rows:ws.append([make(r.get(h)) for h in headers])
    buf=BytesIO()
    wb.save(buf)
    safe_replace(path,buf.getvalue())
    return str(path)

class Context:
    def __init__(self, job, folder, root=None, online=False, approval=None, config=None):
        need(isinstance(job,dict),'任务单是一个 JSON 对象')
        need(type(job.get('example',False)) is bool,'example 需要 JSON 布尔值')
        self.job=job
        self.folder=Path(folder).resolve()
        self.base=Path(root or pro.ROOT/'运营台')
        self.online=online
        self.approval=approval
        self.config=config if config is not None else {}
        self.demo=job.get('example') is True
        self.action=tag(job['action'])
        self.request=tag(job['requestId'])
        self.key=digest(job)
        self.out=self.base/('示例' if self.demo else '任务')/(self.action+'-'+self.request+'-'+self.key[:10])
        self.out.mkdir(parents=True,exist_ok=True)
        self.files={}
        self.proof=None
        self.plan=None
        self.switch=None
        self.authorized=False
        self.ledger=self.base/('demo.sqlite3' if self.demo else 'receipts.sqlite3')
        need(not (self.demo and (self.online or self.approval)),'示例任务不连接任何外部服务')
        need(not self.approval or (self.online and re.fullmatch('[a-f0-9]{64}',self.approval)),'正式操作需要 --online 和有效的核对码')

    def path(self,rel):
        s=clean(rel,'本地路径',1024)
        need(not s.startswith(('\\\\','//')),'请使用本机文件')
        if s.startswith('@example/'):
            p=(pro.SKILL/'assets'/'operations'/s[9:]).resolve()
            need(p.is_relative_to((pro.SKILL/'assets'/'operations').resolve()),'示例文件不在示例目录')
        else:
            p=(self.folder/s).resolve()
        need(p.is_file(),'找不到文件 '+p.name)
        self.files[str(p)]=filehash(p)
        return p

    def rows(self,name,empty=False):
        data=self.job.get(name)
        if isinstance(data,str): data=read_rows(self.path(data))
        need(isinstance(data,list) and all(isinstance(r,dict) for r in data) and (empty or data),name+' 需要明细行或本地表格文件')
        return data

    def export(self,stem,rows,book=False):
        dump(self.out/(stem+'.json'),rows)
        write_table(self.out/(stem+'.csv'),rows)
        if book:write_book(self.out/(stem+'.xlsx'),rows)

    def authorize(self,switch,plan):
        """Bind permission to this exact plan and all imported source bytes."""
        self.authorized=False
        self.switch=switch
        self.plan=plan
        self.proof=digest({'action':self.action,'request':self.request,'data':self.key,'files':self.files,'plan':plan})
        if self.demo or not self.online:return False
        ref=self.out/'核对记录.json'
        if not self.approval:
            dump(ref,{'proof':self.proof,'at':now(),'switch':switch,'plan':plan})
            return False
        checkpoint=load(ref)
        need(checkpoint.get('proof')==self.proof and checkpoint.get('switch')==switch and
             0<=(stamp(now())-stamp(checkpoint['at'])).total_seconds()<=1800,'请重新预览。核对记录缺失、已过 30 分钟或内容发生变化')
        need(self.online and self.approval==self.proof,'任务、文件或执行计划已变化，请重新核对')
        need(self.config.get(switch) is True,'本机设置未开启「'+switch+'」')
        self.authorized=True
        return True

    def db(self):
        self.base.mkdir(parents=True,exist_ok=True)
        con=sqlite3.connect(self.ledger,timeout=10,isolation_level=None)
        con.execute('PRAGMA synchronous=FULL')
        con.execute('CREATE TABLE IF NOT EXISTS writes(identity TEXT PRIMARY KEY, body TEXT, task TEXT, result TEXT, changed TEXT)')
        return con

    def receipt(self,kind,identity):
        con=self.db()
        try:
            row=con.execute('SELECT body,task,result,changed FROM writes WHERE identity=?',(kind+':'+digest(identity),)).fetchone()
            if not row:return None
            return {'hash':row[0],'task':row[1],'result':json.loads(row[2]) if row[2] else None,'at':row[3]}
        finally:con.close()

    def once(self,kind,identity,payload,fn,*,guard=None):
        """Commit intent BEFORE the call. A crash, timeout or partial response never triggers a second write."""
        need(self.authorized and self.approval and self.approval==self.proof and self.online and not self.demo,'请先核对操作范围')
        need(all(Path(f).is_file() and filehash(Path(f))==h for f,h in self.files.items()),'已核对的原文件已改变，请重新预检')
        key=kind+':'+digest(identity)
        con=self.db()
        try:
            con.execute('CREATE TABLE IF NOT EXISTS pending (scope TEXT PRIMARY KEY, original TEXT, task TEXT)')
            con.execute('BEGIN IMMEDIATE')
            prior=self.receipt(kind,identity)
            if prior:
                need(prior['hash']==digest(payload),'同一对象已有不同操作，请先查原回执')
                need(prior['result'] is not None,'上次请求结果未知，请只读回查，禁止重复提交')
                return prior['result']
            try:
                if guard is not None:
                    scope=kind+':'+digest(guard)
                    held=con.execute('SELECT task FROM pending WHERE scope=?',(scope,)).fetchone()
                    need(not held,'相同商品的原操作结果未核实，请先回查原任务 '+(held[0] if held else ''))
                    con.execute('INSERT INTO pending VALUES (?,?,?)',(scope,key,self.request))
                con.execute('INSERT INTO writes VALUES(?,?,?,?,?)',(key,digest(payload),self.request,None,now()))
                con.execute('COMMIT')
            except sqlite3.IntegrityError:
                raise ValueError('其他进程已在处理该对象，请先查看回执') from None
            result=fn()
            need(isinstance(result,dict) and result,'回执不完整，请查询原任务')
            con.execute('BEGIN IMMEDIATE')
            con.execute('UPDATE writes SET result=?,changed=? WHERE identity=?',(encode(result),now(),key))
            if guard is not None and (result.get('verified') is True or result.get('explicitPriceRejection') is True):
                con.execute('DELETE FROM pending WHERE scope=? AND original=?',(scope,key))
            con.execute('COMMIT')
            return result
        finally:con.close()
