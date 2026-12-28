import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {branchLabels} from '../src/services/branch-display.ts';
import {assemble} from '../src/services/daily-orders.ts';
import {lensCoverage} from '../src/services/lens.ts';
import {projectCoreRatings,projectCoreCatalog,coreRatingBrands} from '../src/core-ratings-api.ts';
import {evaluateEmergencySnapshot,calendarDay} from '../src/services/order-emergency-policy.ts';
import {PGlite} from '@electric-sql/pglite';
import {emergencyRoster,readScopedEmergencies} from '../src/services/order-emergency-reader.ts';

// Owner decisions of 2026-12-28: approved source stores of one physical branch.
const groups:[string,string,Record<string,string>][]=[
 ['Kabab Al Sham','Aweer',{talabat:'781834',keeta:'1644314388',deliveroo:'778123'}],
 ['Kabab Al Sham','Fujairah',{talabat:'1125665',keeta:'1644310820'}],
 ['FRB Shawarma','RAK',{talabat:'1121255',keeta:'1644394256'}],
 ['FRB Shawarma','Barsha',{talabat:'804081',keeta:'1644321538'}],
 ['FRB Shawarma','Hoshi',{talabat:'1121178',keeta:'1644329671'}],
 ['FRB Shawarma','Qusais',{talabat:'797217',keeta:'1644365349'}],
 ['FRB Kabab','Ajman',{talabat:'729488',keeta:'1644169480',noon:'FRBKBBIEQF',deliveroo:'621379'}],
 ['FRB Kabab','RAK',{talabat:'756155',keeta:'1644331248'}],
 ['FRB Kabab','Hoshi',{talabat:'729487',keeta:'1644199440',noon:'FRBKBB74GE'}],
 ['FRB Kabab','Umm Al Daman',{talabat:'765997',keeta:'1644175437',noon:'FRBKBBS0X9'}],
 ['Kabab Fareej','Muteena',{talabat:'618588',keeta:'1644184423',noon:'KBBLFRSTOG',deliveroo:'621369'}],
 ['Taazaa Mumbai','Nahda',{talabat:'802130',keeta:'1644311496'}],
 ['Taazaa Mumbai','RAK',{talabat:'1110120',keeta:'1644335495'}],
];
const platforms=['talabat','keeta','noon','deliveroo'];
const sourceType:Record<string,string>={talabat:'performance:talabat',keeta:'performance:keeta',noon:'rating:noon',deliveroo:'rating:deliveroo'};
const sourceId=(platform:string,id:string)=>platform==='noon'?'NOON;R1;'+id:platform==='deliveroo'?'DELIVEROO;1;'+id:id;
const date='2026-12-27';
const series=(key:string,orders:number)=>({key,points:[{date,orders,complete:true,sales:null,observedAt:'2026-12-28T06:00:00Z',revision:'1'}]});

test('every approved branch is one PDF row holding each platform value once, from separate records',()=>{
 for(const [brand,branch,ids] of groups){
  const entries=Object.entries(ids);
  const roster=entries.map(([p,id],i)=>({id:'record'+i,brand,branch:'saved name '+i,source_type:sourceType[p]!,source_id:sourceId(p,id)}));
  const data=entries.map(([p,id],i)=>series(p+':'+sourceId(p,id),i+1));
  for(const rows of [roster,[...roster].reverse()]){
   const report=assemble(date,rows,data);
   assert.equal(report.rows.length,1,brand+' '+branch);assert.equal(report.rows[0]!.branch,branch);
   for(const [i,[p]] of entries.entries())assert.equal(report.rows[0]!.counts[platforms.indexOf(p)],i+1,brand+' '+branch+' '+p);
  }
  for(const [p,id] of entries){assert.equal(branchLabels.store(p,sourceId(p,id)),branch);assert.equal(branchLabels.group(p,sourceId(p,id)),brand+'|'+branch);}
 }
});
test('a matching name never merges an unapproved record, and two stores of one platform both stay',()=>{
 const row=(id:string,source_type:string,source_id:string)=>({id,brand:'FRB Shawarma',branch:'RAK',source_type,source_id});
 const same=assemble(date,[row('a','performance:talabat','1121255'),row('b','performance:keeta','999')],[series('talabat:1121255',3),series('keeta:999',4)]);
 assert.deepEqual(same.rows.map(r=>r.counts.slice(0,2)).sort(),[[3,null],[null,4]].sort());
 const two=assemble(date,[row('a','performance:talabat','1121255'),row('b','performance:talabat','999')],[series('talabat:1121255',3),series('talabat:999',4)]);
 assert.deepEqual(two.rows.map(r=>r.counts[0]).sort(),[3,4]);
});
test('screen names follow the source ID and saved keys stay unchanged',()=>{
 const c=vm.createContext({});vm.runInContext(fs.readFileSync('public/branch-labels.js','utf8'),c);
 const app=fs.readFileSync('public/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('const brandRules'),app.indexOf('const severity'))+';globalThis.identify=storeIdentity;globalThis.group=groupCloudRows',c);
 const talabat={platform:'talabat',storeIdentityKey:'TB_AE;765997',storeName:'FRB Kabab, Umm Al Daman,Dubai Land'};
 const noon={platform:'noon',storeIdentityKey:'NOON;R1;FRBKBBS0X9',storeName:'FRB Kabab — Umm Al Daman'};
 const joined=(c as any).group([talabat,noon]);
 assert.equal(joined.length,1);assert.equal(joined[0].branch,'Umm Al Daman');assert.equal(joined[0].rows.length,2);
 assert.equal((c as any).identify(talabat).key,'frb kabab|umm al daman dubai land');
});
test('emergency groups join the separate records of one approved branch without changing access keys',()=>{
 const c=vm.createContext({});vm.runInContext(fs.readFileSync('public/emergency-groups.js','utf8'),c);
 const row=(key:string,platform:string,branchKey:string,groupKey:string)=>({key,platform,branchKey,groupKey,brand:'FRB Kabab',name:key,asOf:date,state:'EMERGENCY',currentOrders:0,baselineAverage:6});
 const rows=[row('t1','talabat','t one','g1'),row('t2','talabat','t two','g2'),row('k1','keeta','k one','g1')];
 const found=(c as any).EmergencyGroups.analyze(rows);
 assert.equal(found.length,1);assert.deepEqual(Array.from(found[0].otherPlatforms),['keeta']);
 assert.deepEqual(Array.from(found[0].affected,(r:any)=>r.branchKey),['t one','t two']);
});
test('Lens coverage lists one store saved on two records once, keeping the performance record',async()=>{
 const rows=[['r1','rating:talabat','TB_AE;1103122'],['r2','performance:talabat','1103122']].map(([id,source_type,source_id])=>({id,canonical_key:'key '+id,brand:'FRB Shawarma',branch_name:'AbuDhabi',display_name:'FRB Shawarma',source_type,source_id}));
 const admin={role:'admin',scopes:[],features:null,isOwner:true} as any;
 for(const list of [rows,[...rows].reverse()]){
  const result=await lensCoverage(admin,{query:async()=>({rows:list})} as any);
  assert.deepEqual(result.sources.map(s=>[s.identity,s.branchId]),[['TB_AE;1103122','r2']]);
 }
});
test('scoped emergencies expose only the granted record, and an inactive store leaves while Noon stays',async()=>{
 const pg=new PGlite(),db={exec:(sql:string)=>pg.exec(sql),query:(q:any,v?:any[])=>typeof q==='string'?pg.query<any>(q,v):pg.query<any>(q.text,q.values),close:()=>pg.close()};
 try{
  await db.exec(`CREATE TABLE dashboard_branches(id text,canonical_key text,brand text,branch_name text,display_name text,active boolean);
   CREATE TABLE dashboard_branch_sources(source_type text,source_id text,branch_id text);
   INSERT INTO dashboard_branches VALUES('t','frb shawarma|rak al dhait south','FRB Shawarma','RAK, Al Dhait South','FRB Shawarma — RAK, Al Dhait South',true),
    ('k','frb shawarma|rak','FRB Shawarma','RAK','FRB Shawarma — RAK',true),('n','frb kabab|umm al daman','FRB Kabab','Umm Al Daman','FRB Kabab — Umm Al Daman',true),
    ('d','frb kabab|umm al daman dubai land','FRB Kabab','Umm Al Daman, Dubai Land','FRB Kabab — Umm Al Daman, Dubai Land',false);
   INSERT INTO dashboard_branch_sources VALUES('performance:talabat','1121255','t'),('performance:keeta','1644394256','k'),('rating:noon','NOON;R1;FRBKBBS0X9','n'),('performance:talabat','765997','d');`);
  const admin={role:'admin',scopes:[],features:null,isOwner:true} as any;
  assert.deepEqual((await emergencyRoster(db as any)).map(r=>r.source_id),['1644394256','1121255','NOON;R1;FRBKBBS0X9']);
  const rows=[['talabat','1121255','t'],['keeta','1644394256','k']].map(([platform,sourceId,branchId])=>({key:platform+':'+sourceId,platform,sourceId,branchId,brand:'FRB Shawarma',name:'x',state:'UNKNOWN',asOf:date}));
  const saved={version:1,checkedAt:'2026-12-28T06:00:00.000Z',expectedDate:date,rows,incidents:{},sourceErrors:{}};
  await db.exec(`CREATE TABLE dashboard_collector_watchdog(id int,payload jsonb)`);
  await db.query('INSERT INTO dashboard_collector_watchdog VALUES(1,$1)',[JSON.stringify({orderEmergencies:saved})]);
  const viewer={...admin,role:'viewer',isOwner:false,scopes:[{type:'branch',key:'t'}],features:['overview','overview.emergencies','talabat.performance','keeta.performance']};
  const seen=await readScopedEmergencies(viewer,db as any,new Date('2026-12-28T06:30:00Z'));
  assert.deepEqual(seen.rows.map((r:any)=>[r.key,r.branchKey,r.groupKey]),[['talabat:1121255','frb shawarma|rak al dhait south','FRB Shawarma|RAK']]);
  assert.equal((await readScopedEmergencies(admin,db as any,new Date('2026-12-28T06:30:00Z'))).rows.length,2);
 }finally{await db.close();}
});
test('the Core payload carries saved registry names and untouched source identities for approved branches',async()=>{
 const now=Date.parse('2026-12-28T06:00:00Z'),at=new Date(now).toISOString();
 const saved=[['t','FRB Shawarma','RAK, Al Dhait South','talabat','TB_AE;1121255'],['k','FRB Shawarma','RAK','keeta','KEETA;1644394256'],['n','Taazaa Mumbai','Al Qusais Industrial Area 1','talabat','TB_AE;802130']] as const;
 const records=new Map(saved.map(([id,brand,branch,platform,source])=>[`rating:${platform}\0${source}`,{id,canonicalKey:'key '+id,brand,branch,displayName:brand+' — '+branch,active:true}]));
 const ratings=saved.map(([, , ,platform,source])=>({platform,storeIdentityKey:source,storeName:'source '+source,rating:4.5,reviewCount:1,timestamp:at,syncTimestamp:at,carriedForward:false})) as any[];
 const data=await projectCoreRatings({ratings,platforms:[]},coreRatingBrands,async()=>records,now);
 assert.deepEqual(data.ratings.map(r=>[r.branchId,r.branchName,r.sourceIdentity,r.sourceName]).sort(),saved.map(([id,,branch,,source])=>[id,branch,source,'source '+source]).sort());
 const catalog=projectCoreCatalog(saved.map(([id,brand,branch,platform,source])=>({id,canonicalKey:'key '+id,brand,branch,displayName:brand+' — '+branch,active:true,sourceType:'rating:'+platform,sourceId:source})),coreRatingBrands,now);
 assert.deepEqual(catalog.branches.map(b=>[b.id,b.name,b.sources[0]!.sourceIdentity]),[...saved].map(([id,,branch,,source])=>[id,branch,source]).sort((a,b)=>a[0]!.localeCompare(b[0]!)));
 // The Core path never loads the display map.
 for(const file of ['src/core-ratings-api.ts','src/services/core-rating-delivery.ts','src/services/branch-registry.ts','src/services/branch-identity.ts'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/branch-display|branch-labels/,file);
});
test('alert keys and incident state survive a changed display name',()=>{
 const day=(i:number)=>calendarDay('2026-12-01',i),when=(i:number)=>new Date(day(i+1)+'T08:00:00Z');
 const series=(name:string,length:number)=>({key:'talabat:797217',platform:'talabat' as const,sourceId:'797217',branchId:'record',brand:'FRB Shawarma',name,lineage:'source',asOf:day(length-1),
  points:Array.from({length},(_,i)=>({date:day(i),orders:i<20?12:0,complete:true,sales:null,observedAt:day(i+1)+'T06:00:00Z',revision:String(i)}))});
 const quiet=evaluateEmergencySnapshot([series('old name',20)],when(19));
 const opened=evaluateEmergencySnapshot([series('old name',21)],when(20),quiet);
 assert.equal(opened.incidents['talabat:797217']!.startDate,day(20));
 const renamed=evaluateEmergencySnapshot([series('FRB Shawarma, Qusais',21)],when(20),opened);
 assert.deepEqual(Object.keys(renamed.incidents),['talabat:797217']);assert.deepEqual(Object.keys(renamed.alerts!),['talabat:797217']);
 assert.deepEqual(renamed.incidents,opened.incidents);assert.deepEqual(renamed.alerts,opened.alerts);assert.deepEqual(renamed.alertEvents,[]);
});
