import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {authDatabase} from '../src/auth.ts';
import {createCloudHandler} from '../src/cloud-api.ts';
import {scopeKeetaPerformance} from '../src/services/branch-identity.ts';
import {readKeetaGrowth} from '../src/services/growth.ts';
import {readKeetaPeriod} from '../src/services/keeta-periods.ts';

// Synthetic accounts and an in-memory database only; nothing connects anywhere.
const accounts={
 fareej:{key:'kabab-fareej',id:'101',name:'Kabab Fareej - Synthetic',brand:'Kabab Fareej'},
 shawarma:{key:'frb-shawarma',id:'202',name:'FRB - Synthetic',brand:'FRB Shawarma'},
 kabab:{key:'frb-kabab',id:'303',name:'FRB - Synthetic',brand:'FRB Kabab'},
 taazaa:{key:'taazaa-mumbai',id:'404',name:'Synthetic',brand:'Taazaa Mumbai'}
};
type Account=typeof accounts.fareej;
const admin:any={id:'a',role:'admin',isOwner:true,features:null,scopes:[]};
const manager=(...scoped:Account[]):any=>({id:'m',role:'brand_manager',isOwner:false,features:['keeta.performance'],scopes:scoped.map(a=>({type:'brand',key:a.brand}))});

async function withDatabase(run:(tools:any)=>Promise<void>){
 const previous=process.env.DATABASE_URL;process.env.DATABASE_URL='postgres://synthetic:synthetic@127.0.0.1:1/synthetic';
 const db=new PGlite(),pool:any=authDatabase(),original=pool.query;
 let failing:RegExp|undefined;
 pool.query=async(query:any,values?:unknown[])=>{
  const text=typeof query==='string'?query:query.text;
  if(failing?.test(text))throw Object.assign(Error('synthetic'),{code:'57014'});
  const result=await db.query(text,(typeof query==='string'?values:query.values)??[]);return {rows:result.rows,rowCount:result.rows.length};
 };
 try{
  await db.exec(`
   CREATE TABLE dashboard_branches(id text PRIMARY KEY,canonical_key text NOT NULL UNIQUE,brand text NOT NULL,branch_name text NOT NULL,display_name text NOT NULL,active boolean NOT NULL DEFAULT true);
   CREATE TABLE dashboard_branch_sources(source_type text NOT NULL,source_id text NOT NULL,branch_id text NOT NULL,source_name text NOT NULL,last_seen_at timestamptz DEFAULT now(),PRIMARY KEY(source_type,source_id));
   CREATE TABLE keeta_performance_snapshots(period_from date,period_to date,observed_at timestamptz,payload jsonb,account_key text);
   CREATE TABLE keeta_performance_period_snapshots(period_from date,period_to date,observed_at timestamptz,payload jsonb,account_key text);`);
  const save=async(account:Account,from:string,to:string,observedAt:string,opening=1,table='keeta_performance_period_snapshots')=>{
   const payload={periodFrom:from,periodTo:to,comparisonFrom:from,comparisonTo:to,
    shops:[{shopId:account.id,shopName:account.name,business:{shop_valid_order_num:'5',shop_income:'50'}}],
    customers:{pay:[{value:account.id}],frequency:[],conversion:[],byShop:[{shopId:account.id}]},items:[{name:account.key}],itemsByShop:[{shopId:account.id,items:[]}],
    coverage:{frequencyContextVerified:true,business:true,service:true,customers:3,items:true,itemStores:1,opening,ready:1}};
   await db.query(`INSERT INTO ${table} VALUES($1,$2,$3,$4::jsonb,$5)`,[from,to,observedAt,JSON.stringify(payload),account.key]);
  };
  const get=async(user:any,query:string)=>{
   let body='';const response:any={statusCode:200,setHeader(){},end(value:string){body=value;}};
   await createCloudHandler('performance',{} as any,async()=>{throw Error('NETWORK_FORBIDDEN');},async()=>user)({method:'GET',url:'/api/dashboard/performance/latest?dataset=keeta&'+query,headers:{}} as any,response);
   return {status:response.statusCode,body:JSON.parse(body),raw:body};
  };
  const registered=async()=>(await db.query<{source_id:string}>('SELECT source_id FROM dashboard_branch_sources ORDER BY source_id')).rows.map(row=>row.source_id);
  await run({save,get,registered,fail:(pattern?:RegExp)=>{failing=pattern;},db:pool});
 }finally{
  pool.query=original;if(previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=previous;
  await db.close();
 }
}
const day=(date:string)=>`startDate=${date}&endDate=${date}`;
const emptyBody={ok:true,platform:'keeta',state:'EMPTY',snapshot:null,request:null,canRequest:false,dispatchConfigured:false};

test('Keeta account coverage over the performance API',async t=>withDatabase(async({save,get,registered,fail,db})=>{
 const {fareej,shawarma,kabab,taazaa}=accounts;
 await t.test('one of two accounts has the exact period: completeness stays unknown',async()=>{
  await save(shawarma,'2026-09-01','2026-09-01','2026-09-02T05:00:00Z');
  await save(fareej,'2026-09-02','2026-09-02','2026-09-03T05:00:00Z');
  const {status,body}=await get(admin,day('2026-09-02'));
  assert.equal(status,200);assert.equal(body.state,'SUCCESS');
  assert.deepEqual(body.snapshot.accountCoverage,{completeness:'UNKNOWN',included:['kabab-fareej'],missing:[]});
  assert.ok(!('missingAccountShops'in body.snapshot));
 });
 await t.test('an account without any saved history is never named or counted as covered',async()=>{
  await save(fareej,'2026-09-03','2026-09-03','2026-09-04T05:00:00Z');
  const {body,raw}=await get(admin,day('2026-09-03'));
  assert.deepEqual(body.snapshot.accountCoverage,{completeness:'UNKNOWN',included:['kabab-fareej'],missing:[]});
  assert.ok(!raw.includes('taazaa'));
 });
 await t.test('all accounts present still does not claim completeness',async()=>{
  await save(fareej,'2026-09-04','2026-09-04','2026-09-05T05:00:00Z');
  await save(shawarma,'2026-09-04','2026-09-04','2026-09-05T06:00:00Z');
  const {body}=await get(admin,day('2026-09-04'));
  assert.equal(body.snapshot.accountCoverage.completeness,'UNKNOWN');
  assert.deepEqual([...body.snapshot.accountCoverage.included].sort(),['frb-shawarma','kabab-fareej']);
 });
 await t.test('a user with no visible branch receives only EMPTY, with no period, save time or account',async()=>{
  await save(fareej,'2026-09-05','2026-09-05','2026-09-06T05:00:00Z');
  const {status,body,raw}=await get(manager(shawarma),day('2026-09-05'));
  assert.equal(status,200);assert.deepEqual(body,emptyBody);
  assert.doesNotMatch(raw,/2026-09|kabab|Fareej|observedAt/i);
  const growth=await readKeetaGrowth(await scopeKeetaPerformance(await readKeetaPeriod({startDate:'2026-09-05',endDate:'2026-09-05'},db) as any,manager(shawarma)),db);
  assert.deepEqual([growth.state,growth.period,growth.observedAt,growth.rows],['EMPTY',null,null,[]]);
 });
 await t.test('one visible account takes its own save time and coverage, not the other account\'s',async()=>{
  await save(fareej,'2026-09-06','2026-09-06','2026-09-07T01:00:00Z',7);
  await save(shawarma,'2026-09-06','2026-09-06','2026-09-07T09:00:00Z',1);
  const {body,raw}=await get(manager(shawarma),day('2026-09-06'));
  assert.equal(body.snapshot.observedAt,'2026-09-07T09:00:00.000Z');assert.equal(body.snapshot.coverage.opening,1);
  assert.deepEqual(body.snapshot.accountCoverage,{completeness:'UNKNOWN',included:['frb-shawarma'],missing:[]});
  assert.doesNotMatch(raw,/kabab-fareej|Fareej|T01:00/);
 });

 // Latest weekly view: Fareej, Shawarma and Taazaa share the newest week; FRB Kabab only has an older one.
 const weekly='keeta_performance_snapshots';
 await save(fareej,'2026-09-20','2026-09-26','2026-09-27T05:00:00Z',1,weekly);
 await save(shawarma,'2026-09-20','2026-09-26','2026-09-27T06:00:00Z',2,weekly);
 await save(taazaa,'2026-09-20','2026-09-26','2026-09-27T01:00:00Z',50,weekly);
 await save(kabab,'2026-09-13','2026-09-19','2026-09-20T05:00:00Z',1,weekly);
 const before=await registered();

 await t.test('several authorized accounts with incomplete coverage, without the unauthorized ones',async()=>{
  const {body,raw}=await get(manager(fareej,shawarma),'latest=1');
  assert.deepEqual([...body.snapshot.accountCoverage.included].sort(),['frb-shawarma','kabab-fareej']);
  assert.deepEqual(body.snapshot.accountCoverage.missing,[]);
  assert.equal(body.snapshot.accountCoverage.completeness,'UNKNOWN');
  assert.equal(body.snapshot.observedAt,'2026-09-27T05:00:00.000Z');assert.equal(body.snapshot.coverage.opening,3);
  assert.deepEqual(body.snapshot.shops.map((shop:any)=>shop.shopId).sort(),['101','202']);
  assert.doesNotMatch(raw,/taazaa|frb-kabab|FRB Kabab|T01:00|missingAccountShops/i);
 });
 await t.test('a known missing account stays unnamed until it has a registered branch the user may see',async()=>{
  const {body,raw}=await get(manager(fareej,kabab),'latest=1');
  assert.deepEqual(body.snapshot.accountCoverage.missing,[]);assert.doesNotMatch(raw,/frb-kabab/);
  const privileged=await get(admin,'latest=1');
  assert.deepEqual(privileged.body.snapshot.accountCoverage.missing,['frb-kabab']);
  // Looking up the absent account must not register its branches.
  assert.ok(!(await registered()).includes('303'));assert.ok(!before.includes('303'));
 });
 await t.test('a registered, authorized missing account is preserved through scoping',async()=>{
  await db.query("INSERT INTO dashboard_branches VALUES('b303','frb kabab|synthetic','FRB Kabab','Synthetic','FRB Kabab Synthetic',true)");
  await db.query("INSERT INTO dashboard_branch_sources(source_type,source_id,branch_id,source_name) VALUES('performance:keeta','303','b303','Synthetic')");
  assert.deepEqual((await get(manager(fareej,kabab),'latest=1')).body.snapshot.accountCoverage.missing,['frb-kabab']);
  assert.deepEqual((await get(manager(fareej,shawarma),'latest=1')).body.snapshot.accountCoverage.missing,[]);
  // Only the missing account is in scope: no metadata of the newer report.
  assert.deepEqual((await get(manager(kabab),'latest=1')).body,{ok:true,platform:'keeta',state:'EMPTY',snapshot:null});
 });
 await t.test('read failures remain errors rather than EMPTY or missing accounts',async()=>{
  let date=10;
  for(const pattern of [/FROM keeta_performance_period_snapshots/,/FROM keeta_performance_snapshots/,/FROM dashboard_branch_sources/,/FROM keeta_performance_requests/]){
   const saved=`2026-09-${date++}`;await save(fareej,saved,saved,saved+'T23:00:00Z');
   fail(pattern);const {status,body}=await get(admin,day(saved));fail();
   assert.equal(status,502,String(pattern));assert.deepEqual(body,{error:'Performance reports are unavailable.'},String(pattern));
  }
  fail(/FROM dashboard_branch_sources/);const latest=await get(admin,'latest=1');fail();
  assert.equal(latest.status,502);
 });
}));

function page(snapshot:any){
 const element={innerHTML:'',textContent:'',querySelector:()=>null,querySelectorAll:()=>[],addEventListener(){}};
 const main={...element};
 const context:any=vm.createContext({Intl,main,state:{tab:'keeta-performance'},document:{getElementById:()=>null,querySelector:()=>null,querySelectorAll:()=>[]},
  escapeHtml:(value:string)=>value.replace(/</g,'&lt;'),storeIdentity:(row:any)=>({displayName:row.storeName}),formatTime:String,ago:()=>'saved',setTimeout:()=>0,clearTimeout:()=>{},data:{state:'SUCCESS',snapshot}});
 vm.runInContext(fs.readFileSync(new URL('../public/branch-labels.js',import.meta.url),'utf8'),context);vm.runInContext(fs.readFileSync(new URL('../public/keeta-performance.js',import.meta.url),'utf8'),context);
 vm.runInContext('kpPeriodListeners=()=>{};keetaPerformanceState.cache=data',context);
 try{vm.runInContext('paintKeetaPerformance()',context);}catch(error){if(!main.innerHTML)throw error;}
 return main.innerHTML;
}
test('Keeta page states that coverage is unknown and labels totals by the branches in the report',()=>{
 const snapshot={periodFrom:'2026-09-01',periodTo:'2026-09-01',observedAt:'2026-09-02T05:00:00Z',shops:[{shopId:'1',shopName:'One',business:{shop_valid_order_num:'5'}}],customers:{byShop:[]},items:[],brandScopeAvailable:true,
  accountCoverage:{completeness:'UNKNOWN',included:['kabab-fareej'],missing:[] as string[]}};
 const unknown=page(snapshot);
 assert.match(unknown,/data-coverage="UNKNOWN"/);assert.match(unknown,/Other branches may be absent/);
 assert.match(unknown,/Report totals · 1 branch in this report/);assert.match(unknown,/1 branch in this report/);
 assert.doesNotMatch(unknown,/active branches|Portfolio totals|Not included/);
 snapshot.accountCoverage.missing=['frb-kabab'];
 assert.match(page(snapshot),/Not included for this period: FRB Kabab\./);
 const legacy:any={...snapshot};delete legacy.accountCoverage;
 assert.match(page(legacy),/Coverage unknown/);
});
