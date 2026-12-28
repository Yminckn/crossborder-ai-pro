from pro import *
def defaults():
    return {'sourceDir':str(LIB),'workbenchRoot':str(VIDEO),'products':{},'history':[],'markets':{},
       'defaults':{'market':'us','channel':'business','generationMode':'per-request','allowOneGeneration':False,
       'review':'technical','postProcessing':'original','size':'720x1280','tz':'America/Los_Angeles',
       'hours':list(range(9,23)),'dailyPerAccount':3,'latestMinute':1320,'minGapMin':90,'jitterMin':0,
       'accountMode':'rotate','allowedUsernames':[],'replacements':{},'musicDefault':False,'titleTemplate':'{title}'}}
def dispatch(args,cfg,env):
    cmd,opts=args.operation,args.arguments
    require(cmd in ('list','choices','lookup','rehearse','status','failures','accounts','write','approve-writer','remember','generate','publish'),'未知操作')
    prefs=read(DISP/'preferences.json')
    require(Path(prefs['workbenchRoot']).resolve()==VIDEO.resolve() and Path(prefs['sourceDir']).resolve()==LIB.resolve(),'工作区路径与偏好文件不符')
    if cmd in ('write','approve-writer','remember','generate','publish','accounts'):
        require(args.confirm==cmd,'须先获得对应授权，然后在 dispatch 前加 --confirm '+cmd)
    if cmd=='write':
        require(read(DISP/'agy写稿模型顺序.json'),'请先填写 agy写稿模型顺序.json')
        need('agy')
        require(not any(v.startswith('--trial-dir') for v in opts),'试稿只允许在此工作区进行')
    if cmd in ('generate','publish'):
        require(len([v for v in opts if v.startswith('--market')])<=1 and not any(v.startswith('--market=') for v in opts),'市场参数仅能使用一次 --market 国家代码')
        require(not any(v.startswith('--request=') for v in opts),'使用 --request 原任务编号')
        require('--request' in opts and opts and re.fullmatch(r'S[A-Za-z0-9_-]+',opts[0]),'请传完整 S 编号和 --request 原任务编号')
        require('--retry' not in opts and not any(v.startswith(('--generate-only','--entries','--detach','--retry','--count')) for v in opts),'此入口每次仅执行一份定稿，不接受批量、强制重试或跳过等待')
        require(not any(v.startswith('--account') for v in opts),'账号范围从本机设置读取')
        require(opts.count('--request')==1 and opts.index('--request')+1<len(opts),'请传入唯一的批次号')
        job=opts[opts.index('--request')+1]
        require(re.fullmatch(r'[a-zA-Z0-9_-]{1,100}',job),'批次号仅限英文字母、数字、连字符和下划线')
        previous=DISP/'runs/requests'/(hashlib.sha256(job.encode('utf8')).hexdigest()+'.json')
        if cmd=='generate':
            require(cfg.get('允许付费出片') is True,'付费出片开关关闭。先核对本次费用和模型。')
        elif cmd=='publish':
            require(previous.is_file(),'请先用 generate 完成并审核该成片。发布不会代为下单')
            entries=read(previous)['entries']
            require(len(entries)==1 and re.fullmatch(r'LT-[0-9A-F]{16}',entries[0]['traceCode']),'无可复用的单条任务')
            rec=read(DISP/'runs/live'/entries[0]['traceCode']/'record.json')
            require(rec.get('production',{}).get('approved') and not rec['production'].get('simulated') and rec.get('scriptId')==opts[0],'没有可复用的已审核成片')
        if cmd=='publish':
            require(cfg.get('允许平台发布') is True,'平台发布开关关闭')
            market=str(rec.get('profile',{}).get('market','')).lower()
            require(market in ('us','de','fr','it','es') and not rec.get('publishBlocked'),'成片缺少目标市场或未通过审核')
            if '--market' in opts:
                m=opts.index('--market')
                require(m+1<len(opts) and opts[m+1].lower()==market,'指定市场与成片不一致')
            names=cfg.get('各站发布账号',{}).get(market) or (cfg.get('允许发布的美区账号') if market=='us' else [])
            require(type(names)==list and names and all(isinstance(x,str) and re.fullmatch(r'@?[\w.]+',x) for x in names),'请先按成片国家指定各站发布账号白名单')
            require(not any(v.startswith('--account') for v in opts),'账号范围从本机设置读取')
            opts+=['--accounts',','.join(names)]
        else: opts.append('--generate-only')
        cmd='publish'
    if cmd in ('rehearse','publish'):
        for tool in ['bun','ffmpeg','ffprobe']:need(tool)
    return execute([need('node'),'dispatch.mjs',cmd,*opts],DISP,env)

def business():
    if sys.argv[1:2]==['ops']:
        from operations import main as operations_main
        return operations_main(sys.argv[2:])
    p=argparse.ArgumentParser(description='跨境 AI 总控 · GPT 对话工具',allow_abbrev=False)
    p.add_argument('--confirm',help='仅在明确获准后，提供本次操作名')
    sub=p.add_subparsers(dest='action',required=True)
    for n in ['init','check','overview','settings','erp-login','erp-sync']:sub.add_parser(n)
    sub.add_parser('start').add_argument('service',choices=['watch','erp','video'])
    a=sub.add_parser('dispatch');a.add_argument('operation');a.add_argument('arguments',nargs=argparse.REMAINDER)
    a=sub.add_parser('product');a.add_argument('id');a.add_argument('--request',required=True);a.add_argument('--market',default='US');a.add_argument('--platform',required=True);a.add_argument('--seconds',required=True,type=int);a.add_argument('--requirements',default='');a.add_argument('--source-json',type=Path);a.add_argument('--image',action='append',type=Path,default=[])
    a.add_argument('--local-only',action='store_true')
    a=sub.add_parser('listing');a.add_argument('source',help='美区 19 位来源商品号');m=a.add_mutually_exclusive_group();m.add_argument('--apply',action='store_true');m.add_argument('--collect-only',action='store_true');a.add_argument('--resume',action='store_true');a.add_argument('--shop')
    a=sub.add_parser('decision');a.add_argument('source');a.add_argument('--same');a.add_argument('--review-id',required=True);a.add_argument('--reply-ref',required=True)
    args=p.parse_args()
    op=args.action
    if op=='init':return init()
    if op=='check':return check()
    if op=='overview':return overview()
    cfg=check_workspace();env=environment(cfg)
    if op=='settings':os.startfile(str(ROOT));return
    if op=='start':return start_service(args.service)
    if op=='dispatch':return dispatch(args,cfg,env)
    if op=='erp-login':
        require(free(29228),'专用登录窗口已打开或端口被占用')
        profile=ERP/'.runtime/chrome-profile'
        profile.mkdir(parents=True,exist_ok=True)
        subprocess.Popen([need('chrome'),'--user-data-dir='+str(profile),'--remote-debugging-port=29228','--remote-debugging-address=127.0.0.1','--no-first-run','https://erp.91miaoshou.com/'],env=env)
        print('请在专用窗口登录自己的妙手，授权同步后关闭该窗口。');return
    if op=='erp-sync':
        require(args.confirm=='erp-sync','首次连接需要本人授权')
        return execute([*PY,'scripts/ui_api.py','sync'],ERP,env)
    ready()
    if op=='product':
        require(args.market.upper() in ['US','DE','FR','IT','ES'],'只支持美、德、法、意、西')
        args.market=args.market.upper()
        argv=[*PY,'dispatch_product.py',args.id,'--request',args.request,'--market',args.market,'--platform',args.platform,'--seconds',str(args.seconds),'--requirements',args.requirements]
        if args.source_json:argv+=['--source-json',str(args.source_json.resolve(strict=True)),*(['--local-only'] if args.local_only else [])]
        else:erp_identity()
        for f in args.image:argv+=['--image',str(f.resolve(strict=True))]
        return execute(argv,GATE,env)
    require(re.fullmatch('[0-9]{19}',args.source),'请使用美区 19 位来源号')
    require(env['CB_SHOP_NAME'] and all(re.fullmatch('[0-9]{1,25}',env[k]) for k in ('CB_MIAO_SHOP','CB_PLATFORM_SHOP')),'请先设置两个店铺编号和准确的店铺名称')
    argv=[*PY,'confirmed_batch.py']
    if op=='decision':
        require(args.confirm=='decision','需用户明确回复同款或新品')
        if args.same:require(re.fullmatch('[0-9]{19}',args.same),'对照商品编号无效')
        argv+=(['--confirm-same',args.source,args.same] if args.same else ['--confirm-new',args.source])
        argv+=['--review-id',args.review_id,'--reply-ref',args.reply_ref]
    else:
        if args.collect_only:
            require(cfg.get('允许采集到妙手') is True and args.confirm=='collect' and args.shop==env['CB_MIAO_SHOP'],'仅采集也会写入采集箱，请核对店铺并确认 collect')
            env.update(CB_COMMIT='1',CB_COLLECT_ONLY='1',CB_SHEET='0')
        elif args.apply:
            require(cfg.get('允许真实上架和促销') is True and args.confirm=='listing' and args.shop==env['CB_MIAO_SHOP'],'须明确授权采集、上架、定价、促销及所选同步，核对 --shop 并开启本机设置')
            if env['CB_SHEET']=='1':
                require(env['CB_BOOK'] and env['CB_TAB'],'请指定飞书表和工作表')
                need('lark-cli')
            from ops2.core import amount,money
            env.update(CB_COMMIT='1',CB_REQUIRE_COST='1',CB_MIN_MARGIN_USD=money(amount(cfg['最低单件利润USD'],'最低单件利润')))
        else:argv+=['--review-only']
        argv+=(['--resume',args.source] if args.resume else ['--link','https://shop.tiktok.com/us/pdp/'+args.source])
    return execute(argv,GATE,env)
