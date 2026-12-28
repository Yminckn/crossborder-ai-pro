// Exercise the actual automatic confirmation function in memory, without starting a collector.
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict'), vm=require('node:vm');
const base=path.join(__dirname,'../AI项目/选品程序');
const {prepareMetricStore,sixHourSales}=require(path.join(base,'sales-metrics.js'));
const source=fs.readFileSync(path.join(base,'collector/runner.js'),'utf8');
const fn=source.slice(source.indexOf('function checkAutomaticConfirmations('),source.indexOf('function refreshAutomaticConfirmations('));
assert.ok(fn.startsWith('function checkAutomaticConfirmations'));
const checkFn=new vm.Script(fn+'\ncheckAutomaticConfirmations(groups)');
const t=Date.now(), group='101';
const stamp=m=>new Date(t-m*60000).toISOString();
const product=(id,soldExact,m)=>({id,url:'https://example.org/'+id,soldExact,observedAt:stamp(m)});
const obs=(m,rows)=>({observedAt:stamp(m),sortMode:'newest',products:rows.map(([id,n])=>product(id,n,m))});
const samples=[obs(450,[['outside',1]]),obs(125,[['yes',10],['edge',1],['exclude',8],['drop',28]]),
  obs(3,[['outside',200],['yes',26],['edge',16],['exclude',35],['drop',1],['missing',null]])];
const groups=[{shop:{id:group},samples:[]}];
const live={[group]:{samples,schedule:{yes:{}}}};
const noop=()=>{};
const ctx={stopping:false,groups,live,confirmations:[],targets:[],state:{paused:true},autoConfirmationPolicy:{enabled:true,threshold:15,excluded:['101:exclude']},
  log:noop,prepareMetricStore,sixHourSales,isRemoved:()=>false,saveTargets:noop,ensureConfirmationSchedules:noop,applySchedulePolicy:noop,saveLive:noop,armConfirmed:noop};
assert.equal(checkFn.runInNewContext(ctx).length,0);
ctx.state.paused=false;
const ids=checkFn.runInNewContext(ctx);
assert.equal(ids.length,1);
assert.equal(ids[0].productId,'yes');
assert.equal(ids[0].metric.diff,16);
assert.equal(checkFn.runInNewContext(ctx).length,0);
console.log('PASS six-hour threshold, pause, exclusion, missing data, old samples, negative deltas and repeat checks');
