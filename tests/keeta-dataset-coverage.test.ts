import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {scopeKeetaSnapshot} from '../src/services/keeta-snapshot-scope.ts';
import {fetchKeetaPerformance} from '../src/services/performance-proxy.ts';
import {readKeetaPeriod} from '../src/services/keeta-periods.ts';
import {mergeKeetaAccounts} from '../src/services/keeta-account-merge.ts';
import {readKeetaGrowth} from '../src/services/growth.ts';

// Synthetic fixtures only. Sentinels must never reach a scoped response.
const SENTINEL='SENTINEL_SOURCE_TEXT';
const rejected={state:'SOURCE_REJECTED',reasons:['SUCCESS_FALSE','CODE_NONZERO','DATA_MISSING']};
const brand={items:rejected,pay:rejected,frequency:{state:'RESPONSE_INVALID',reasons:['ARRAY_MISSING']},conversion:{state:'AVAILABLE'}};
const row=(shopId:string,over:any={})=>({shopId,items:'AVAILABLE',pay:'AVAILABLE',frequency:'AVAILABLE',conversion:'AVAILABLE',...over});
const coverage=(ids:string[],extra:any={})=>({version:1,shops:ids.map(id=>row(id)),brand,...extra});
const payload=(ids:string[],extra:any={},periodTo='2026-12-08')=>({periodFrom:'2026-12-02',periodTo,comparisonFrom:'2026-11-25',comparisonTo:'2026-12-01',
 shops:ids.map(shopId=>({shopId,shopName:'Branch '+shopId,business:{shop_income:'100',shop_valid_order_num:'10'},businessComparison:{from:'2026-11-25',to:'2026-12-01',sales:90,orders:9,verifiedBy:'SOURCE_CHANGE_RATIOS'}})),
 customers:{pay:[],frequency:[],conversion:[{code:'c',value:'1'}],byShop:ids.map(shopId=>({shopId,pay:[{code:'shop_merchant_txn_user_num',value:'5'}],frequency:[{}],conversion:[{}]}))},
 items:[],itemsByShop:ids.map(shopId=>({shopId,shopName:'Branch '+shopId,items:[],total:0,complete:true})),
 coverage:{frequencyContextVerified:true,business:true,service:true,customers:1,items:false,itemStores:ids.length},...extra});
const leaks=(value:unknown,...needles:string[])=>{const text=JSON.stringify(value);return [SENTINEL,'reasons','datasetCoverageBrand','"datasetCoverage"',...needles].filter(n=>text.includes(n));};

test('single account: full view shows each branch and the brand states, never raw coverage or reasons',()=>{
 const s=scopeKeetaSnapshot(mergeKeetaAccounts([{accountKey:'frb-kabab',payload:payload(['1','2'],{datasetCoverage:coverage(['1','2'])}),observedAt:'2026-12-09T10:00:00Z'}]),new Set(['1','2']));
 assert.equal(s.brandScopeAvailable,true);
 assert.deepEqual(s.coverageView,{version:1,shops:[row('1'),row('2')],brand:{items:'SOURCE_REJECTED',pay:'SOURCE_REJECTED',frequency:'RESPONSE_INVALID',conversion:'AVAILABLE'}});
 assert.deepEqual(leaks(s),[]);
});

test('restricted scope: rows of visible branches only, UNKNOWN without a row, no brand and no foreign metadata',()=>{
 const two=mergeKeetaAccounts([
  {accountKey:'kabab-fareej',payload:payload(['1','2','4'],{datasetCoverage:{...coverage(['1','2','4']),shops:[row('1',{items:'INCOMPLETE'}),row('2')]}}),observedAt:'2026-12-09T10:00:00Z'},
  {accountKey:'frb-kabab',payload:payload(['3'],{datasetCoverage:coverage(['3'])}),observedAt:'2026-12-09T11:00:00Z'}]);
 const s=scopeKeetaSnapshot(two,new Set(['1','4']));
 assert.equal(s.brandScopeAvailable,false);assert.equal(s.coverageView.brand,null);
 assert.deepEqual(s.coverageView.shops,[row('1',{items:'INCOMPLETE'}),row('4',{items:'UNKNOWN',pay:'UNKNOWN',frequency:'UNKNOWN',conversion:'UNKNOWN'})]);
 assert.equal(s.coverageView.accountBrands&&Object.keys(s.coverageView.accountBrands).length,0);
 assert.deepEqual(leaks(s,'"shopId":"2"','"shopId":"3"','frb-kabab'),[]);
 // Exactly one whole account in scope: that account's brand states, and only that account's.
 const one=scopeKeetaSnapshot(two,new Set(['3']));
 assert.deepEqual(one.coverageView.brand,{items:'SOURCE_REJECTED',pay:'SOURCE_REJECTED',frequency:'RESPONSE_INVALID',conversion:'AVAILABLE'});
 assert.deepEqual(Object.keys(one.coverageView.accountBrands),['frb-kabab']);assert.deepEqual(leaks(one,'kabab-fareej','"shopId":"1"'),[]);
 // Full multi-account view: no merged brand, per-account brand states for the account filter.
 const all=scopeKeetaSnapshot(two,new Set(['1','2','3','4']));
 assert.equal(all.coverageView.brand,null);assert.deepEqual(Object.keys(all.coverageView.accountBrands).sort(),['frb-kabab','kabab-fareej']);
 assert.deepEqual(leaks(all),[]);
});

test('old data and invalid metadata read as UNKNOWN; nothing about them is returned',()=>{
 const unknownRow=(id:string)=>row(id,{items:'UNKNOWN',pay:'UNKNOWN',frequency:'UNKNOWN',conversion:'UNKNOWN'});
 const unknownBrand={items:'UNKNOWN',pay:'UNKNOWN',frequency:'UNKNOWN',conversion:'UNKNOWN'};
 for(const extra of [{},{datasetCoverage:{...coverage(['1']),extra:SENTINEL}},{datasetCoverage:coverage(['1','9'])},{datasetCoverage:{version:1,shops:[row('1',{pay:'NOT_A_STATE'})],brand}}]){
  const s=scopeKeetaSnapshot(mergeKeetaAccounts([{accountKey:'frb-kabab',payload:payload(['1'],extra),observedAt:'2026-12-09T10:00:00Z'}]),new Set(['1']));
  assert.deepEqual(s.coverageView,{version:1,shops:[unknownRow('1')],brand:unknownBrand});assert.deepEqual(leaks(s),[]);
 }
});

const config={ratingsApiUrl:'https://ratings.example/api/ratings/latest',ratingsApiToken:'x'.repeat(40)};
let calls=0;
async function viaProxy(snapshot:any){calls++;return fetchKeetaPerformance(config,async()=>new Response(JSON.stringify({ok:true,platform:'keeta',state:'SUCCESS',snapshot,n:calls}),{headers:{'content-type':'application/json'}}),calls%2===0);}

test('proxy keeps validated coverage and drops invalid coverage without failing the Keeta report',async()=>{
 const merged=mergeKeetaAccounts([{accountKey:'kabab-fareej',payload:payload(['1'],{datasetCoverage:coverage(['1'])}),observedAt:'2026-12-09T10:00:00Z'},{accountKey:'frb-kabab',payload:payload(['3']),observedAt:'2026-12-09T11:00:00Z'}]) as any;
 const good:any=await viaProxy(JSON.parse(JSON.stringify(merged)));
 assert.deepEqual(good.snapshot.datasetCoverage,{version:1,shops:[row('1')]});const fareej=(s:any)=>s.accountReports.find((r:any)=>r.accountKey==='kabab-fareej');
 assert.deepEqual(fareej(good.snapshot).datasetCoverageBrand,brand);
 const bad=JSON.parse(JSON.stringify(merged));bad.datasetCoverage.shops.push(row('99'));fareej(bad).datasetCoverageBrand={...brand,note:SENTINEL};
 const dropped:any=await viaProxy(bad);
 assert.equal(dropped.state,'SUCCESS');assert.equal(dropped.snapshot.datasetCoverage,undefined);assert.equal(fareej(dropped.snapshot).datasetCoverageBrand,undefined);
 assert.ok(!JSON.stringify(dropped).includes(SENTINEL));assert.equal(dropped.snapshot.shops.length,2);
});

async function periodsDb(rows:{account:string;periodTo:string;observedAt:string;payload:any}[]){
 const db=new PGlite();
 await db.exec('CREATE TABLE keeta_performance_snapshots(run_id uuid,period_from date,period_to date,comparison_from date,comparison_to date,observed_at timestamptz,payload jsonb,account_key text)');
 await db.exec('CREATE TABLE keeta_performance_period_snapshots(id uuid,period_from date,period_to date,comparison_from date,comparison_to date,observed_at timestamptz,payload jsonb,account_key text)');
 for(const [i,r] of rows.entries())await db.query("INSERT INTO keeta_performance_snapshots VALUES($1,$2::date-6,$2,'2026-11-25','2026-12-01',$3,$4::jsonb,$5)",[`00000000-0000-4000-8000-00000000000${i}`,r.periodTo,r.observedAt,JSON.stringify(r.payload),r.account]);
 return {db,client:{query:(q:any)=>db.query(q.text,q.values)}};
}

test('direct RCC read path (latest and exact period) carries coverage through merge and scope',async()=>{
 const {db,client}=await periodsDb([{account:'frb-kabab',periodTo:'2026-12-08',observedAt:'2026-12-09T10:00:00Z',payload:payload(['1','2'],{datasetCoverage:coverage(['1','2'])})}]);
 try{
  for(const period of [undefined,{startDate:'2026-12-02',endDate:'2026-12-08'}]){
   const data:any=await readKeetaPeriod(period,client);
   const s=scopeKeetaSnapshot(data.snapshot,new Set(['2']));
   assert.deepEqual(s.coverageView.shops,[row('2')]);assert.equal(s.coverageView.brand,null);assert.deepEqual(leaks(s,'"shopId":"1"'),[]);
  }
 }finally{await db.close();}
});

test('after a collector rollback, saved coverage is still validated and scoped; newer reports are UNKNOWN',async()=>{
 // A report saved by the new collector stays readable after the collector is rolled back.
 const {db,client}=await periodsDb([
  {account:'kabab-fareej',periodTo:'2026-12-08',observedAt:'2026-12-09T10:00:00Z',payload:payload(['1','2'],{datasetCoverage:coverage(['1','2'])})},
  {account:'frb-kabab',periodTo:'2026-12-08',observedAt:'2026-12-09T11:00:00Z',payload:payload(['3'],{datasetCoverage:coverage(['3'])})}]);
 try{
  let s=scopeKeetaSnapshot((await readKeetaPeriod({startDate:'2026-12-02',endDate:'2026-12-08'},client) as any).snapshot,new Set(['1']));
  assert.deepEqual(s.coverageView.shops,[row('1')]);assert.equal(s.coverageView.brand,null);assert.deepEqual(leaks(s,'"shopId":"2"','"shopId":"3"','frb-kabab'),[]);
  // The rolled-back collector then saves a newer week without the field for one account.
  await db.query("INSERT INTO keeta_performance_snapshots VALUES('00000000-0000-4000-8000-000000000009','2026-12-03','2026-12-09','2026-11-26','2026-12-02','2026-12-10T10:00:00Z',$1::jsonb,'kabab-fareej')",[JSON.stringify({...payload(['1','2'],{},'2026-12-09'),periodFrom:'2026-12-03',comparisonFrom:'2026-11-26',comparisonTo:'2026-12-02'})]);
  s=scopeKeetaSnapshot((await readKeetaPeriod(undefined,client) as any).snapshot,new Set(['1','2']));
  assert.equal(s.periodTo,'2026-12-09');assert.deepEqual(s.coverageView.shops.map((r:any)=>r.pay),['UNKNOWN','UNKNOWN']);assert.deepEqual(leaks(s),[]);
 }finally{await db.close();}
});

test('Growth output is identical with and without datasetCoverage',async()=>{
 const now=new Date('2026-12-10T08:00:00Z'),growth=async(extra:any)=>{
  const merged=mergeKeetaAccounts([{accountKey:'frb-kabab',payload:payload(['1','2'],extra),observedAt:'2026-12-09T10:00:00Z'}]) as any;
  return readKeetaGrowth({state:'SUCCESS',snapshot:scopeKeetaSnapshot({...merged,observedAt:'2026-12-09T10:00:00.000Z'},new Set(['1']))},{query:async()=>assert.fail('no history read')},now);
 };
 assert.deepEqual(await growth({datasetCoverage:coverage(['1','2'])}),await growth({}));
});

function ui(){const c=vm.createContext({Intl,escapeHtml:(s:string)=>s,storeIdentity:(s:any)=>({displayName:s.storeName})});vm.runInContext(fs.readFileSync(new URL('../public/keeta-performance.js',import.meta.url),'utf8'),c);return {run:(s:string)=>vm.runInContext(s,c),set:(s:any)=>{c.snap=s;}};}
const view=(ids:string[],brandState:string|null,extra:any={})=>scopeKeetaSnapshot(mergeKeetaAccounts([{accountKey:'frb-kabab',payload:payload(ids,{datasetCoverage:{version:1,shops:ids.map(id=>row(id,extra)),brand:brandState?{items:{state:brandState},pay:{state:brandState},frequency:{state:brandState},conversion:{state:'AVAILABLE'}}:brand}}),observedAt:'2026-12-09T10:00:00Z'}]),new Set(ids));

test('UI text follows the saved state: rejection, invalid response and failure are named differently',()=>{
 const u=ui();
 for(const [state,text] of [['SOURCE_REJECTED','Keeta rejected the brand request'],['RESPONSE_INVALID','unrecognised response'],['FAILED','collection failed'],['PORTAL_NOT_READY','portal was not ready']] as const){
  u.set(view(['1','2'],state));u.run("keetaPerformanceState.customerShop='all';keetaPerformanceState.itemShop='all';keetaPerformanceState.customerMode='overview'");
  const customers=u.run('kpCustomers(snap)'),items=u.run('kpItems(snap)');
  assert.match(customers,new RegExp('Brand order customers unavailable: [^<]*'+text));assert.match(items,new RegExp('Brand item ranking unavailable: [^<]*'+text));
  if(state!=='SOURCE_REJECTED')assert.doesNotMatch(customers+items,/rejected/);
  assert.doesNotMatch(customers,/Brand conversion unavailable/);assert.match(customers,/Order customers: 2 of 2 complete/);assert.match(items,/Items: 2 of 2 complete/);
 }
});

test('UI branch coverage counts the displayed branches and reports UNKNOWN; old reports keep previous text',()=>{
 const u=ui(),s=view(['1','2'],'SOURCE_REJECTED');s.coverageView.shops[1].items='UNKNOWN';s.coverageView.shops[1].pay='FAILED';
 u.set(s);u.run("keetaPerformanceState.customerShop='all';keetaPerformanceState.itemShop='all';keetaPerformanceState.customerMode='overview'");
 assert.match(u.run('kpItems(snap)'),/Items: 1 of 2 complete \(1 unknown\)/);assert.match(u.run('kpCustomers(snap)'),/Order customers: 1 of 2 complete/);
 // Restricted view: branch selection only, no brand option, no brand notice.
 const restricted=scopeKeetaSnapshot(mergeKeetaAccounts([{accountKey:'kabab-fareej',payload:payload(['1','2'],{datasetCoverage:coverage(['1','2'])}),observedAt:'2026-12-09T10:00:00Z'},{accountKey:'frb-kabab',payload:payload(['3']),observedAt:'2026-12-09T10:00:00Z'}]),new Set(['2']));
 u.set(restricted);u.run("keetaPerformanceState.customerShop='all';keetaPerformanceState.itemShop='all'");
 const html=u.run('kpCustomers(snap)')+u.run('kpItems(snap)');assert.doesNotMatch(html,/All active branches|Brand order customers unavailable|Brand item ranking unavailable/);assert.match(html,/Order customers: 1 of 1 complete/);
 // Old report: no coverage line, the previous brand item message.
 const old=scopeKeetaSnapshot(mergeKeetaAccounts([{accountKey:'frb-kabab',payload:payload(['1']),observedAt:'2026-12-09T10:00:00Z'}]),new Set(['1']));delete old.coverageView;
 u.set(old);u.run("keetaPerformanceState.itemShop='all'");const legacy=u.run('kpItems(snap)');assert.match(legacy,/Brand item data is incomplete/);assert.doesNotMatch(legacy,/data-branch-coverage/);
 // Old report through the new scope: every state is UNKNOWN, which is not shown as unavailable or as 0 of N.
 u.set(scopeKeetaSnapshot(mergeKeetaAccounts([{accountKey:'frb-kabab',payload:payload(['1']),observedAt:'2026-12-09T10:00:00Z'}]),new Set(['1'])));
 u.run("keetaPerformanceState.customerShop='all'");const unknown=u.run('kpCustomers(snap)')+u.run('kpItems(snap)');
 assert.match(unknown,/Brand item data is incomplete/);assert.doesNotMatch(unknown,/data-brand-coverage|ranking unavailable|data-branch-coverage|0 of 1/);
 // EMPTY is data, not an unavailable brand total.
 u.set(view(['1'],'EMPTY'));assert.doesNotMatch(u.run("kpCustomers(snap)")+u.run("kpItems(snap)"),/data-brand-coverage|ranking unavailable/);
 // One branch known, one unknown: counts name the unknown branch instead of hiding it.
 const mixed=view(['1','2'],'SOURCE_REJECTED');mixed.coverageView.shops[1]={shopId:'2',items:'UNKNOWN',pay:'UNKNOWN',frequency:'UNKNOWN',conversion:'UNKNOWN'};u.set(mixed);
 assert.match(u.run('kpItems(snap)'),/Items: 1 of 2 complete \(1 unknown\)/);
});
