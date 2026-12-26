import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {talabatZeroOrderDay,growthNumber,growthRow,readTalabatGrowth,readKeetaGrowth,readNoonGrowth,fetchGrowth} from '../src/services/growth.ts';
import {createCloudHandler} from '../src/cloud-api.ts';
import {scopeKeetaSnapshot} from '../src/services/keeta-snapshot-scope.ts';
const now=new Date('2026-10-07T09:00:00Z'),p={from:'2026-09-30',to:'2026-10-06',previousFrom:'2026-09-23',previousTo:'2026-09-29'};
const rows=()=>Array.from({length:14},(_,i)=>({source_key:'source',report_date:new Date(Date.parse('2026-09-23')+i*86400000).toISOString().slice(0,10),store_id:'1',present:true,orders:i<7?'20':'10',sales:i<7?'1200':'500'}));
test('Overview sales cards explain source failures independently of live ratings',()=>{
 const context=vm.createContext({Intl,storeIdentity:()=>({}),escapeHtml:(v:any)=>String(v)});vm.runInContext(fs.readFileSync('public/growth.js','utf8'),context);
 const html=vm.runInContext("grPriorityCard({platform:'talabat',state:'ERROR',errorCode:'HISTORY_READ_TIMEOUT',rows:[]})",context);
 assert.match(html,/history took too long/);assert.match(html,/independent of live ratings/);assert.match(html,/Open Growth to inspect or retry/);assert.doesNotMatch(html,/gr-negative/);
 const incomplete=vm.runInContext("grPriorityCard({platform:'talabat',state:'SUCCESS',rows:[{eligible:false,reason:'CURRENT_DAYS_MISSING',name:'Kabab Fareej — Ajman'}]})",context);
 assert.match(incomplete,/Current week has missing days/);assert.doesNotMatch(incomplete,/No comparable declines/);
});
const talabat=()=>({state:'SUCCESS',reportDate:p.to,receivedAt:now.toISOString(),rows:[{storeId:'1',storeName:'Kabab Fareej — Barsha',present:true,values:{'Successful Orders':'10','Gross Sales':'500'}}]});

test('Talabat caches transferable rows without copying driver parser functions',async()=>{
 let reads=0;const db={query:async()=>{reads++;return {rows:rows(),_parsers:[()=>0]};}};
 assert.equal((await readTalabatGrowth(talabat(),db,now)).rows[0].delta,-4900);
 assert.equal((await readTalabatGrowth(talabat(),db,now)).rows[0].delta,-4900);assert.equal(reads,1);
});
test('Keeta direct historical comparison removes dependency on an old snapshot and stays scoped',async()=>{
 const comparison={from:p.previousFrom,to:p.previousTo,sales:8029,orders:110,verifiedBy:'SOURCE_CHANGE_RATIOS'};
 const data:any={state:'SUCCESS',snapshot:{periodFrom:p.from,periodTo:p.to,comparisonFrom:p.previousFrom,comparisonTo:p.previousTo,observedAt:now.toISOString(),accountCoverage:{included:['kabab-fareej'],missing:[]},shops:[{shopId:'1',business:{shop_income:'10,183.50',shop_valid_order_num:'130'},businessComparison:comparison},{shopId:'2',shopName:'Forbidden',businessComparison:comparison}]}};
 data.snapshot=scopeKeetaSnapshot(data.snapshot,new Set(['1']));
 const result=await readKeetaGrowth(data,{query:async()=>assert.fail('No historical database read needed')},now);
 assert.equal(result.rows.length,1);assert.equal(result.rows[0].previous.sales,8029);assert.equal(result.rows[0].ordersDelta,20);assert.equal(result.rows[0].delta,2154.5);assert.ok(!JSON.stringify(result).includes('Forbidden'));
 for(const invalid of [{...comparison,from:'2026-09-24'},{...comparison,verifiedBy:'ESTIMATE'},{...comparison,orders:110.5}]){
  data.snapshot.shops[0].businessComparison=invalid;
  const missing=await readKeetaGrowth(data,{query:async()=>({rows:[]})},now);
  assert.equal(missing.rows[0].eligible,false);
 }
});
test('Growth parses sales without interpreting unknowns as zero',()=>{for(const v of [null,undefined,'','AED 100','10%','1,2','-2','Infinity'])assert.equal(growthNumber(v),null);assert.equal(growthNumber('1,250.25'),1250.25);assert.equal(growthNumber(0),0);});
test('Growth decomposition reconciles changes, zero baseline does not invent percentage',()=>{const r=growthRow('id','name',p,{sales:500,orders:10},{sales:1200,orders:20});assert.equal(r.delta,-700);assert.equal(r.orderEffect!+r.basketEffect!,r.delta);assert.equal(r.aov,50);assert.equal(r.ordersDelta,-10);const first=growthRow('id','name',p,{sales:500,orders:10},{sales:0,orders:0});assert.equal(first.deltaPercent,null);assert.equal(first.orderEffect,null);assert.equal(first.eligible,true);const closed=growthRow('id','name',p,{sales:0,orders:0},{sales:500,orders:10});assert.equal(closed.delta,-500);assert.equal(closed.aov,null);assert.equal(growthRow('id','name',p,{sales:20,orders:0},{sales:10,orders:1}).eligible,false);});
test('Talabat requires fourteen distinct valid daily branch observations and verifies controlling source',async()=>{const data=rows(),db={query:async(q:any)=>{assert.deepEqual(q.values,[['1'],'2026-09-23','2026-10-06']);return {rows:data};}};let result=await readTalabatGrowth(talabat(),db,now);assert.equal(result.rows[0].delta,-4900);assert.equal(result.rows[0].current.sales,3500);data.splice(0,1);result=await readTalabatGrowth(talabat(),{query:db.query},now);assert.equal(result.rows[0].reason,'PREVIOUS_DAYS_MISSING');assert.equal(result.rows[0].previous.sales,null);assert.equal(result.rows[0].delta,null);const ambiguous=[...rows(),...rows().map(r=>({...r,source_key:'other'}))];await assert.rejects(readTalabatGrowth(talabat(),{query:async()=>({rows:ambiguous})},now),/SOURCE_AMBIGUOUS/);const wrong=rows().map(r=>({...r,sales:'99'}));await assert.rejects(readTalabatGrowth(talabat(),{query:async()=>({rows:wrong})},now),/SOURCE_UNCONFIRMED/);});
test('Keeta uses exact previous week and scoped IDs, never substitutes overlapping rolling snapshots',async()=>{const current={state:'SUCCESS',snapshot:{periodFrom:p.from,periodTo:p.to,comparisonFrom:p.previousFrom,comparisonTo:p.previousTo,observedAt:now.toISOString(),shops:[{shopId:'1',shopName:'Kabab Fareej — Barsha',business:{shop_income:'500',shop_valid_order_num:'10'}}]}};const result=await readKeetaGrowth(current,{query:async(q:any)=>{assert.deepEqual(q.values,[p.previousFrom,p.previousTo]);return {rows:[{payload:{periodFrom:p.previousFrom,periodTo:p.previousTo,shops:[{shopId:'1',business:{shop_income:'1200',shop_valid_order_num:'20'}},{shopId:'2',shopName:'Forbidden',business:{shop_income:'90000',shop_valid_order_num:'50'}}]}}]};}},now);assert.equal(result.rows.length,1);assert.equal(result.rows[0].delta,-700);assert.ok(!JSON.stringify(result).includes('Forbidden'));const missing=await readKeetaGrowth(current,{query:async()=>({rows:[]})},now);assert.equal(missing.rows[0].reason,'PREVIOUS_REPORT_MISSING');assert.equal(missing.rows[0].delta,null);});
test('Noon uses store dashboard sales and actual comparison dates, excludes partial, stale or unequal periods',()=>{const data:any={state:'SUCCESS',snapshot:{period:{startDate:p.from,endDate:p.to,comparisonStartDate:p.previousFrom,comparisonEndDate:p.previousTo},observedAt:now.toISOString(),reports:[{scope:'BRAND',dashboard:{}},{scope:'STORE',restaurantId:'R1',outletCode:'O1',storeName:'Branch',dashboard:{salesInsights:{mainInsights:{ordersCount:10,revenue:500},mainInsightsPrevious:{ordersCount:20,revenue:1200}}},items:[{revenue:99999}]}]}};assert.equal(readNoonGrowth(data,now).rows[0].delta,-700);data.snapshot.period.endDate='2026-10-07';assert.equal(readNoonGrowth(data,now).rows[0].eligible,false);data.snapshot.period.endDate=p.to;data.snapshot.observedAt='2026-10-03T09:00:00Z';assert.equal(readNoonGrowth(data,now).rows[0].reason,'OBSERVED_BEFORE_PERIOD_END');data.snapshot.observedAt=now.toISOString();assert.equal(readNoonGrowth(data,new Date('2026-10-09T10:00:00Z')).rows[0].reason,'COLLECTION_STALE');});
test('Growth scopes before comparing and isolates failed platforms without leaking errors',async()=>{const user:any={role:'viewer'},calls:string[]=[];const result=await fetchGrowth(user,{NOON_RATINGS_ENABLED:'false'},fetch,{now,db:{query:async(q:any)=>{assert.deepEqual(q.values[0],['1']);return {rows:rows()};}},talabat:async()=>({...talabat(),rows:[...talabat().rows,{storeId:'2'}]}),scopeTalabat:async(d:any,u:any)=>{assert.equal(u,user);calls.push('scoped');return {...d,rows:d.rows.filter((r:any)=>r.storeId==='1')};},keeta:async()=>{throw Error('SECRET_SESSION');},noon:async()=>assert.fail('disabled Noon must not be fetched')});assert.deepEqual(calls,['scoped']);assert.equal(result.platforms[0].rows.length,1);assert.equal(result.platforms[1].state,'ERROR');assert.equal(result.platforms[2].state,'DISABLED');assert.ok(!JSON.stringify(result).includes('SECRET_SESSION'));});
test('Growth UI gross-decline denominator does not net off growth and null percentages sort last',()=>{const context=vm.createContext({Intl,escapeHtml:(v:any)=>String(v)});vm.runInContext(fs.readFileSync('public/growth.js','utf8'),context);context.rows=[growthRow('1','one',p,{sales:500,orders:10},{sales:1000,orders:20}),growthRow('2','two',p,{sales:900,orders:10},{sales:500,orders:10}),growthRow('3','three',p,{sales:100,orders:2},{sales:0,orders:0}),growthRow('4','four',p,{sales:null,orders:null},{sales:10000,orders:100})];assert.equal(vm.runInContext('GrowthCore.summary(rows).loss',context),500);assert.equal(vm.runInContext('GrowthCore.summary(rows).current-GrowthCore.summary(rows).previous',context),0);assert.equal(vm.runInContext('GrowthCore.summary(rows).excluded',context),1);assert.equal(vm.runInContext("GrowthCore.sort(rows.filter(r=>r.eligible),'percent').at(-1).identity",context),'3');});
test('Growth endpoint requires authentication and rejects extra query parameters before loading data',async()=>{const request:any={method:'GET',url:'/api/dashboard/performance/latest?dataset=growth',headers:{}};let body='';const response:any={statusCode:0,setHeader(){},end(v:string){body=v;}};await createCloudHandler('performance',{},fetch,async(_req,res)=>{res.statusCode=401;res.end('{}');return null;})(request,response);assert.equal(response.statusCode,401);request.url+='&date=2026-10-06';await createCloudHandler('performance',{},fetch,async()=>({role:'admin'} as any))(request,response);assert.equal(response.statusCode,400);assert.match(body,/Invalid Growth/);});

const noOrders=()=>({present:true,raw_present:true,sales:null,orders:null,metrics:{'Placed an order':'0','Impressions':'1714','Scheduled Open Time (Minutes)':'719.98'},raw_metrics:{...Object.fromEntries(['Gross Sales','Successful Orders','Orders count','Cancelled Orders','Online Sales','Cash Sales','Delivery Sales','Pickup Sales','Online Orders','Cash Orders','Delivery Orders','Pickup Orders','Pro Orders','Pro Revenue','Items count'].map(k=>[k,null])),'Placed an order':'0','Impressions':'1714','Viewed your menu':'83','Scheduled Open Time (Minutes)':'719.9833333333333'}});
test('Confirmed Talabat no-order pattern counts as a daily zero only in Growth',async()=>{
 const history:any[]=rows();history[10]={...history[10],...noOrders()};const before=JSON.stringify(history);
 const result=await readTalabatGrowth(talabat(),{query:async()=>({rows:history})},now);
 assert.equal(result.rows[0].eligible,true);assert.equal(result.rows[0].current.sales,3000);assert.equal(result.rows[0].current.orders,60);assert.equal(JSON.stringify(history),before);
});
test('Talabat zero-day rule excludes absent, partial, contradictory and unobserved rows',()=>{
 assert.equal(talabatZeroOrderDay(noOrders()),true);
 for(const change of [{raw_present:false},{raw_metrics:null},{metrics:null},{sales:'100'},{orders:'1'}])assert.equal(talabatZeroOrderDay({...noOrders(),...change}),false);
 for(const change of [{'Placed an order':null},{'Placed an order':'1'},{'Orders count':'1'},{'Cancelled Orders':'1'},{'Cash Sales':'10'},{'Cash sales':'10'},{'Online sales':'5'},{'Online Orders':'bad'},{'Scheduled Open Time (Minutes)':'0'},{'Impressions':null,'Viewed your menu':null}])assert.equal(talabatZeroOrderDay({...noOrders(),raw_metrics:{...noOrders().raw_metrics,...change}}),false);
});
test('Incomplete Talabat row stays excluded when no-order evidence is absent',async()=>{
 const history:any[]=rows();history[10]={...history[10],sales:null,orders:null};
 const result=await readTalabatGrowth(talabat(),{query:async()=>({rows:history})},now);assert.equal(result.rows[0].reason,'CURRENT_DAYS_MISSING');
});

test('Null keys omitted by SQL projection still use complete raw no-order evidence',()=>{
 const r=noOrders();assert.equal(Object.hasOwn(r.metrics,'Gross Sales'),false);assert.equal(talabatZeroOrderDay(r),true);
 assert.equal(talabatZeroOrderDay({...r,metrics:{...r.metrics,'Cash sales':'5'}}),false);
 assert.equal(talabatZeroOrderDay({...r,raw_present:false}),false);
 const {['Cash Sales']:removed,...partial}=r.raw_metrics;assert.equal(talabatZeroOrderDay({...r,raw_metrics:partial}),false);
});

test('Operator-confirmed no-order days stay restricted to exact store/date and blank trading data',()=>{
 for(const [store_id,report_date] of [['681284','2026-10-01'],['729490','2026-10-03'],['748506','2026-10-03']]){
  const base=noOrders(),r={...base,store_id,report_date,raw_metrics:{...base.raw_metrics,'Placed an order':'1'},metrics:{...base.metrics,'Placed an order':'1'}};
  assert.equal(talabatZeroOrderDay(r),true);
  assert.equal(talabatZeroOrderDay({...r,store_id:'999999'}),false);
  assert.equal(talabatZeroOrderDay({...r,report_date:'2026-10-04'}),false);
  assert.equal(talabatZeroOrderDay({...r,raw_present:false}),false);
  assert.equal(talabatZeroOrderDay({...r,sales:'25',orders:'1'}),false);
  assert.equal(talabatZeroOrderDay({...r,raw_metrics:{...r.raw_metrics,'Cash sales':'25'}}),false);
  assert.equal(talabatZeroOrderDay({...r,metrics:{...r.metrics,'Online Orders':'1'}}),false);
 }
});

test('Growth rejects separated weeks and reports history read timeouts without raw errors',async()=>{
 const data:any={state:'SUCCESS',snapshot:{periodFrom:p.from,periodTo:p.to,comparisonFrom:'2026-09-16',comparisonTo:'2026-09-22',observedAt:now.toISOString(),shops:[]}};
 assert.equal((await readKeetaGrowth(data,{query:async()=>assert.fail('invalid period must not query')},now)).state,'ERROR');
 await assert.rejects(readTalabatGrowth(talabat(),{query:async()=>{throw Object.assign(Error('private SQL details'),{code:'57014'})}},now),/^Error: HISTORY_READ_TIMEOUT$/);
});
test('Growth source navigation transfers exact branch and report period, clearing inherited filters',()=>{
 const state:any={},performanceState:any={search:'unrelated',period:'monthly'},keetaPerformanceState:any={},noonPerformanceState:any={};let renders=0;
 const c=vm.createContext({Intl,escapeHtml:String,state,performanceState,keetaPerformanceState,noonPerformanceState,detailPanel:{classList:{remove(){}},setAttribute(){}},tabs:{querySelectorAll:()=>[]},history:{replaceState(){}},renderCurrent:()=>renders++});
 vm.runInContext(fs.readFileSync('public/branch-labels.js','utf8'),c);vm.runInContext(fs.readFileSync('public/growth.js','utf8'),c);
 c.row={identity:'TB_AE;123',brand:'Brand',branch:'Hoshi',period:p};vm.runInContext("grOpenSource(row,'talabat')",c);assert.equal(performanceState.date,p.to);assert.equal(performanceState.branch,'123');assert.equal(performanceState.period,'daily');assert.equal(performanceState.search,'');
 c.row={...c.row,identity:'KEETA;456'};vm.runInContext("grOpenSource(row,'keeta')",c);assert.equal(keetaPerformanceState.from,p.from);assert.equal(keetaPerformanceState.to,p.to);assert.equal(keetaPerformanceState.customerShop,'456');assert.equal(keetaPerformanceState.operationSearch,'Hoshi');
 c.row={...c.row,identity:'NOON;R;O'};vm.runInContext("grOpenSource(row,'noon')",c);assert.equal(noonPerformanceState.preset,'custom');assert.equal(noonPerformanceState.period.startDate,p.from);assert.equal(noonPerformanceState.branch,'Hoshi');assert.equal(noonPerformanceState.brand,'Brand');assert.equal(renders,3);
});

test('Independently confirmed Oct15/16 no-order days recover Growth without zeroing unknown days',async()=>{
 const scopeIds=['1122623','23533','623338','658433','748506','751781','765720','795639'];const latest=new Date('2026-10-17T12:00:00Z');
 for(const id of scopeIds){const history=Array.from({length:14},(_,i)=>({source_key:'source',store_id:id,report_date:new Date(Date.parse('2026-10-03')+i*86400000).toISOString().slice(0,10),present:true,orders:'10',sales:'500'}));
 const blank={...noOrders(),raw_metrics:{...noOrders().raw_metrics,'Placed an order':null,'Impressions':null,'Viewed your menu':null},metrics:{'Scheduled Open Time (Minutes)':'720'}};
 history[13]={...history[13],...blank} as any;
 const data={state:'SUCCESS',reportDate:'2026-10-16',receivedAt:latest.toISOString(),rows:[{storeId:id,present:true,values:{'Successful Orders':null,'Gross Sales':null}}]};
 const r=await readTalabatGrowth(data,{query:async()=>({rows:history})},latest);assert.equal(r.rows[0].eligible,true,id);assert.equal(r.rows[0].current.orders,60);assert.equal(r.rows[0].current.sales,3000);assert.equal(history[13].orders,null);
 // Another unverified day remains a blocker, even in the same confirmed store.
 history[12]={...history[12],sales:null,orders:null} as any;const blocked=await readTalabatGrowth(data,{query:async()=>({rows:history})},latest);assert.equal(blocked.rows[0].reason,'CURRENT_DAYS_MISSING',id);
 }
 for(const id of ['1122623','623338','681220','729490','751781','795639']){const raw={...noOrders(),store_id:id,report_date:'2026-10-15',raw_metrics:{...noOrders().raw_metrics,'Placed an order':null}};assert.equal(talabatZeroOrderDay(raw),true);assert.equal(talabatZeroOrderDay({...raw,report_date:'2026-10-17'}),false);assert.equal(talabatZeroOrderDay({...raw,sales:'25',orders:'1'}),false);}
});

test('Remaining three excluded stores use only their newly corroborated historical zero days',()=>{
 for(const [store_id,report_date]of [['658433','2026-10-10'],['681284','2026-10-07'],['751540','2026-10-07'],['751540','2026-10-14']]){const r={...noOrders(),store_id,report_date,raw_metrics:{...noOrders().raw_metrics,'Placed an order':'2'}};assert.equal(talabatZeroOrderDay(r),true);assert.equal(talabatZeroOrderDay({...r,report_date:'2026-10-17'}),false);assert.equal(talabatZeroOrderDay({...r,orders:'1',sales:'100'}),false);assert.equal(talabatZeroOrderDay({...r,raw_metrics:{...r.raw_metrics,'Cancelled Orders':'1'}}),false);}
});
