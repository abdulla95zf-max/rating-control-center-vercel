import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {noonObservation,noonComparisonReason,withoutNoonPrevious} from '../src/services/noon-observation.ts';
import {validateNoonPerformance,restrictNoonPerformance} from '../src/services/noon-performance.ts';
import {readNoonGrowth,readKeetaGrowth} from '../src/services/growth.ts';
import {attachSnapshotTrends,trendWindows} from '../src/services/lens-trends.ts';
// Synthetic data only.
const fixture=JSON.parse(fs.readFileSync('tests/fixtures/noon-performance-synthetic.json','utf8'));
const addDays=(d:string,n:number)=>new Date(Date.parse(d)+n*86400000).toISOString().slice(0,10);
const end=fixture.period.endDate as string,before=end+'T19:59:59.999Z',after=end+'T20:00:00.000Z';
const previousKeys=(value:unknown)=>JSON.stringify(value).match(/"[A-Za-z]*Previous":/g)??[];
const period={from:'2026-11-23',to:'2026-11-29',previousFrom:'2026-11-16',previousTo:'2026-11-22'};
const noonData=(observedAt:unknown)=>({state:'SUCCESS',snapshot:{observedAt,period:{startDate:period.from,endDate:period.to,comparisonStartDate:period.previousFrom,comparisonEndDate:period.previousTo},reports:[{scope:'STORE',restaurantId:'r',outletCode:'o',storeName:'Synthetic',dashboard:{startDate:period.from,endDate:period.to,comparisonStartDate:period.previousFrom,comparisonEndDate:period.previousTo,salesInsights:{mainInsights:{revenue:500,ordersCount:40},mainInsightsPrevious:{revenue:900,ordersCount:60}},customerInsights:{},operationInsights:{mainInsights:{lostOrders:1},mainInsightsPrevious:{lostOrders:7}}}}]}});

// @ts-ignore synthetic full-scope payloads
import {roster,payload as noonPayload} from './fixtures/noon-sales/fixture-tools.mjs';
test('observation uses the Dubai midnight boundary of each period and treats bad times as unknown',()=>{
 assert.equal(noonObservation('2026-11-29T19:59:59.999Z','2026-11-29'),'BEFORE_PERIOD_END');
 assert.equal(noonObservation('2026-11-29T20:00:00.000Z','2026-11-29'),'AFTER_PERIOD_END');
 assert.equal(noonObservation('2026-11-29T20:00:00Z','2026-11-29'),'AFTER_PERIOD_END');
 for(const bad of [undefined,null,'',0,'2026-11-30','2026-11-30T10:00:00','2026-11-30T10:00:00+04:00','2026-11-30T24:00:00Z','2027-02-30T10:00:00.000Z','later'])assert.equal(noonObservation(bad,'2026-11-29'),'UNKNOWN',String(bad));
 assert.equal(noonObservation(after,undefined),'UNKNOWN');assert.equal(noonObservation(after,'2026-02-30'),'UNKNOWN');
});
test('either comparison side observed too early or with an unknown end blocks the comparison',()=>{
 const at='2026-11-29T20:00:00.000Z';
 assert.equal(noonComparisonReason(at,{endDate:'2026-11-29',comparisonEndDate:'2026-11-22'}),null);
 assert.equal(noonComparisonReason(at,{endDate:'2026-11-30',comparisonEndDate:'2026-11-22'}),'OBSERVED_BEFORE_PERIOD_END');
 assert.equal(noonComparisonReason(at,{endDate:'2026-11-29',comparisonEndDate:'2026-11-30'}),'OBSERVED_BEFORE_PERIOD_END');
 assert.equal(noonComparisonReason(at,{endDate:'2026-11-29',comparisonEndDate:undefined}),'OBSERVATION_TIME_UNKNOWN');
 assert.equal(noonComparisonReason(undefined,{endDate:'2026-11-29',comparisonEndDate:'2026-11-22'}),'OBSERVATION_TIME_UNKNOWN');
});
test('saved report API keeps current values and omits every Previous block unless observed after period end',()=>{
 const late=validateNoonPerformance({...fixture,observedAt:after}),early=validateNoonPerformance({...fixture,observedAt:before});
 assert.equal(late.comparisonReason,null);assert.equal(early.comparisonReason,'OBSERVED_BEFORE_PERIOD_END');
 assert.ok(previousKeys(late.reports).length>0);assert.deepEqual(previousKeys(early.reports),[]);
 assert.deepEqual(early.reports,withoutNoonPrevious(late.reports));
 assert.equal(restrictNoonPerformance({state:'SUCCESS',snapshot:early},new Set(['FRBKBBM5NA'])).snapshot.comparisonReason,'OBSERVED_BEFORE_PERIOD_END');
 assert.throws(()=>validateNoonPerformance({...fixture,observedAt:undefined}));
});
test('Growth excludes early or unknown observations permanently and keeps current values',()=>{
 for(const [observedAt,reason] of [['2026-11-29T10:00:00.000Z','OBSERVED_BEFORE_PERIOD_END'],[undefined,'OBSERVATION_TIME_UNKNOWN'],['not a time','OBSERVATION_TIME_UNKNOWN']] as const)
  for(const now of ['2026-11-29T11:00:00Z','2026-11-30T11:00:00Z','2026-12-20T11:00:00Z']){
   const row:any=readNoonGrowth(noonData(observedAt),new Date(now)).rows[0];
   assert.equal(row.reason,reason);assert.equal(row.eligible,false);assert.equal(row.delta,null);assert.equal(row.deltaPercent,null);
   assert.deepEqual(row.current,{sales:500,orders:40});assert.deepEqual(row.previous,{sales:null,orders:null});assert.equal(row.previousAov,null);
   assert.ok(row.diagnostics.operations.every((m:any)=>m.previous===null));assert.equal(row.recommendation.code,'DATA_CHECK');
  }
 const row:any=readNoonGrowth(noonData('2026-11-29T20:00:00.000Z'),new Date('2026-11-30T11:00:00Z')).rows[0];
 assert.equal(row.eligible,true);assert.equal(row.delta,-400);assert.deepEqual(row.previous,{sales:900,orders:60});
});
test('Keeta Growth does not apply the Noon observation rule',async()=>{
 const data={state:'SUCCESS',snapshot:{periodFrom:period.from,periodTo:period.to,comparisonFrom:period.previousFrom,comparisonTo:period.previousTo,observedAt:'2026-11-29T10:00:00.000Z',shops:[{shopId:'1',business:{shop_income:500,shop_valid_order_num:40},businessComparison:{from:period.previousFrom,to:period.previousTo,sales:900,orders:60,verifiedBy:'SOURCE_CHANGE_RATIOS'}}]}};
 const row:any=(await readKeetaGrowth(data,{query:async()=>assert.fail('no history read')},new Date('2026-11-30T11:00:00Z'))).rows[0];
 assert.equal(row.eligible,true);assert.equal(row.delta,-400);
});
test('each weekly trend point is judged by its own observation; Keeta and Talabat points are untouched',async()=>{
 const pg=new PGlite();await pg.exec(`CREATE TABLE noon_performance_snapshots(period_from date,period_to date,observed_at timestamptz,created_at timestamptz,id uuid,payload jsonb);
 CREATE TABLE keeta_performance_snapshots(period_from date,period_to date,observed_at timestamptz,run_id text,account_key text,payload jsonb);`);
 const windows=trendWindows(period.to);
 // week 0 after end; week 1 missing time; week 2 (the previous side) observed on its last day; week 3 after end.
 const times=[addDays(windows[0]!.to,1)+'T08:00:00.000Z',undefined,windows[2]!.to+'T19:00:00.000Z',addDays(windows[3]!.to,1)+'T08:00:00.000Z'];
 for(const [i,w] of windows.entries()){
  const saved={...noonPayload({from:w.from,to:w.to,observedAt:times[i]??w.to+'T00:00:00.000Z'}),observedAt:times[i]};
  await pg.query('INSERT INTO noon_performance_snapshots VALUES($1,$2,$3,$3,$4,$5)',[w.from,w.to,times[i]??'2026-11-20T00:00:00Z','00000000-0000-4000-8000-00000000000'+i,JSON.stringify(saved)]);
  await pg.query('INSERT INTO keeta_performance_snapshots VALUES($1,$2,$3,$4,$5,$6)',[w.from,w.to,w.to+'T01:00Z','k'+i,'a',JSON.stringify({periodFrom:w.from,periodTo:w.to,shops:[{shopId:'1',business:{shop_income:100,shop_valid_order_num:25}}]})]);
 }
 const talabat={platform:'talabat',state:'EMPTY',rows:[]};
 const input={platforms:[talabat,{platform:'keeta',state:'SUCCESS',period,rows:[{identity:'KEETA;1',accountKey:'a'}]},{platform:'noon',state:'SUCCESS',period,rows:[{identity:'NOON;'+roster[0]!.join(';'),eligible:true,period,current:{sales:300,orders:30},previous:{sales:300,orders:30}}]}]};
 const result:any=await attachSnapshotTrends(input,{query:(q:any)=>pg.query(q.text,q.values)});
 const noon=result.platforms[2].rows[0].trend.weeks;
 assert.deepEqual(noon.map((w:any)=>w.complete),[true,false,false,true]);
 assert.deepEqual(noon.map((w:any)=>w.reason??null),[null,'METRICS_MISSING','METRICS_MISSING',null]);
 assert.equal(noon[2].sales,null);assert.equal(noon[2].orders,null);assert.equal(noon[2].basket,null);
 assert.deepEqual(result.platforms[1].rows[0].trend.weeks.map((w:any)=>w.complete),[true,true,true,true]);
 assert.equal(result.platforms[0],talabat);
 await pg.close();
});
test('Lens keeps current values visible, names the reason and shows no Previous comparison',()=>{
 const row=readNoonGrowth(noonData('2026-11-29T10:00:00.000Z'),new Date('2026-11-30T11:00:00Z')).rows[0];
 const context:any=vm.createContext({Intl,console,Map,Set});context.globalThis=context;
 for(const file of ['public/branch-story.js','public/branch-brief-view.js','public/branch-brief.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
 context.escapeHtml=String;
 const entry=context.BranchBriefCore.assess({platform:'noon',state:'SUCCESS',row},[{platform:'noon'}]);
 assert.equal(entry.valid,false);assert.equal(entry.change,null);assert.equal(entry.reason,'OBSERVED_BEFORE_PERIOD_END');
 const html=context.BranchBriefView.render({group:{brand:'Brand',branch:'Synthetic',entries:[entry]},entries:[entry],language:'en',ratingsHtml:'',reasons:{OBSERVED_BEFORE_PERIOD_END:'Observed before the period ended — partial'}});
 assert.match(html,/Observed before the period ended — partial/);assert.match(html,/Current period: <bdi>500<\/bdi> AED/);
 assert.doesNotMatch(html,/AED previously|bl2-sale-previous|<bdi>900<\/bdi>/);
});
test('Noon Performance page hides Previous values and series for early or unknown observations on every tab',()=>{
 const element=()=>({addEventListener(){},querySelector:()=>element(),set onclick(_:unknown){}});
 const main={innerHTML:'',querySelectorAll:()=>[]};
 const context:any=vm.createContext({Intl,Date,Map,Set,console,JSON,main,state:{tab:'noon-performance'},escapeHtml:String,storeIdentity:(r:any)=>({displayName:r.storeName,branch:r.storeName}),BranchLabels:{full:String},ago:()=>'now',formatTime:String,refreshState:{querySelector:()=>({})},document:{getElementById:()=>element()},setTimeout,clearTimeout,noonSessionWarning:()=>''});
 context.globalThis=context;
 for(const file of ['public/noon-performance.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
 const render=(snapshot:unknown,view:string)=>{context.snapshot=snapshot;vm.runInContext(`noonPerformanceState.cache={state:'SUCCESS',snapshot,request:{status:'COMPLETE'}};noonPerformanceState.view='${view}';paintNoonPerformance()`,context);return main.innerHTML;};
 const kpis=(html:string)=>[...html.matchAll(/<strong class="kpi-value">([^<]*)<\/strong>/g)].map(m=>m[1]);
 const series=(html:string)=>[...html.matchAll(/data-points="(.*?)" tabindex/g)].map(m=>JSON.parse(m[1]!).filter((p:any)=>p.day).map((p:any)=>[p.day,p.v]));
 for(const view of ['sales','customers','operations']){
  const early=render(validateNoonPerformance({...fixture,observedAt:before}),view);
  assert.match(early,/Observed before the period ended — partial\. Comparison hidden\./,view);
  assert.doesNotMatch(early,/Previous(?! month)|compared with|np-series-previous|Observed after period end/,view);
  const unknown=render({...validateNoonPerformance({...fixture,observedAt:after}),comparisonReason:undefined},view);
  assert.match(unknown,/Observation time unknown\. Comparison hidden\./,view);assert.doesNotMatch(unknown,/Previous(?! month)|compared with/,view);
  const late=render(validateNoonPerformance({...fixture,observedAt:after}),view);
  assert.match(late,/compared with .* · Observed after period end/,view);assert.match(late,/ · Previous [\d—]/,view);
  assert.doesNotMatch(late,/Comparison hidden/,view);
  assert.ok(kpis(early).length>0,view);assert.deepEqual(kpis(early),kpis(late),view);assert.deepEqual(series(early),series(late),view);
  if(view!=='customers')assert.ok(series(early).length>0,view);
 }
});

// Independent of withoutNoonPrevious: walk both payloads and compare every observed leaf.
const leaves=(value:any,path:string[]=[],out=new Map<string,unknown>())=>{if(value&&typeof value==='object'){for(const [k,v] of Object.entries(value))leaves(v,[...path,k],out);}else out.set(path.join('.'),value);return out;};
const isPrevious=(path:string)=>path.split('.').some(k=>k.endsWith('Previous'));
test('removing Previous never removes or alters a current observed value',()=>{
 const late=leaves(validateNoonPerformance({...fixture,observedAt:after}).reports),early=leaves(validateNoonPerformance({...fixture,observedAt:before}).reports);
 const current=[...late].filter(([path])=>!isPrevious(path));
 assert.ok(current.length>1000);assert.ok([...late.keys()].some(isPrevious));
 assert.equal(early.size,current.length);
 for(const [path,value] of current){assert.ok(early.has(path),path);assert.equal(early.get(path),value,path);}
});
test('Growth keeps every current value and current diagnostic of an excluded row',()=>{
 const now=new Date('2026-11-30T11:00:00Z');
 const late:any=readNoonGrowth(noonData('2026-11-29T20:00:00.000Z'),now).rows[0],early:any=readNoonGrowth(noonData('2026-11-29T19:59:59.999Z'),now).rows[0];
 assert.deepEqual(early.current,late.current);assert.equal(early.aov,late.aov);
 const observed=(row:any)=>({funnel:row.diagnostics.funnel.stages.map((m:any)=>[m.code,m.current]),operations:row.diagnostics.operations.map((m:any)=>[m.code,m.current]),evidence:row.diagnostics.evidence.metrics.map((m:any)=>[m.code,m.current])});
 assert.deepEqual(observed(early),observed(late));assert.ok(observed(early).operations.some(([,v]:any)=>v!==null));
});
test('Performance, Growth and Lens give the same reason and wording for a failure on either side',()=>{
 const label={OBSERVED_BEFORE_PERIOD_END:'Observed before the period ended — partial',OBSERVATION_TIME_UNKNOWN:'Observation time unknown'} as const;
 for(const file of ['public/growth.js','public/data-audit.js'])for(const [code,text] of Object.entries(label))assert.ok(fs.readFileSync(file,'utf8').includes(code+":'"+text+"'"),file+' '+code);
 for(const file of ['public/data-trust.js','public/branch-brief.js','public/lens-trends.js','public/noon-performance.js'])for(const text of Object.values(label))assert.ok(fs.readFileSync(file,'utf8').includes(text),file+' '+text);
 const context:any=vm.createContext({console,Map,Set});context.globalThis=context;vm.runInContext(fs.readFileSync('public/branch-brief.js','utf8'),context);
 const at='2026-11-29T20:00:00.000Z';
 const cases=[
  {observedAt:at,endDate:'2026-11-29',comparisonEndDate:'2026-11-22',reason:null},
  {observedAt:at,endDate:'2026-11-30',comparisonEndDate:'2026-11-22',reason:'OBSERVED_BEFORE_PERIOD_END'},
  {observedAt:at,endDate:'2026-11-29',comparisonEndDate:'2026-11-30',reason:'OBSERVED_BEFORE_PERIOD_END'},
  {observedAt:undefined,endDate:'2026-11-29',comparisonEndDate:'2026-11-22',reason:'OBSERVATION_TIME_UNKNOWN'},
  {observedAt:at,endDate:'2026-11-29',comparisonEndDate:undefined,reason:'OBSERVATION_TIME_UNKNOWN'},
 ];
 for(const c of cases){
  const performance=noonComparisonReason(c.observedAt,c);
  const data=noonData(c.observedAt);Object.assign(data.snapshot.period,{endDate:c.endDate,comparisonEndDate:c.comparisonEndDate});
  const row:any=readNoonGrowth(data,new Date('2026-11-30T11:00:00Z')).rows[0];
  const lens=context.BranchBriefCore.assess({platform:'noon',state:'SUCCESS',row},[{platform:'noon'}]);
  assert.equal(performance,c.reason);
  // Growth may add its own period rules, but never overrides an observation-time failure.
  if(c.reason){assert.equal(row.reason,c.reason);assert.equal(lens.reason,c.reason);assert.equal(lens.valid,false);assert.deepEqual(row.previous,{sales:null,orders:null});}
  else assert.equal(lens.valid,row.eligible);
 }
});
