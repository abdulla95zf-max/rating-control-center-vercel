// Keeta saved-report reliability. Synthetic data, in-memory database, no network.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';import {createRequire} from 'node:module';import {pathToFileURL,fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('..',import.meta.url)).replaceAll('\\','/').replace(/\/$/,''),load=(p:string)=>import(pathToFileURL(root+'/'+p).href);
const {PGlite}=await import(pathToFileURL(createRequire(root+'/package.json').resolve('@electric-sql/pglite')).href);
const {enqueueKeetaPerformance,requestStatus,periodTable,requestTable}=await load('src/services/keeta-performance-requests.ts'),{readKeetaPeriod}=await load('src/services/keeta-periods.ts'),{scopeKeetaSnapshot}=await load('src/services/keeta-snapshot-scope.ts');
const day=(n:number)=>new Date(Date.now()+4*36e5+n*864e5).toISOString().slice(0,10),ago=(h:number)=>new Date(Date.now()-h*36e5).toISOString(),one={startDate:day(-2),endDate:day(-2)},week={startDate:day(-8),endDate:day(-2)},user={id:'u',role:'admin'} as any,KF='kabab-fareej';
type Cell='AVAILABLE'|'EMPTY'|'FAILED'|'NOT_REQUESTED'|'INCOMPLETE';
/** One saved report. cells: state of all datasets per shop; null = saved before datasetCoverage existed. */
function report(range:any,cells:Record<string,Cell|Partial<Record<string,Cell>>>|null,o:{orders?:number;ids?:string[];tag?:string;verified?:boolean;itemsComplete?:boolean}={}){
 const ids=o.ids??['1','2'],state=(id:string,d:string)=>{const c=cells?.[id];return cells===null?'AVAILABLE':typeof c==='string'?c:c?.[d]??'AVAILABLE';},has=(id:string,d:string)=>state(id,d)==='AVAILABLE',t=o.tag??'x';
 return {version:1,platform:'KEETA',periodFrom:range.startDate,periodTo:range.endDate,comparisonFrom:day(-20),comparisonTo:day(-14),coverage:{business:true,service:true,customers:3,items:true,frequencyContextVerified:o.verified!==false},items:[],
  shops:ids.map(id=>({shopId:id,shopName:'Shop '+id,business:{shop_valid_order_num:String(o.orders??5),shop_income:'50'},service:{},opening:[],ready:[]})),
  customers:{pay:[],frequency:[],conversion:[],byShop:ids.map(id=>({shopId:id,shopName:'Shop '+id,...Object.fromEntries(['pay','frequency','conversion'].map(d=>[d,has(id,d)?[{code:d,value:t+id}]:[]]))}))},
  itemsByShop:ids.map(id=>({shopId:id,shopName:'Shop '+id,items:has(id,'items')?[{shop_product_name:t+id,shop_salevm:'3'}]:[],total:has(id,'items')?1:0,complete:has(id,'items')&&o.itemsComplete!==false})),
  ...(cells?{datasetCoverage:{version:1,shops:ids.map(id=>({shopId:id,...Object.fromEntries(['items','pay','frequency','conversion'].map(d=>[d,state(id,d)]))})),brand:Object.fromEntries(['items','pay','frequency','conversion'].map(d=>[d,{state:'AVAILABLE'}]))}}:{})};
}
const full={1:'AVAILABLE',2:'EMPTY'} as any,cut={1:'AVAILABLE',2:{items:'NOT_REQUESTED',conversion:'FAILED'}} as any;
async function world(){
 const pg:any=new PGlite();await pg.exec(periodTable+';'+requestTable+";ALTER TABLE keeta_performance_period_snapshots ADD COLUMN account_key text NOT NULL DEFAULT 'kabab-fareej';CREATE TABLE keeta_account_shops(shop_id text PRIMARY KEY,account_key text);INSERT INTO keeta_account_shops VALUES('1','kabab-fareej'),('2','kabab-fareej'),('8','frb-kabab')");
 const seen:string[]=[];let runs=0,n=0;const query=async(a:any,v?:any[])=>{const text=typeof a==='string'?a:a.text;seen.push(text);const r=await pg.query(text,(typeof a==='string'?v:a.values)??[]);return {rows:r.rows};},db={query};
 return {pg,seen,runs:()=>runs,pool:{query,connect:async()=>({query,release(){}})},read:(p:any)=>readKeetaPeriod(p,db) as Promise<any>,status:(p:any)=>requestStatus(p,{query}),
  save:(p:any,hours:number,account=KF,id=++n)=>pg.query('INSERT INTO keeta_performance_period_snapshots(id,period_from,period_to,observed_at,payload,account_key) VALUES($1,$2,$3,$4,$5::jsonb,$6)',['00000000-0000-4000-8000-'+String(id).padStart(12,'0'),p.periodFrom,p.periodTo,ago(hours),JSON.stringify(p),account]),
  fail:(p:any,code:string,hours=.5,by='u')=>pg.query("INSERT INTO keeta_performance_requests(id,period_from,period_to,requested_by,status,error_code,created_at,updated_at) VALUES(gen_random_uuid(),$1,$2,$3,'FAILED',$4,$5,$5)",[p.startDate,p.endDate,by,code,ago(hours)]),
  ask:(p:any)=>enqueueKeetaPerformance(user,p,{KEETA_GITHUB_DISPATCH_TOKEN:'x'},(async()=>{runs++;return new Response(null,{status:204});}) as any,{query,connect:async()=>({query,release(){}})}) as Promise<any>};
}
for(const [name,range] of [['one day',one],['seven days',week]] as const){
 test(`${name}: a saved report with missing branch data is not COMPLETE, with or without a FAILED request`,async()=>{
  const w=await world();await w.save(report(range,cut),1);assert.equal((await w.ask(range)).status,'QUEUED');assert.equal(w.runs(),1);
  const f=await world();await f.save(report(range,cut),1);await f.fail(range,'DAY_SECONDARY_INCOMPLETE');assert.equal((await f.ask(range)).status,'QUEUED');
 });
 test(`${name}: complete branch data, including confirmed empty, is answered from the saved report`,async()=>{const w=await world();await w.save(report(range,full),1);assert.deepEqual(await w.ask(range),{status:'COMPLETE',cached:true});assert.equal(w.runs(),0);});
}
test('reports saved before coverage existed are judged on orders, as today',async()=>{const w=await world();await w.save(report(one,null),1);assert.deepEqual(await w.ask(one),{status:'COMPLETE',cached:true});});
test('an old-format report is not COMPLETE after the collector reported its branch data unknown; a newer report clears that',async()=>{
 const w=await world();await w.save(report(one,null),2);await w.fail(one,'DAY_SECONDARY_UNKNOWN',1);assert.equal((await w.ask(one)).status,'QUEUED');
 const n=await world();await n.fail(one,'DAY_SECONDARY_UNKNOWN',3);await n.save(report(one,null),1);assert.equal((await n.ask(one)).status,'COMPLETE');
 for(const later of ['COLLECTION_FAILED','REQUEST_TIMED_OUT']){const m=await world();await m.save(report(one,null),3);await m.fail(one,'DAY_SECONDARY_UNKNOWN',2);await m.fail(one,later,1);assert.equal((await m.ask(one)).status,'QUEUED');}
});
test('manual requests are not capped by earlier incomplete results; a pending one and the limits still apply',async()=>{
 const w=await world();await w.save(report(one,cut),1);for(const h of [5,2,1])await w.fail(one,'DAY_SECONDARY_INCOMPLETE',h);
 assert.equal((await w.ask(one)).status,'QUEUED');assert.deepEqual(await w.ask(one),{status:'QUEUED',deduplicated:true});assert.equal(w.runs(),1);
});
test('personal limit still stops requests; reading or refreshing never starts a collection',async()=>{
 const w=await world();await w.save(report(one,cut),1);for(let i=0;i<6;i++)await w.fail(week,'COLLECTION_FAILED',3);await assert.rejects(w.ask({startDate:day(-3),endDate:day(-3)}),/REQUEST_LIMIT_REACHED/);
 for(let i=0;i<3;i++){await w.read(one);await w.status(one);}assert.equal(w.runs(),0);assert.equal((await w.pg.query("SELECT 1 FROM keeta_performance_requests WHERE status='QUEUED'")).rows.length,0);
});
test('another account never answers for the main account',async()=>{const w=await world();await w.save(report(one,{8:'AVAILABLE'},{ids:['8']}),1,'frb-kabab');assert.equal((await w.ask(one)).status,'QUEUED');});

const detail=(r:any)=>(r.snapshot.earlierDetail??[]).map((e:any)=>[e.accountKey,e.shopId,e.dataset,e.evidence,e.sameOrders,JSON.stringify(e.rows).match(/old\w*|older\w*/)?.[0]].join(' ')).sort();
test('missing cells show the last valid data with its own time; orders stay from the newest report',async()=>{
 const w=await world();await w.save(report(one,{1:'AVAILABLE',2:'AVAILABLE'} as any,{orders:4,tag:'old'}),8);await w.save(report(one,cut,{orders:5,tag:'new'}),1);const r=await w.read(one);
 assert.deepEqual(detail(r),['kabab-fareej 2 conversion COVERAGE false old2','kabab-fareej 2 items COVERAGE false old2']);
 assert.equal(r.snapshot.shops[1].business.shop_valid_order_num,'5');assert.equal(r.snapshot.itemsByShop[1].items.length,0,'the report itself is not filled');assert.equal(r.snapshot.customers.byShop[1].conversion.length,0);
 for(const e of r.snapshot.earlierDetail){assert.ok(Date.parse(e.observedAt)<Date.parse(e.reportObservedAt));assert.ok(Math.abs(Date.parse(e.observedAt)-Date.parse(ago(8)))<60000);}
});
test('earlier data: same account and period only, EMPTY is an answer, old formats need complete data, unverified frequency stays hidden',async()=>{
 const w=await world();await w.save(report(week,{1:'AVAILABLE',2:'AVAILABLE'} as any,{tag:'old'}),9);await w.save(report(one,cut),1);assert.deepEqual(detail(await w.read(one)),[]);
 const e=await world();await e.save(report(one,{1:'AVAILABLE',2:'AVAILABLE'} as any,{tag:'older'}),9);await e.save(report(one,{1:'AVAILABLE',2:'EMPTY'} as any,{tag:'old'}),5);await e.save(report(one,cut),1);assert.deepEqual(detail(await e.read(one)),[]);
 const l=await world();await l.save(report(one,null,{tag:'old',verified:false}),9);await l.save(report(one,{1:'AVAILABLE',2:'FAILED'} as any),1);assert.deepEqual(detail(await l.read(one)),['conversion','items','pay'].map(d=>`kabab-fareej 2 ${d} LEGACY true old2`));
 const i=await world();await i.save(report(one,null,{tag:'old',itemsComplete:false}),9);await i.save(report(one,{1:'AVAILABLE',2:{items:'FAILED'}} as any),1);assert.deepEqual(detail(await i.read(one)),[]);
 const a=await world();await a.save(report(one,{8:'AVAILABLE'},{ids:['8'],tag:'old'}),9,'frb-kabab');await a.save(report(one,{8:'FAILED'},{ids:['8']}),1,'frb-kabab');await a.save(report(one,full),1);assert.deepEqual([...new Set(detail(await a.read(one)).map((x:string)=>x.slice(0,11)))],['frb-kabab 8']);
});
test('a restricted user gets earlier data of visible branches only',async()=>{
 const w=await world();await w.save(report(one,{1:'AVAILABLE',2:'AVAILABLE'} as any,{tag:'old'}),8);await w.save(report(one,{1:'FAILED',2:'FAILED'} as any),1);const {snapshot}=await w.read(one);
 const mine=scopeKeetaSnapshot(snapshot,new Set(['1']));assert.equal(mine.earlierDetail.length,4);assert.doesNotMatch(JSON.stringify(mine),/old2|"shopId":"2"/);assert.equal(scopeKeetaSnapshot(snapshot,new Set(['1','2'])).earlierDetail.length,8);
});
test('no extra read when the newest report is complete or predates coverage; the same report is read once in five minutes',async()=>{
 for(const cells of [full,null]){const w=await world();await w.save(report(one,{1:'AVAILABLE',2:'AVAILABLE'} as any),8);await w.save(report(one,cells),1);w.seen.length=0;await w.read(one);await w.read(one);assert.equal(w.seen.length<=2&&w.seen.length>0,true,String(w.seen.length));}
});
test('two reports with the same time are chosen in a fixed order',async()=>{for(const order of [[1,2],[2,1]]){const w=await world(),p=one;for(const id of order){await w.pg.query('INSERT INTO keeta_performance_period_snapshots(id,period_from,period_to,observed_at,payload) VALUES($1,$2,$3,$4,$5::jsonb)',['00000000-0000-4000-8000-00000000000'+id,p.startDate,p.endDate,'2026-12-26T05:00:00Z',JSON.stringify(report(p,full,{orders:id}))]);}assert.equal((await w.read(one)).snapshot.shops[0].business.shop_valid_order_num,'2');}});

function page(){const c:any=vm.createContext({Intl,escapeHtml:String,formatTime:(v:string)=>'T'+v.slice(11,16),ago:()=>'',storeIdentity:(s:any)=>({displayName:s.storeName})});vm.runInContext(fs.readFileSync(root+'/public/keeta-performance.js','utf8'),c);return (code:string,x?:any)=>{c.x=x;return vm.runInContext(code,c) as string;};}
test('the page shows a FAILED request although a report exists, and separates orders from customers and items',async()=>{
 const w=await world();await w.save(report(one,cut),1);await w.fail(one,'DAY_SECONDARY_INCOMPLETE');const r=await w.read(one),request=await w.status(one),snapshot=scopeKeetaSnapshot(r.snapshot,new Set(['1','2'])),run=page();
 assert.match(run('kpRequestNotice(x)',{request,snapshot}),/Orders are saved\. Customer or item data is incomplete/);assert.match(run('kpRequestNotice(x)',{request:{...request,errorCode:'DAY_SECONDARY_UNKNOWN'},snapshot}),/could not be confirmed/);
 assert.match(run('kpRequestNotice(x)',{request:{...request,errorCode:'COLLECTION_FAILED'},snapshot}),/did not replace the report below/);
 for(const status of ['COMPLETE','QUEUED'])assert.equal(run('kpRequestNotice(x)',{request:{...request,status},snapshot}),'');assert.equal(run('kpRequestNotice(x)',{request:null,snapshot}),'');
 assert.equal(run('kpRequestNotice(x)',{request:{status:'FAILED',errorCode:'COLLECTION_FAILED',updatedAt:ago(9)},snapshot}),'','an older failure is over once a newer report is saved');
 assert.match(run('kpCompleteness(x)',snapshot),/Orders: 2 of 2 · Customers: 1 of 2 · Items: 1 of 2/);
 const old=scopeKeetaSnapshot((await (async()=>{const o=await world();await o.save(report(one,null),1);return o.read(one);})()).snapshot,new Set(['1','2']));assert.match(run('kpCompleteness(x)',old),/Orders: 2 of 2 · Customers: not recorded · Items: not recorded/);
});
test('earlier data has its own labelled block with both times and a warning when orders changed',async()=>{
 const w=await world();await w.save(report(one,{1:'AVAILABLE',2:'AVAILABLE'} as any,{orders:4,tag:'old'}),8);await w.save(report(one,cut),1);const snap=scopeKeetaSnapshot((await w.read(one)).snapshot,new Set(['1','2'])),html=page()("kpEarlier(x,'items','2')",snap);
 assert.match(html,/Earlier items data · observed T/);assert.match(html,/do not combine the two/);assert.match(html,/old2: 3/);assert.equal(page()("kpEarlier(x,'items','1')",snap),'');
});
// shops[].orderCard as published by the collector (order-card-source.ts at eeb5807): every source and its state.
const SOURCES:Record<string,string>={POSITIVE:'POSITIVE',ZERO:'CONFIRMED_ZERO',EMPTY:'BLANK_CARD',DASH:'BLANK_CARD',NULL:'BLANK_CARD',REQUEST_FAILED:'FETCH_FAILED',INVALID:'UNKNOWN',VALUE_MISSING:'UNKNOWN',METRIC_MISSING:'UNKNOWN',METRIC_DUPLICATE:'UNKNOWN'};
test('only CONFIRMED_ZERO confirms a card zero, for every source in the collector contract',async()=>{
 const {confirmKeetaShops}=await load('src/services/keeta-order-evidence.ts'),run=page();
 const shop=(orders:any,extra:any)=>({shopId:'1',business:{shop_valid_order_num:orders},...extra}),text=(x:any)=>run('kpOrdersText(kpShop(x))',x);
 for(const [source,state] of Object.entries(SOURCES)){
  if(state==='POSITIVE')continue;
  const x=shop(0,{orderCountEvidence:'STORE_ORDER_CARD',orderCard:{version:1,source,state}}),[read]=confirmKeetaShops<any>([x]);
  assert.equal(read.business.shop_valid_order_num,state==='CONFIRMED_ZERO'?0:null,source);assert.equal(text(read),state==='CONFIRMED_ZERO'?'0':'—',source);
 }
 // Ranked zeros stand on their own; history without the field keeps its value and is never assumed confirmed.
 assert.equal(text(shop(0,{orderCountEvidence:'BRAND_RANK'})),'0');
 for(const extra of [{},{orderCountEvidence:'STORE_ORDER_CARD'},{orderCard:{version:2,source:'ZERO',state:'CONFIRMED_ZERO'}}]){
  const [read]=confirmKeetaShops<any>([shop('0',extra)]);assert.equal(read.business.shop_valid_order_num,'0');assert.equal(text(read),'0 · unconfirmed');
 }
});
test('the new shops[].orderCard field survives merge and access scoping and does not disturb coverage',async()=>{
 const w=await world(),p:any=report(one,full);p.shops[1].orderCard={version:1,source:'EMPTY',state:'BLANK_CARD'};await w.save(p,1);const out=scopeKeetaSnapshot((await w.read(one)).snapshot,new Set(['2']));
 assert.deepEqual(out.shops[0].orderCard,{version:1,source:'EMPTY',state:'BLANK_CARD'});assert.equal(out.coverageView.shops[0].items,'EMPTY');
});
test('a newer report ends an earlier failure, and a failed frequency lowers the customer count',async()=>{
 const run=page(),w=await world();await w.save(report(one,{1:'AVAILABLE',2:{frequency:'FAILED'}} as any),1);const snap=scopeKeetaSnapshot((await w.read(one)).snapshot,new Set(['1','2']));
 assert.match(run('kpCompleteness(x)',snap),/Customers: 1 of 2 · Items: 2 of 2/);
 for(const errorCode of ['DAY_SECONDARY_INCOMPLETE','DAY_SECONDARY_UNKNOWN','COLLECTION_FAILED'])assert.equal(run('kpRequestNotice(x)',{request:{status:'FAILED',errorCode,updatedAt:ago(5)},snapshot:snap}),'');
 const u=await world();await u.save(report(one,full,{verified:false}),1);assert.match(run('kpCompleteness(x)',scopeKeetaSnapshot((await u.read(one)).snapshot,new Set(['1','2']))),/Customers: 2 of 2/);
});
test('a store-card zero is not counted as a received order count; a ranked zero and a card count are',()=>{
 const shop=(orders:string,orderCountEvidence:string)=>({shopId:orders+orderCountEvidence,business:{shop_valid_order_num:orders},service:{},opening:[],ready:[],orderCountEvidence});
 const text=page()('kpCompleteness(x)',{shops:[shop('0','STORE_ORDER_CARD'),shop('0','BRAND_RANK'),shop('4','STORE_ORDER_CARD')]});
 assert.match(text,/Orders: 2 of 3 \(1 zero unconfirmed\)/);
});
test('a timed-out request carries its time, so a newer report ends its notice',async()=>{
 const w=await world();await w.pg.query("INSERT INTO keeta_performance_requests(id,period_from,period_to,requested_by,status,created_at,updated_at) VALUES(gen_random_uuid(),$1,$2,'u','RUNNING',$3,$3)",[one.startDate,one.endDate,ago(3)]);
 const request=await w.status(one),run=page(),notice=(hours:number)=>run('kpRequestNotice(x)',{request,snapshot:{observedAt:ago(hours),shops:[]}});
 assert.equal(request.errorCode,'REQUEST_TIMED_OUT');assert.match(notice(5),/did not replace/);assert.equal(notice(1),'');
});
const card=(state:string,source='EMPTY')=>({version:1,source,state});
/** Shop 1: the case under test. Shop 2: an ordinary positive branch, so the period itself is settled. */
function zeroReport(extra:any,evidence='STORE_ORDER_CARD'){const p:any=report(one,full);p.shops[0].business={shop_valid_order_num:'0'};p.shops[0].orderCountEvidence=evidence;Object.assign(p.shops[0],extra?{orderCard:extra}:{});return p;}
const ZEROS=[['blank',card('BLANK_CARD'),null],['failed',card('FETCH_FAILED','REQUEST_FAILED'),null],['unreadable',card('UNKNOWN','INVALID'),null],['confirmed',card('CONFIRMED_ZERO','ZERO'),'0'],['history',null,'0'],['unknown version',{version:2,state:'BLANK_CARD'},'0']] as const;
test('a zero from a blank, failed or unreadable card is unknown; confirmed and historical zeros are kept',async()=>{
 for(const [name,extra,want] of ZEROS){
  const w=await world();await w.save(zeroReport(extra),1);const snap=scopeKeetaSnapshot((await w.read(one)).snapshot,new Set(['1','2']));
  assert.equal(snap.shops[0].business.shop_valid_order_num,want,name);assert.equal(snap.shops[1].business.shop_valid_order_num,'5');
  assert.equal((await w.ask(one)).status,want===null?'QUEUED':'COMPLETE',name);
  const run=page();assert.equal(run('kpShop(x).orders',snap.shops[0]) as any,want===null?null:0,name);
  assert.match(run('kpCompleteness(x)',snap),want===null?/Orders: 1 of 2 ·/:name==='confirmed'?/Orders: 2 of 2 ·/:/Orders: 1 of 2 \(1 zero unconfirmed\)/,name);
 }
});
test('Daily Orders, Growth and trends read an unproven zero as unknown, not as zero',async()=>{
 const {readEmergencySeries}=await load('src/services/order-emergency-reader.ts'),{readKeetaGrowth}=await load('src/services/growth.ts'),{attachSnapshotTrends,trendWindows}=await load('src/services/lens-trends.ts');
 const roster=[{source_type:'performance:keeta',source_id:'1',id:'b1',canonical_key:'k',brand:'Test',display_name:'Test'}],date=day(-2),observed=new Date(Date.parse(date+'T00:00:00Z')+32*36e5).toISOString();
 for(const [name,extra,want] of ZEROS){
  const saved={source_id:'1',lineage:'acc',anchor:date,date,observed_at:observed,revision:'r',complete:true,orders:'0',sales:null,evidence:'STORE_ORDER_CARD',card:extra,context:null};
  const {series}=await readEmergencySeries({query:async(q:any)=>({rows:q.text.includes('dashboard_branch_sources')?roster:q.text.includes('keeta_performance')?[saved]:[]})},new Date(Date.parse(observed)+36e5),{},1);
  assert.equal(series[0].points[0].orders,want===null?null:0,name);assert.equal(series[0].points[0].pending,true,'alerts keep treating a card zero as pending: '+name);
 }
 const period={periodFrom:day(-8),periodTo:day(-2),comparisonFrom:day(-15),comparisonTo:day(-9)},previousShop={shopId:'1',business:{shop_valid_order_num:'0',shop_income:null},orderCard:card('BLANK_CARD')};
 const data={state:'SUCCESS',snapshot:{...period,observedAt:ago(1),shops:[{shopId:'1',business:{shop_valid_order_num:'4',shop_income:'40'}}]}};
 const growth=await readKeetaGrowth(data,{query:async()=>({rows:[{account_key:KF,payload:{periodFrom:period.comparisonFrom,periodTo:period.comparisonTo,shops:[previousShop]}}]})});
 assert.equal(growth.rows[0].previous.orders,null);
 const pg:any=new PGlite();await pg.exec('CREATE TABLE keeta_performance_snapshots(run_id text,period_from date,period_to date,observed_at timestamptz,payload jsonb)');
 const windows=trendWindows(day(-2));
 for(const [i,extra] of [card('BLANK_CARD'),card('CONFIRMED_ZERO','ZERO'),null].entries()){const w=windows[i]!;await pg.query('INSERT INTO keeta_performance_snapshots VALUES($1,$2,$3,$4,$5::jsonb)',['r'+i,w.from,w.to,ago(1),JSON.stringify({periodFrom:w.from,periodTo:w.to,shops:[{shopId:'1',business:{shop_valid_order_num:'0',shop_income:'0'},...(extra?{orderCard:extra}:{})}]})]);}
 const out=await attachSnapshotTrends({platforms:[{platform:'keeta',state:'SUCCESS',period:{from:day(-8),to:day(-2),previousFrom:day(-15),previousTo:day(-9)},rows:[{identity:'KEETA;1'}]}]},{query:async(q:any)=>pg.query(q.text,q.values)});
 assert.deepEqual(out.platforms[0].rows[0].trend.weeks.slice(0,3).map((w:any)=>w.orders),[null,0,0]);
});
test('the Daily Orders query runs on saved snapshots and returns the card record',async()=>{
 const {readEmergencySeries}=await load('src/services/order-emergency-reader.ts'),w=await world(),date=day(-2),p:any=report(one,full);p.shops[0].business={shop_valid_order_num:'0'};p.shops[0].orderCard=card('BLANK_CARD');await w.save(p,1);
 let ran=0;const {series}=await readEmergencySeries({query:async(q:any)=>{if(q.text.includes('dashboard_branch_sources'))return {rows:['1','2'].map(id=>({source_type:'performance:keeta',source_id:id,id:'b'+id,canonical_key:'k'+id,brand:'Test',display_name:'Test '+id}))};if(!q.text.includes('keeta_performance'))return {rows:[]};ran++;return {rows:(await w.pg.query(q.text,q.values)).rows};}},new Date(),{},3);
 assert.equal(ran,1);assert.equal(series[1].points[0].complete,true);assert.deepEqual(series.map((s:any)=>s.points.map((x:any)=>x.orders)),[[null],[5]]);assert.equal(series[0].points[0].date,date);
});
test('a blank card does not confirm the other stores\' zeros, and an unconfirmed zero is labelled per branch',async()=>{
 const {readEmergencySeries}=await load('src/services/order-emergency-reader.ts'),w=await world(),p:any=report(one,full);
 p.shops[0].business={shop_valid_order_num:'0'};p.shops[0].orderCard=card('BLANK_CARD');p.shops[1].business={shop_valid_order_num:'0'};p.shops[1].orderCountEvidence='STORE_ORDER_CARD';await w.save(p,1);
 const {series}=await readEmergencySeries({query:async(q:any)=>q.text.includes('dashboard_branch_sources')?{rows:['1','2'].map(id=>({source_type:'performance:keeta',source_id:id,id:'b'+id,canonical_key:'k'+id,brand:'Test',display_name:'Test '+id}))}:q.text.includes('keeta_performance')?{rows:(await w.pg.query(q.text,q.values)).rows}:{rows:[]}},new Date(),{},3);
 assert.deepEqual(series.map((s:any)=>[s.points[0].orders,s.points[0].complete,s.points[0].zeroUnconfirmed]),[[null,false,undefined],[0,false,true]]);
 const run=page();assert.equal(run('kpOrdersText(kpShop(x))',p.shops[1]),'0 · unconfirmed');assert.equal(run('kpOrdersText(kpShop(x))',{...p.shops[1],orderCard:card('CONFIRMED_ZERO','ZERO')}),'0');
 assert.match(run('JSON.stringify(kpActions([kpShop(x)]))',p.shops[1]),/0 · unconfirmed orders/);
});
