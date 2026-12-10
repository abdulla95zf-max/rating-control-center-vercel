/** Three-repository contract test for Keeta datasetCoverage v1:
 *   Keeta collector -> keeta_performance_snapshots (disposable PGlite) -> Talabat read API (full and lens)
 *   -> RCC proxy -> scope -> UI, and the direct RCC read path (keeta-periods) -> scope -> UI.
 * Synthetic data only: a fake Analytics transport, an in-memory database and a mocked fetch.
 * No network, credentials, shared databases or Production.
 *
 * Run from the RCC repository root with checkouts of the two other repositories:
 *   KEETA_COLLECTOR_REPO=<keeta collector checkout> TALABAT_READ_API_REPO=<talabat checkout> npm run test:keeta-coverage-contract
 * Optional: KEETA_COLLECTOR_BASELINE_REPO=<collector checkout without datasetCoverage> also checks that the
 * new collector output equals the baseline output apart from the added field.
 * Without the required variables every test is skipped and says why. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {scopeKeetaSnapshot} from '../src/services/keeta-snapshot-scope.ts';
import {fetchKeetaPerformance} from '../src/services/performance-proxy.ts';
import {readKeetaPeriod} from '../src/services/keeta-periods.ts';

const collectorRepo=process.env.KEETA_COLLECTOR_REPO,talabatRepo=process.env.TALABAT_READ_API_REPO,baselineRepo=process.env.KEETA_COLLECTOR_BASELINE_REPO;
const skip=!collectorRepo||!talabatRepo?'set KEETA_COLLECTOR_REPO and TALABAT_READ_API_REPO to run the three-repository contract':false;
const load=(repo:string,file:string)=>import(pathToFileURL(path.resolve(repo,file)).href);
const SENTINEL='SENTINEL_SOURCE_TEXT';
const RAW=/SENTINEL_SOURCE_TEXT|987654|reasons|datasetCoverageBrand|"datasetCoverage"/;
const ok=(data:any)=>({success:true,code:0,data});
/** The production-shaped portal response for each request; brand pay/frequency/items refused as observed since 9 Dec. */
function transport(shops:{shopId:string}[],brandRefused:boolean){
 return {async analytics(code:string,body:any){
  if(brandRefused&&(code.endsWith('_brand')||code.includes('brand_rank')))return {success:false,code:987654,message:SENTINEL};
  if(code==='business_analysis_rank_table_v2')return ok({data:shops.map(s=>({shop_id:s.shopId,shop_valid_order_num:'1',shop_income:'10'})),pagination:{total:shops.length}});
  if(code==='service_analysis_rank_table_v2')return ok({data:[],pagination:{total:0}});
  if(code.startsWith('product_'))return ok({data:[{shop_product_new_name:JSON.stringify({shop_product_id:String(body.ext?.shopId??9),name:'Synthetic item'})}],pagination:{pageNum:body.form.pagination.pageNum,pageSize:20,total:1}});
  return ok({series:[[{code:'shop_merchant_txn_user_num',value:'3'}]]});
 }};
}
async function collect(repo:string,ids:string[],now:string,brandRefused=true){
 const {collectPerformance}=await load(repo,'src/performance.ts'),shops=ids.map(shopId=>({shopId,shopName:'Synthetic '+shopId,shopCode:null}));
 return collectPerformance(transport(shops,brandRefused),shops,'Asia/Dubai',{now:new Date(now),log:()=>{}});
}
async function database(){
 const db=new PGlite();let n=0;
 await db.exec('CREATE TABLE keeta_performance_snapshots(run_id uuid,period_from date,period_to date,comparison_from date,comparison_to date,observed_at timestamptz,payload jsonb,account_key text)');
 await db.exec('CREATE TABLE keeta_performance_period_snapshots(id uuid,period_from date,period_to date,comparison_from date,comparison_to date,observed_at timestamptz,payload jsonb,account_key text)');
 const save=(account:string,s:any)=>db.query('INSERT INTO keeta_performance_snapshots VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)',[`00000000-0000-4000-8000-${String(++n).padStart(12,'0')}`,s.periodFrom,s.periodTo,s.comparisonFrom,s.comparisonTo,s.observedAt,JSON.stringify(s),account]);
 const pool:any={connect:async()=>({query:(sql:string,values?:any[])=>db.query(sql,values),release(){}})},client={query:(q:any)=>db.query(q.text,q.values)};
 return {db,save,pool,client};
}
const config={ratingsApiUrl:'https://ratings.example/api/ratings/latest',ratingsApiToken:'x'.repeat(40)};
let served=0;
async function throughTalabat(pool:any,compact:boolean){
 const {readKeetaPerformance}=await load(talabatRepo!,'src/keeta-performance-api.ts'),body=await readKeetaPerformance(pool,compact);
 // A unique field per call keeps RCC's short report cache from reusing an earlier response.
 return fetchKeetaPerformance(config,async()=>new Response(JSON.stringify({...body,served:++served}),{headers:{'content-type':'application/json'}}),compact) as Promise<any>;
}
function render(snap:any){
 const c:any=vm.createContext({Intl,escapeHtml:(s:string)=>String(s),storeIdentity:(s:any)=>({displayName:s.storeName})});
 vm.runInContext(fs.readFileSync(new URL('../public/keeta-performance.js',import.meta.url),'utf8'),c);c.snap=snap;
 vm.runInContext("keetaPerformanceState.customerShop='all';keetaPerformanceState.itemShop='all';keetaPerformanceState.customerMode='overview'",c);
 return vm.runInContext('kpCustomers(snap)+kpItems(snap)',c) as string;
}

test('collector coverage reaches RCC through the Talabat API (full and lens) with scope and without raw fields',{skip},async()=>{
 const {db,save,pool}=await database();
 try{
  await save('kabab-fareej',await collect(collectorRepo!,['11','12'],'2026-12-09T18:10:00Z'));
  await save('frb-kabab',await collect(collectorRepo!,['21'],'2026-12-09T18:20:00Z'));
  for(const compact of [false,true]){
   const s=(await throughTalabat(pool,compact)).snapshot;
   assert.deepEqual(s.datasetCoverage.shops.map((r:any)=>r.shopId).sort(),['11','12','21']);assert.equal(s.datasetCoverage.brand,undefined);
   assert.ok(!JSON.stringify(s).includes(SENTINEL));
   const all=scopeKeetaSnapshot(s,new Set(['11','12','21'])),account=scopeKeetaSnapshot(s,new Set(['21'])),partial=scopeKeetaSnapshot(s,new Set(['11']));
   assert.equal(all.coverageView.brand,null);assert.deepEqual(Object.keys(all.coverageView.accountBrands).sort(),['frb-kabab','kabab-fareej']);
   assert.deepEqual(account.coverageView.brand,{items:'SOURCE_REJECTED',pay:'SOURCE_REJECTED',frequency:'SOURCE_REJECTED',conversion:'AVAILABLE'});
   assert.equal(partial.coverageView.brand,null);assert.deepEqual(partial.coverageView.shops.map((r:any)=>r.shopId),['11']);
   for(const view of [all,account,partial])assert.doesNotMatch(JSON.stringify(view),RAW);
   assert.doesNotMatch(JSON.stringify(partial),/"12"|frb-kabab/);
  }
 }finally{await db.close();}
});

test('direct RCC read path carries the same coverage and the UI names the actual state',{skip},async()=>{
 const {db,save,client}=await database();
 try{
  await save('kabab-fareej',await collect(collectorRepo!,['11','12'],'2026-12-09T18:10:00Z'));
  await save('frb-kabab',await collect(collectorRepo!,['21'],'2026-12-09T18:20:00Z'));
  for(const period of [undefined,{startDate:'2026-12-02',endDate:'2026-12-08'}]){
   const s=(await readKeetaPeriod(period,client) as any).snapshot;
   const account=scopeKeetaSnapshot(s,new Set(['21'])),restricted=scopeKeetaSnapshot(s,new Set(['11']));
   const html=render(account),limited=render(restricted);
   assert.match(html,/Brand order customers unavailable: Keeta rejected the brand request/);assert.match(html,/Brand item ranking unavailable: Keeta rejected/);
   assert.match(html,/Order customers: 1 of 1 complete/);assert.doesNotMatch(html,/Brand conversion unavailable/);
   assert.doesNotMatch(limited,/All active branches|Brand order customers unavailable|Brand item ranking unavailable/);assert.match(limited,/Items: 1 of 1 complete/);
   for(const view of [account,restricted])assert.doesNotMatch(JSON.stringify(view),RAW);
  }
 }finally{await db.close();}
});

test('after a collector rollback, saved coverage stays validated and scoped; newer reports read as UNKNOWN',{skip},async()=>{
 const {db,save,pool,client}=await database();
 // Output of a rolled-back collector: the same report without datasetCoverage (see the baseline check below).
 const rolledBack=async(ids:string[],now:string)=>{const s:any=baselineRepo?await collect(baselineRepo,ids,now):await collect(collectorRepo!,ids,now);delete s.datasetCoverage;return s;};
 try{
  await save('kabab-fareej',await collect(collectorRepo!,['11','12'],'2026-12-09T18:10:00Z'));
  await save('frb-kabab',await collect(collectorRepo!,['21'],'2026-12-09T18:20:00Z'));
  await save('kabab-fareej',await rolledBack(['11','12'],'2026-12-10T18:10:00Z'));
  await save('frb-kabab',await rolledBack(['21'],'2026-12-10T18:20:00Z'));
  const latest=(await throughTalabat(pool,false)).snapshot;
  assert.equal(latest.periodTo,'2026-12-09');assert.equal(latest.datasetCoverage,undefined);
  const view=scopeKeetaSnapshot(latest,new Set(['21']));
  assert.deepEqual(view.coverageView.brand,{items:'UNKNOWN',pay:'UNKNOWN',frequency:'UNKNOWN',conversion:'UNKNOWN'});
  assert.doesNotMatch(render(view),/data-brand-coverage|ranking unavailable|data-branch-coverage/);
  // The report saved before the rollback is still readable for its exact period and still protected.
  const exact=scopeKeetaSnapshot((await readKeetaPeriod({startDate:'2026-12-02',endDate:'2026-12-08'},client) as any).snapshot,new Set(['11']));
  assert.deepEqual(exact.coverageView.shops.map((r:any)=>r.shopId),['11']);assert.doesNotMatch(JSON.stringify(exact),RAW);assert.doesNotMatch(JSON.stringify(exact),/"12"|frb-kabab/);
 }finally{await db.close();}
});

test('new collector output equals the baseline collector output apart from datasetCoverage',{skip:skip||(!baselineRepo&&'set KEETA_COLLECTOR_BASELINE_REPO to compare with a baseline collector')},async()=>{
 for(const brandRefused of [false,true]){
  const now='2026-11-30T08:00:00Z',ids=['1','2'];
  const fresh:any=await collect(collectorRepo!,ids,now,brandRefused),base:any=await collect(baselineRepo!,ids,now,brandRefused);
  const {datasetCoverage,...rest}=fresh;assert.ok(datasetCoverage);assert.deepEqual(rest,base);
 }
});
