// Exercise the actual automatic confirmation function in memory, without starting a collector.
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict'), vm=require('node:vm');
const base=path.join(__dirname,'../AI项目/选品程序');
const {prepareMetricStore,sixHourSales}=require(path.join(base,'sales-metrics.js'));
const {applySchedulePolicy,updateSchedule}=require(path.join(base,'collector/schedule.js'));
// Load the collector's real policy with an empty in-memory store.
const targetCode=fs.readFileSync(path.join(base,'collector/targets.js'),'utf8');
function policy(stored){
  const mod={exports:{}};
  vm.runInNewContext(targetCode,{module:mod,require(name){
    assert.equal(name,'./store');
    return {readJson:()=>({autoConfirmationPolicy:stored})};
  }});
  return mod.exports.loadAutoConfirmationPolicy();
}
const defaults=policy();
assert.equal(defaults.enabled,true);
assert.equal(defaults.threshold,10);
assert.equal(defaults.comparison,'>');
assert.equal(defaults.windowMs,6*60*60*1000);
assert.equal(policy({threshold:18}).threshold,18);
const source=fs.readFileSync(path.join(base,'collector/runner.js'),'utf8');
const fn=source.slice(source.indexOf('function checkAutomaticConfirmations('),source.indexOf('function refreshAutomaticConfirmations('));
assert.ok(fn.startsWith('function checkAutomaticConfirmations'));
const checkFn=new vm.Script(fn+'\ncheckAutomaticConfirmations(groups)');
const t=Date.now(), group='101';
const stamp=m=>new Date(t-m*60000).toISOString();
const product=(id,soldExact,m)=>({id,url:'https://example.org/'+id,soldExact,observedAt:stamp(m)});
const obs=(m,rows)=>({observedAt:stamp(m),sortMode:'newest',products:rows.map(([id,n])=>product(id,n,m))});
const samples=[obs(450,[['outside',1]]),obs(125,[['yes',10],['edge',1],['exclude',8],['drop',28]]),
  obs(3,[['outside',200],['yes',21],['edge',11],['exclude',35],['drop',1],['missing',null]])];
const groups=[{shop:{id:group},samples:[]}];
const live={[group]:{samples,schedule:{yes:{},edge:{}}}};
const noop=()=>{};
const ctx={stopping:false,groups,live,confirmations:[],targets:[],state:{paused:true},autoConfirmationPolicy:policy({excluded:['101:exclude']}),
  log:noop,prepareMetricStore,sixHourSales,isRemoved:()=>false,saveTargets:noop,ensureConfirmationSchedules:noop,applySchedulePolicy,saveLive:noop,armConfirmed:noop};
assert.equal(checkFn.runInNewContext(ctx).length,0);
ctx.state.paused=false;
const ids=checkFn.runInNewContext(ctx);
assert.equal(ids.length,1);
assert.equal(ids[0].productId,'yes');
assert.equal(ids[0].metric.diff,11);
const schedule=live[group].schedule;
assert.equal(schedule.edge.confirmed,false);
assert.equal(schedule.yes.confirmed,true);
assert.equal(schedule.edge.intervalMs,30*60000);
assert.equal(schedule.yes.intervalMs,10*60000);
const rows=['yes','edge'].map(id=>({id,soldExact:24,confirmed:schedule[id].confirmed,confirmedAt:schedule[id].confirmedAt}));
updateSchedule(schedule,{sessionId:'offline',round:1,observedAt:stamp(0),products:rows});
assert.equal(Date.parse(schedule.edge.nextCheckAt)-t,30*60000);
assert.equal(Date.parse(schedule.yes.nextCheckAt)-t,10*60000);
assert.equal(checkFn.runInNewContext(ctx).length,0);
console.log('PASS 6h +10 stays ordinary (30 min), +11 confirmed (10 min), pauses, exclusions, missing data, old samples, negative deltas and repeat checks');
