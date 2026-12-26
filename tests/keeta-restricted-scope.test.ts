import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {authDatabase} from '../src/auth.ts';
import {scopeKeetaPerformance} from '../src/services/branch-identity.ts';
import {fetchGrowth} from '../src/services/growth.ts';
import {createCloudHandler} from '../src/cloud-api.ts';
import {mergeKeetaAccounts} from '../src/services/keeta-account-merge.ts';

// Synthetic branches only. Shop 1 is the one the restricted user may see.
const user:any={id:'u',role:'branch_manager',isOwner:false,features:['keeta.performance'],scopes:[{type:'branch',key:'b1'}]};
const day=(offset:number)=>new Date(Date.parse('2026-10-20T00:00:00Z')+offset*86400000).toISOString().slice(0,10);
const now=new Date('2026-10-21T08:00:00Z');
const metric=(value:string)=>[{code:'shop_avg_closing_duration',value}];
const shop=(id:string,extra:any={})=>({shopId:id,shopName:'Kabab Fareej - Synthetic '+id,business:{shop_income:'100',shop_valid_order_num:'5'},
 businessComparison:{from:day(-13),to:day(-7),verifiedBy:'SOURCE_CHANGE_RATIOS',sales:'80',orders:'4'},opening:metric('1'),ready:metric('1'),...extra});
const accountWide={frequencyContextVerified:true,business:true,service:true,customers:3,items:true,opening:91,ready:92,itemStores:93,orderCounts:{available:94,expected:95}};
const base=(shops:any[],observedAt:string)=>({version:1,platform:'KEETA',period:'7d',periodFrom:day(-6),periodTo:day(0),comparisonFrom:day(-13),comparisonTo:day(-7),observedAt,shops,
 customers:{pay:[{value:'ACCOUNT-WIDE'}],frequency:[],conversion:[],byShop:shops.map(s=>({shopId:s.shopId,pay:[{value:'p'}],frequency:[{value:'f'}],conversion:[{value:'c'}]}))},
 items:[{name:'ACCOUNT-WIDE'}],itemsByShop:shops.map(s=>({shopId:s.shopId,shopName:s.shopName,items:[],total:0,complete:true})),coverage:{...accountWide}});
const accountWideText=/ACCOUNT-WIDE|HIDDEN|"opening":9\d|"ready":9\d|itemStores":9\d|orderCounts|frequencyContextVerified|"business":true|"service":true/;

async function withRegistry(run:()=>Promise<void>){
 const previous=process.env.DATABASE_URL;process.env.DATABASE_URL='postgres://synthetic:synthetic@127.0.0.1:1/synthetic';
 const db=new PGlite(),pool:any=authDatabase(),original=pool.query;
 pool.query=async(query:any,values?:unknown[])=>{const r=await db.query(typeof query==='string'?query:query.text,(typeof query==='string'?values:query.values)??[]);return {rows:r.rows,rowCount:r.rows.length};};
 try{
  await db.exec(`
   CREATE TABLE dashboard_branches(id text PRIMARY KEY,canonical_key text NOT NULL UNIQUE,brand text NOT NULL,branch_name text NOT NULL,display_name text NOT NULL,active boolean NOT NULL DEFAULT true);
   CREATE TABLE dashboard_branch_sources(source_type text NOT NULL,source_id text NOT NULL,branch_id text NOT NULL,source_name text NOT NULL,last_seen_at timestamptz DEFAULT now(),PRIMARY KEY(source_type,source_id));`);
  for(const id of ['1','2','3']){
   await db.query('INSERT INTO dashboard_branches VALUES($1,$2,$3,$4,$5,true)',['b'+id,'kabab fareej|synthetic '+id,'Kabab Fareej','Synthetic '+id,'Synthetic '+id]);
   await db.query("INSERT INTO dashboard_branch_sources(source_type,source_id,branch_id,source_name) VALUES('performance:keeta',$1,$2,'s')",[id,'b'+id]);
  }
  await run();
 }finally{pool.query=original;if(previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=previous;await db.close();}
}
const scoped=async(snapshot:any)=>(await scopeKeetaPerformance({ok:true,platform:'keeta',state:'SUCCESS',snapshot} as any,user) as any).snapshot;

test('Keeta restricted branch scope',async t=>withRegistry(async()=>{
 await t.test('part of one account: coverage comes only from the visible branch',async()=>{
  const merged=mergeKeetaAccounts([{accountKey:'kabab-fareej',payload:base([shop('1',{opening:[]}),shop('2')],day(0)+'T05:00:00Z'),observedAt:day(0)+'T05:00:00Z'}]);
  const result=await scoped(merged);
  assert.deepEqual(result.coverage,{scope:'VISIBLE_BRANCHES',branches:1,opening:0,ready:1,itemStores:1});
  assert.equal(result.observedAt,day(0)+'T05:00:00.000Z');
  assert.deepEqual(result.accountCoverage,{completeness:'UNKNOWN',included:['kabab-fareej'],missing:[]});
  assert.doesNotMatch(JSON.stringify(result),accountWideText);
 });
 await t.test('values without a per-branch source stay unavailable',async()=>{
  const legacy:any=base([shop('1'),shop('2')],day(0)+'T05:00:00Z');delete legacy.itemsByShop;delete legacy.shops[0].opening;delete legacy.shops[0].ready;
  assert.deepEqual((await scoped(legacy)).coverage,{scope:'VISIBLE_BRANCHES',branches:1});
 });
 await t.test('part of one account beside hidden accounts: no account flags or counts',async()=>{
  const row=(accountKey:string,shops:any[],at:string)=>({accountKey,payload:base(shops,at),observedAt:at});
  const merged=mergeKeetaAccounts([row('kabab-fareej',[shop('1'),shop('2')],day(0)+'T06:00:00Z'),row('frb-kabab',[shop('3')],day(0)+'T01:00:00Z')]);
  const result=await scoped(merged);
  assert.deepEqual(result.coverage,{scope:'VISIBLE_BRANCHES',branches:1,opening:1,ready:1,itemStores:1});
  assert.equal(result.observedAt,day(0)+'T06:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(result),/frb-kabab|T01:00|orderCounts|"opening":9\d/);
 });
 await t.test('a snapshot without account provenance gives a restricted user no save time or extra metadata',async()=>{
  const external:any={...base([shop('1'),shop('2')],day(0)+'T01:00:00Z'),sourceNote:'HIDDEN',accountCoverage:{included:['frb-kabab','taazaa-mumbai'],missing:['frb-shawarma']},missingAccountShops:[{accountKey:'frb-shawarma',shopIds:['2']}]};
  const data=await scopeKeetaPerformance({ok:true,platform:'keeta',state:'SUCCESS',snapshot:external,generatedFor:'HIDDEN'} as any,user) as any;
  assert.deepEqual(Object.keys(data).sort(),['ok','platform','snapshot','state']);
  assert.equal(data.snapshot.observedAt,null);
  assert.deepEqual(data.snapshot.accountCoverage,{completeness:'UNKNOWN',included:[],missing:[]});
  assert.doesNotMatch(JSON.stringify(data),accountWideText);
  assert.doesNotMatch(JSON.stringify(data),/T01:00|frb-|taazaa|missingAccountShops|sourceNote/);
 });
 await t.test('Growth through the separate ratings API: restricted user, snapshot without accountReports',async()=>{
  const upstream={ok:true,platform:'keeta',state:'SUCCESS',generatedFor:'HIDDEN',snapshot:{...base([shop('1'),shop('2')],day(0)+'T01:00:00Z'),sourceNote:'HIDDEN'}};
  const fetcher=async()=>new Response(JSON.stringify(upstream),{headers:{'content-type':'application/json'}});
  const run=async(viewer:any)=>(await fetchGrowth(viewer,{RATINGS_API_URL:'https://ratings.example/api/ratings/latest',RATINGS_API_TOKEN:'x'.repeat(40)} as any,fetcher as any,{now,db:{query:async()=>({rows:[]})}})).platforms.find((p:any)=>p.platform==='keeta') as any;
  const restricted=await run(user);
  assert.equal(restricted.state,'SUCCESS');assert.equal(restricted.observedAt,null);
  assert.deepEqual(restricted.rows.map((r:any)=>[r.identity,r.eligible,r.reason]),[['KEETA;1',false,'COLLECTION_TIME_UNAVAILABLE']]);
  assert.doesNotMatch(JSON.stringify(restricted),/KEETA;2|Synthetic 2|T01:00|HIDDEN|ACCOUNT-WIDE/);
  // A user who sees every branch of the snapshot keeps the source's save time.
  const full=await run({...user,scopes:[{type:'brand',key:'Kabab Fareej'}],role:'brand_manager'});
  assert.equal(full.observedAt,day(0)+'T01:00:00Z');assert.equal(full.rows.length,2);assert.equal(full.rows[0].eligible,true);
 });
 await t.test('GET dataset=keeta without a period selector keeps only the authorized account',async()=>{
  const viewer={...user,id:'v'},at=day(0)+'T05:00:00.000Z',hiddenAt=day(0)+'T01:00:00.000Z';
  const get=async(snapshot:any)=>{
   let status=0,text='';
   const fetcher=async()=>new Response(JSON.stringify({ok:true,platform:'keeta',state:'SUCCESS',snapshot}),{headers:{'content-type':'application/json'}});
   const response:any={set statusCode(v:number){status=v;},setHeader(){},end(v:string){text=v;}};
   await createCloudHandler('performance',{RATINGS_API_URL:'https://ratings.example/api/ratings/latest',RATINGS_API_TOKEN:'x'.repeat(40)} as any,fetcher as any,async()=>viewer)({method:'GET',url:'/api/dashboard/performance/latest?dataset=keeta',headers:{}} as any,response);
   assert.equal(status,200);return {body:JSON.parse(text),text};
  };
  // Shapes follow the producer: one saved account sends accountCoverage only.
  const single=(ids:string[],key:string)=>({...base(ids.map(id=>shop(id)),at),accountCoverage:{included:[key],missing:[]}});
  const own=await get(single(['1','2'],'kabab-fareej'));
  assert.equal(own.body.snapshot.observedAt,at);assert.deepEqual(own.body.snapshot.shops.map((s:any)=>s.shopId),['1']);
  assert.deepEqual(own.body.snapshot.accountCoverage,{completeness:'UNKNOWN',included:['kabab-fareej'],missing:[]});
  assert.deepEqual(own.body.snapshot.coverage,{scope:'VISIBLE_BRANCHES',branches:1,opening:1,ready:1,itemStores:1});
  assert.doesNotMatch(own.text,accountWideText);assert.doesNotMatch(own.text,/Synthetic 2/);
  const foreign=await get(single(['3'],'frb-kabab'));
  assert.deepEqual(foreign.body,{ok:true,platform:'keeta',state:'EMPTY',snapshot:null});
  const report=(accountKey:string,shopIds:string[],observedAt:string)=>({accountKey,shopIds,observedAt,customers:{pay:[],frequency:[],conversion:[]},items:[],coverage:{...accountWide}});
  const both=await get({...base([shop('1'),shop('3')],hiddenAt),accountReports:[report('kabab-fareej',['1'],at),report('frb-kabab',['3'],hiddenAt)],accountCoverage:{included:['kabab-fareej','frb-kabab'],missing:['taazaa-mumbai']}});
  assert.equal(both.body.snapshot.observedAt,at);assert.deepEqual(both.body.snapshot.accountCoverage.included,['kabab-fareej']);
  assert.doesNotMatch(both.text,/frb-kabab|taazaa|Synthetic 3|T01:00/);
  const unknown=await get(base([shop('1'),shop('2')],hiddenAt));
  assert.equal(unknown.body.snapshot.observedAt,null);assert.deepEqual(unknown.body.snapshot.accountCoverage,undefined);
  assert.doesNotMatch(unknown.text,/T01:00|Synthetic 2/);
 });
}));

test('Growth pages explain an unavailable collection time instead of calling it stale',()=>{
 for(const file of ['growth.js','data-trust.js']){
  const source=fs.readFileSync(new URL('../public/'+file,import.meta.url),'utf8'),entry=source.slice(source.indexOf('COLLECTION_TIME_UNAVAILABLE:'));
  assert.ok(source.includes('COLLECTION_TIME_UNAVAILABLE:'),file);assert.ok(entry.slice(0,100).includes("'Collection time is unavailable for your branches'"),file);
 }
});
test('Keeta page shows missing customer data and unavailable account coverage for a partial selection',()=>{
 const render=(byShop:any[])=>{
  const main={innerHTML:''};
  const context:any=vm.createContext({Intl,main,state:{tab:'keeta-performance'},document:{getElementById:()=>null},escapeHtml:String,storeIdentity:(row:any)=>({displayName:row.storeName}),formatTime:String,ago:()=>'saved',setTimeout:()=>0,clearTimeout:()=>{},
   data:{state:'SUCCESS',snapshot:{periodFrom:day(-6),periodTo:day(0),observedAt:null,shops:[{shopId:'1',shopName:'One'}],customers:{byShop},items:[],brandScopeAvailable:false,coverage:{scope:'VISIBLE_BRANCHES',branches:1}}}});
  vm.runInContext(fs.readFileSync(new URL('../public/branch-labels.js',import.meta.url),'utf8'),context);vm.runInContext(fs.readFileSync(new URL('../public/keeta-performance.js',import.meta.url),'utf8'),context);
  vm.runInContext('kpPeriodListeners=()=>{};keetaPerformanceState.cache=data',context);
  try{vm.runInContext('paintKeetaPerformance()',context);}catch(error){if(!main.innerHTML)throw error;}
  return main.innerHTML;
 };
 const absent=render([]);
 assert.match(absent,/Partial customer data/);assert.match(absent,/Account-wide coverage is not shown/);assert.match(absent,/data-health="UNKNOWN"/);
 assert.doesNotMatch(render([{shopId:'1',pay:[1],frequency:[1],conversion:[1]}]),/Partial customer data/);
});
