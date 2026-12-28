import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {authDatabase,listUsers} from '../src/auth.ts';
import {allowedStore,branchIdentity,scopeKeetaPerformance,scopePerformance,scopeRatings} from '../src/services/branch-identity.ts';
import {registerBranchSources} from '../src/services/branch-registry.ts';
import {assemble} from '../src/services/daily-orders.ts';
import {dailyPdf} from '../src/services/daily-pdf.ts';
import {branchLabels} from '../src/services/branch-display.ts';
import {createAccessOptionsHandler} from '../src/auth-api.ts';
import {readEmergencySeries} from '../src/services/order-emergency-reader.ts';
import {evaluateEmergencySnapshot} from '../src/services/order-emergency-policy.ts';
import {emergencyEvents} from '../src/services/order-emergency-notifications.ts';
import {readTalabatReviews} from '../src/services/talabat-reviews.ts';

// Synthetic values; only store names and IDs are the owner-approved ones.
const added=[{id:'1127440',name:'Kabab Fareej, Al Salamah A',brand:'Kabab Fareej',key:'kabab fareej|al salamah a'},{id:'688684',name:'Kabab Mahaleey Restaurant, Al Salamah A',brand:'Kabab Mahaleey',key:'kabab mahaleey|al salamah a'}];
const fujairah=[{id:'1125665',name:'Kabab Al Sham, Industrial Area',key:'kabab al sham|industrial area',brand:'Kabab Al Sham'},{id:'1125666',name:'FRB Shawarma, Al Taween',key:'frb shawarma|al taween',brand:'FRB Shawarma'}];
function browser(...files:string[]){
 const c:any=vm.createContext({Intl,Date,escapeHtml:String});
 vm.runInContext(fs.readFileSync('public/branch-labels.js','utf8'),c);
 const app=fs.readFileSync('public/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('const brandRules'),app.indexOf('const severity'))+';globalThis.storeIdentity=storeIdentity;globalThis.group=groupCloudRows',c);
 for(const file of files)vm.runInContext(fs.readFileSync('public/'+file,'utf8'),c);
 return c;
}
async function database(run:(db:PGlite)=>Promise<void>){
 const previous=process.env.DATABASE_URL;process.env.DATABASE_URL='postgres://test:test@127.0.0.1/test';
 const db=new PGlite(),pool:any=authDatabase(),original=pool.query;
 pool.query=async(query:any,values?:unknown[])=>{const r=await db.query(typeof query==='string'?query:query.text,(typeof query==='string'?values:query.values)??[]);return {rows:r.rows,rowCount:r.rows.length};};
 try{
  await db.exec(`CREATE TABLE dashboard_branches(id text PRIMARY KEY,canonical_key text NOT NULL UNIQUE,brand text NOT NULL,branch_name text NOT NULL,display_name text NOT NULL,active boolean NOT NULL DEFAULT true);
   CREATE TABLE dashboard_branch_sources(source_type text NOT NULL,source_id text NOT NULL,branch_id text NOT NULL REFERENCES dashboard_branches(id),source_name text NOT NULL,last_seen_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(source_type,source_id));
   CREATE TABLE talabat_review_branches(global_vendor_code text PRIMARY KEY,store_name text NOT NULL,verified_at timestamptz);`);
  await run(db);
 }finally{pool.query=original;if(previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=previous;await db.close();}
}
const user=(role:string,...scopes:any[]):any=>({id:'u',role,scopes,isOwner:false,features:null});
const performance=()=>({scopeCount:0,rows:[...added,...fujairah].map(s=>({storeId:s.id,storeName:s.name,present:true}))});

test('both Al Salamah stores get their own brand and the same key on server and client',()=>{
 const c=browser();
 for(const s of added){
  const server=branchIdentity(s.name),client=c.storeIdentity({storeName:s.name});
  assert.deepEqual([server.brand,server.branch,server.key],[s.brand,'Al Salamah A',s.key]);
  assert.deepEqual([client.brand,client.branch,client.key],[s.brand,'Al Salamah A',s.key]);
  assert.equal(branchIdentity(`${s.brand} — Al Salamah A`).key,s.key);
 }
 assert.equal(branchIdentity('Kabab Mahal, Al Salamah A').brand,'Other');
 assert.equal(branchIdentity('Kabab Mahaleeyat, Al Salamah A').brand,'Other');
});
test('Kabab Mahaleey is last in Branch Lens and the brand cards, with initials until a logo is supplied',()=>{
 const c=browser('brand-cards.js','branch-brief.js');
 const names=['Kabab Mahaleey','Tanoorna Ghyr','Kabab Fareej','Morwarid','Leekh','Kabab Al Sham','Taazaa Mumbai','FRB Kabab','FRB Shawarma'];
 assert.equal(c.BranchBriefCore.brands(names.map(brand=>({brand}))).at(-1),'Kabab Mahaleey');
 assert.equal(c.FRBBrands.asset('Kabab Mahaleey'),null);assert.equal(c.FRBBrands.match('Kabab Mahaleey — Al Salamah A'),null);
 const groups=c.BranchBriefCore.catalog({platforms:[{platform:'talabat',state:'SUCCESS',rows:added.map(s=>({identity:'TB_AE;'+s.id,name:s.name}))}]});
 assert.deepEqual(Array.from(groups,(g:any)=>g.name),['Kabab Fareej — Al Salamah A','Kabab Mahaleey — Al Salamah A']);
 assert.equal(c.BranchBriefCore.find(groups,'کباب محلی')[0].brand,'Kabab Mahaleey');
});
test('Fujairah follows the exact Talabat store ID, whatever the source name, and never changes keys',()=>{
 const c=browser();
 for(const s of fujairah)for(const storeName of [s.name,s.brand+', Fujairah, Fujairah City Centre',s.brand+' — Renamed by portal']){
  for(const id of [{storeIdentityKey:'TB_AE;'+s.id},{storeId:s.id}]){
   const r=c.storeIdentity({storeName,platform:'talabat',...id});
   assert.deepEqual([r.brand,r.branch,r.displayName,r.key],[s.brand,'Fujairah',s.brand+' — Fujairah',branchIdentity(storeName).key]);
  }
  assert.equal(branchLabels.source(storeName,'talabat','TB_AE;'+s.id),s.brand+(storeName.includes('—')?' — ':', ')+'Fujairah');
 }
 assert.equal(branchIdentity(fujairah[0]!.name).key,fujairah[0]!.key);
 assert.equal(c.BranchLabels.full(added[1]!.name),'Kabab Mahaleey, Al Salamah A');assert.equal(branchLabels.source(added[0]!.name,'talabat',added[0]!.id),added[0]!.name);
});
test('same-name stores with other IDs, other platforms or no ID keep their own name',()=>{
 const c=browser();
 for(const s of fujairah){
  const branch=s.name.split(', ')[1]!;
  for(const [platform,id] of [['talabat','TB_AE;9999999'],['talabat','11256650'],['talabat','TB_AE;01125665'],['talabat','constructor'],['keeta','KEETA;'+s.id],['keeta',s.id],['noon','NOON;R1;'+s.id],['deliveroo','DELIVEROO;1;'+s.id],['talabat',undefined],[undefined,'TB_AE;'+s.id],[undefined,undefined]] as any[]){
   const label=JSON.stringify([platform,id]);
   assert.equal(branchLabels.store(platform,id),null,label);assert.equal(branchLabels.source(s.name,platform,id),s.name,label);
   assert.equal(c.BranchLabels.full(s.name,platform,id),s.name,label);assert.equal(c.storeIdentity({storeName:s.name,platform,storeIdentityKey:id}).branch,branch,label);
  }
 }
 const rows=[{platform:'talabat',storeIdentityKey:'TB_AE;1125665',storeName:fujairah[0]!.name},{platform:'talabat',storeIdentityKey:'TB_AE;9999999',storeName:fujairah[0]!.name},{platform:'keeta',storeIdentityKey:'KEETA;1',storeName:'Kabab Al Sham - Fujairah'},{platform:'keeta',storeIdentityKey:'KEETA;2',storeName:'Kabab Al Sham - Industrial Area'}];
 assert.deepEqual(Array.from(c.group(rows),(g:any)=>[g.branch,...g.rows.map((r:any)=>r.storeIdentityKey)]),[['Fujairah','KEETA;1','TB_AE;1125665'],['Industrial Area','KEETA;2','TB_AE;9999999']]);
});
test('Lens, Growth and Performance pass the store ID, so only the approved store is relabelled',()=>{
 const c=browser('branch-brief.js','growth.js','performance.js');
 const rows=[{identity:'TB_AE;1125665',name:fujairah[0]!.name},{identity:'TB_AE;9999999',name:fujairah[0]!.name}],keeta=[{identity:'KEETA;1125665',name:fujairah[0]!.name}];
 const names=(list:any)=>Array.from(list,(r:any)=>r.displayName??r.name);
 assert.deepEqual(names(c.grRows({platform:'talabat',rows})),['Kabab Al Sham — Fujairah','Kabab Al Sham — Industrial Area']);
 assert.deepEqual(names(c.grRows({platform:'keeta',rows:keeta})),['Kabab Al Sham — Industrial Area']);
 assert.deepEqual(names(c.performanceRows({rows:[{storeId:'1125665',storeName:fujairah[0]!.name},{storeId:'9999999',storeName:fujairah[0]!.name}]})),['Kabab Al Sham — Fujairah','Kabab Al Sham — Industrial Area']);
 const sources=rows.map(r=>({platform:'talabat',identity:r.identity,brand:'Kabab Al Sham',branch:'Industrial Area',canonicalKey:fujairah[0]!.key,storeName:'Kabab Al Sham — Industrial Area'}));
 for(const platforms of [[{platform:'talabat',state:'SUCCESS',rows},{platform:'keeta',state:'SUCCESS',rows:keeta}],[]]){
  const groups=c.BranchBriefCore.catalog({platforms,platformCoverage:{state:'KNOWN',sources}});
  assert.deepEqual(names(groups),['Kabab Al Sham — Fujairah','Kabab Al Sham — Industrial Area']);
  assert.deepEqual(Array.from(groups[0].registered,(r:any)=>r.identity),['TB_AE;1125665']);
 }
});
const order=(key:string,orders:number|null)=>({key,points:[{date:'2026-12-25',orders,complete:orders!==null,sales:null,observedAt:'2026-12-26T06:00:00Z',revision:'1'}]});
const cells=(report:ReturnType<typeof assemble>)=>report.rows.map(r=>[r.brand,r.branch,...r.counts.slice(0,3)]);
const printed=(report:ReturnType<typeof assemble>,text:string)=>dailyPdf(report).toString('latin1').split('<'+Buffer.from(text).toString('hex')+'>').length-1;
// Source IDs and names as recorded in the Fujairah registration script and the Keeta scope record of 2026-11-25.
test('Kabab Al Sham Fujairah is one PDF row with Talabat and Keeta, from the real registry shape',()=>database(async db=>{
 const keeta={sourceType:'performance:keeta',sourceId:'1644310820',storeName:'Kabab Al Sham, Fujairah'},noon={sourceType:'rating:noon',sourceId:'NOON-1',storeName:'Kabab Al Sham - Al Barsha'};
 await registerBranchSources([keeta,{...keeta,sourceType:'rating:keeta',sourceId:'KEETA;1644310820'},noon]);
 const branch=(await db.query<any>("SELECT id FROM dashboard_branches WHERE canonical_key='kabab al sham|fujairah'")).rows[0].id;
 for(const [type,id] of [['rating:talabat','TB_AE;1125665'],['performance:talabat','1125665']])await db.query("INSERT INTO dashboard_branch_sources(source_type,source_id,branch_id,source_name) VALUES($1,$2,$3,'Kabab Al Sham, Fujairah, Fujairah City Centre')",[type,id,branch]);
 const dump=async()=>JSON.stringify([(await db.query('SELECT * FROM dashboard_branches ORDER BY id')).rows,(await db.query('SELECT source_type,source_id,branch_id,source_name FROM dashboard_branch_sources ORDER BY 1,2')).rows]),before=await dump();
 for(const saved of ['Fujairah','Industrial Area']){
  const roster=(await db.query<any>("SELECT b.id,b.brand,b.branch_name AS branch,s.source_type,s.source_id FROM dashboard_branches b JOIN dashboard_branch_sources s ON s.branch_id=b.id AND (s.source_type LIKE 'performance:%' OR s.source_type='rating:noon') WHERE b.active ORDER BY b.brand,b.branch_name,b.id")).rows.map(r=>r.id===branch?{...r,branch:saved}:r);
  for(const rows of [roster,[...roster].reverse()]){
   const report=assemble('2026-12-25',rows,[order('talabat:1125665',11),order('keeta:1644310820',7),order('noon:NOON-1',4)]);
   assert.deepEqual(cells(report),[['Kabab Al Sham','Barsha',null,null,4],['Kabab Al Sham','Fujairah',11,7,null]]);
   assert.equal(printed(report,'Fujairah'),1);assert.equal(printed(report,'Industrial Area'),0);assert.equal(printed(report,'11'),1);assert.equal(printed(report,'7'),1);
   // Zero, unavailable and a real value stay distinct in the shared row.
   assert.deepEqual(cells(assemble('2026-12-25',rows,[order('talabat:1125665',0),order('keeta:1644310820',null)]))[1],['Kabab Al Sham','Fujairah',0,null,null]);
  }
 }
 // The same record authorizes both platforms, by ID or canonical key, and no other scope reaches them.
 const shops=()=>({state:'SUCCESS',snapshot:{shops:[{shopId:'1644310820',shopName:keeta.storeName,accountKey:'a'}],accounts:[],missingAccountShops:[]}});
 const talabat=()=>({scopeCount:0,rows:[{storeId:'1125665',storeName:fujairah[0]!.name,present:true}]});
 for(const [scope,visible] of [[branch,1],['kabab al sham|fujairah',1],['kabab al sham|industrial area',0],['frb shawarma|fujairah',0]] as const){
  const reader=user('branch_manager',{type:'branch',key:scope});
  assert.equal((await scopePerformance(talabat(),reader)).rows.length,visible,scope);
  assert.equal((await scopeKeetaPerformance(shops(),reader)).snapshot?.shops.length??0,visible,scope);
 }
 assert.equal(await dump(),before);
}));
test('a second store of the same platform on the record gets its own row and suppresses nothing',()=>{
 const row=(source_type:string,source_id:string)=>({id:'b',brand:'Kabab Al Sham',branch:'Industrial Area',source_type,source_id});
 const roster=[row('performance:keeta','1644310820'),row('performance:talabat','9999999'),row('performance:talabat','1125665')],series=[order('talabat:1125665',11),order('talabat:9999999',4),order('keeta:1644310820',7)];
 for(const rows of [roster,[...roster].reverse()])assert.deepEqual(cells(assemble('2026-12-25',rows,series)),[['Kabab Al Sham','Fujairah',11,7,null],['Kabab Al Sham','Industrial Area',4,null,null]]);
});
// Owner-confirmed relocation: Keeta 1644329430 is Aweer through 2026-10-31 and Fujairah from 2026-11-01.
const moved='1644329430',movedName='FRB Shawarma, Ras Al Khor Industrial Area 3';
test('the relocated Keeta store is named by date, in Dubai days, and spanning periods say so',()=>{
 const at=(period:any)=>branchLabels.store('keeta',moved,period);
 for(const [period,expected] of [['2026-10-31','Aweer'],['2026-11-01','Fujairah'],['2026-10-31T19:59:59.999Z','Aweer'],['2026-10-31T20:00:00.000Z','Fujairah'],
  [{from:'2026-10-25',to:'2026-10-31'},'Aweer'],[{from:'2026-11-01',to:'2026-11-07'},'Fujairah'],[{from:'2026-10-26',to:'2026-11-24'},'Aweer → Fujairah'],
  [{from:'2026-11-01',to:'2026-11-07',previousFrom:'2026-10-25'},'Aweer → Fujairah'],[undefined,null],['not a date',null],[{from:'2026-11-01',to:undefined},null]] as any[])assert.equal(at(period),expected,JSON.stringify(period));
 assert.match(branchLabels.relocationNote('keeta',moved,{from:'2026-10-26',to:'2026-11-24'})!,/moved from Aweer to Fujairah on 2026-11-01/);
 assert.equal(branchLabels.relocationNote('keeta',moved,{from:'2026-11-01',to:'2026-11-07'}),null);
 for(const [platform,id] of [['talabat','TB_AE;797212'],['talabat',moved],['keeta','KEETA;1644329431'],['noon',moved],['deliveroo',moved]] as const){
  assert.equal(branchLabels.store(platform,id,'2026-12-25'),null);assert.equal(branchLabels.relocated(platform,id),false);
 }
});
test('Daily Orders puts Keeta 1644329430 and Talabat 1125666 in one Fujairah row with the December values',()=>database(async db=>{
 await registerBranchSources([{sourceType:'performance:keeta',sourceId:moved,storeName:movedName},{sourceType:'performance:talabat',sourceId:'797212',storeName:movedName},{sourceType:'performance:talabat',sourceId:'1125666',storeName:'FRB Shawarma, Al Taween'},
  {sourceType:'performance:keeta',sourceId:'1644314388',storeName:'Kabab Al Sham - Aweer'},{sourceType:'performance:talabat',sourceId:'781834',storeName:'Kabab Al Sham, Ras Al Khor Industrial Area 3'}]);
 const dump=async()=>JSON.stringify([(await db.query('SELECT * FROM dashboard_branches ORDER BY id')).rows,(await db.query('SELECT source_type,source_id,branch_id,source_name FROM dashboard_branch_sources ORDER BY 1,2')).rows]),before=await dump();
 const roster=(await db.query<any>("SELECT b.id,b.brand,b.branch_name AS branch,s.source_type,s.source_id FROM dashboard_branches b JOIN dashboard_branch_sources s ON s.branch_id=b.id WHERE b.active ORDER BY b.brand,b.branch_name,b.id")).rows;
 const on=(date:string,keeta:number,talabat:number|null)=>{
  const p=(key:string,orders:number|null)=>({...order(key,orders),points:[{...order(key,orders).points[0]!,date}]});
  return [roster,[...roster].reverse()].map(rows=>assemble(date,rows,[p('keeta:'+moved,keeta),p('talabat:1125666',talabat),p('talabat:797212',null),p('keeta:1644314388',8),p('talabat:781834',2)]));
 };
 const sham=['Kabab Al Sham','Aweer',2,8,null];
 for(const [date,keeta] of [['2026-12-23',5],['2026-12-24',7],['2026-12-25',4]] as const)for(const report of on(date,keeta,3)){
  assert.deepEqual(cells(report),[['FRB Shawarma','Aweer',null,null,null],['FRB Shawarma','Fujairah',3,keeta,null],sham]);
  assert.equal(printed(report,'Fujairah'),1);assert.equal(printed(report,String(keeta)),1);
 }
 // Missing Talabat evidence never hides the Keeta orders.
 assert.deepEqual(cells(on('2026-12-25',4,null)[0]!)[1],['FRB Shawarma','Fujairah',null,4,null]);
 // The last day at Aweer and the first day at Fujairah.
 for(const report of on('2026-10-31',6,null))assert.deepEqual(cells(report),[['FRB Shawarma','Aweer',null,6,null],['FRB Shawarma','Fujairah',null,null,null],sham]);
 for(const report of on('2026-11-01',6,null))assert.deepEqual(cells(report)[1],['FRB Shawarma','Fujairah',null,6,null]);
 assert.equal(await dump(),before);
}));
test('Daily Orders leaves no Aweer row when only the relocated store was saved there',()=>{
 const e=(id:string,branch:string,source_type:string,source_id:string)=>({id,brand:'FRB Shawarma',branch,source_type,source_id});
 const roster=[e('w','Aweer','performance:keeta',moved),e('t','Fujairah','performance:talabat','1125666')];
 assert.deepEqual(cells(assemble('2026-12-25',roster,[order('talabat:1125666',3),order('keeta:'+moved,4)])),[['FRB Shawarma','Fujairah',3,4,null]]);
});
test('Ratings, Growth, Lens and Keeta Performance date the relocated store and keep other Aweer branches',()=>{
 const c=browser('branch-brief.js','growth.js','keeta-performance.js'),key='KEETA;'+moved;
 const rating=(platform:string,storeIdentityKey:string,storeName:string,timestamp='2026-12-26T06:00:00.000Z')=>({platform,storeIdentityKey,storeName,timestamp});
 const rows=[rating('keeta',key,movedName),rating('talabat','TB_AE;1125666','FRB Shawarma, Al Taween'),rating('talabat','TB_AE;797212',movedName),rating('keeta','KEETA;500','Kabab Al Sham - Aweer')];
 const groups=c.group(rows);
 assert.deepEqual(Array.from(groups,(g:any)=>[g.displayName,...g.rows.map((r:any)=>r.storeIdentityKey)]),[['FRB Shawarma — Fujairah',key,'TB_AE;1125666'],['FRB Shawarma — Aweer','TB_AE;797212'],['Kabab Al Sham — Aweer','KEETA;500']]);
 // Talabat Performance of 797212 joins screens by group key; it must reach Aweer, never Fujairah.
 assert.equal(new Set(Array.from(groups,(g:any)=>g.key)).size,3);assert.equal(groups[1].key,branchIdentity(movedName).key);
 assert.deepEqual(Array.from(c.group([rating('keeta',key,movedName,'2026-10-20T06:00:00.000Z'),rows[2]]),(g:any)=>[g.displayName,g.rows.length]),[['FRB Shawarma — Aweer',2]]);
 const period=(previousFrom:string,from:string,to:string)=>({previousFrom,from,to}),names=(list:any)=>Array.from(list,(r:any)=>r.displayName??r.name);
 const growth=(p:any)=>names(c.grRows({platform:'keeta',rows:[{identity:key,name:movedName,period:p},{identity:'KEETA;500',name:'Kabab Al Sham - Aweer',period:p}]}));
 assert.deepEqual(growth(period('2026-12-12','2026-12-19','2026-12-25')),['FRB Shawarma — Fujairah','Kabab Al Sham — Aweer']);
 assert.deepEqual(growth(period('2026-10-25','2026-11-01','2026-11-07')),['FRB Shawarma — Aweer → Fujairah','Kabab Al Sham — Aweer']);
 assert.deepEqual(growth(period('2026-10-12','2026-10-19','2026-10-25')),['FRB Shawarma — Aweer','Kabab Al Sham — Aweer']);
 const now=period('2026-12-12','2026-12-19','2026-12-25'),source=(platform:string,identity:string)=>({platform,identity,brand:'FRB Shawarma',branch:'Aweer',canonicalKey:'x',storeName:'FRB Shawarma — Aweer'});
 for(const platforms of [[{platform:'keeta',state:'SUCCESS',rows:[{identity:key,name:movedName,period:now}]},{platform:'talabat',state:'SUCCESS',rows:[{identity:'TB_AE;1125666',name:'FRB Shawarma, Al Taween',period:now}]}],[]]){
  const lens=c.BranchBriefCore.catalog({platforms,platformCoverage:{state:'KNOWN',sources:[source('keeta',key),source('talabat','TB_AE;797212'),source('talabat','TB_AE;1125666')]}});
  assert.deepEqual(Array.from(lens,(g:any)=>[g.branch,...g.registered.map((r:any)=>r.identity).sort()]),[['Aweer','TB_AE;797212'],['Fujairah',key,'TB_AE;1125666']]);
 }
 const report=(periodFrom:string,periodTo:string,comparisonFrom:string)=>c.kpDatedSnapshot({periodFrom,periodTo,comparisonFrom,shops:[{shopId:moved,shopName:movedName},{shopId:'500',shopName:'Kabab Al Sham - Aweer'}]});
 for(const [snap,name,note] of [[report('2026-12-19','2026-12-25','2026-12-12'),'FRB Shawarma — Fujairah',false],[report('2026-10-19','2026-10-25','2026-10-12'),'FRB Shawarma — Aweer',false],[report('2026-10-26','2026-11-24','2026-09-26'),'FRB Shawarma — Aweer → Fujairah',true],[report('2026-11-01','2026-11-07','2026-10-25'),'FRB Shawarma — Fujairah',true]] as const){
  const html=c.kpBranchSelection(snap,'customerShop','x');assert.ok(html.includes('>'+name+'<'),name);assert.ok(html.includes('>Kabab Al Sham — Aweer<'));assert.equal(c.kpRelocationNote(snap).includes('moved from Aweer'),note);
 }
});
test('branch administration gets the approved name from the server unless another Talabat store shares the record',()=>database(async db=>{
 await listUsers(user('admin')); // Runs the real additive schema initializer.
 const session='s'.repeat(43),token='t'.repeat(40),at='2026-12-26T06:00:00.000Z';
 await db.query("INSERT INTO dashboard_users(id,username,display_name,password_hash,role,is_owner) VALUES('o','owner','Owner','x','admin',true)");
 await db.query("INSERT INTO dashboard_sessions(token_hash,user_id,session_version,expires_at) VALUES($1,'o',1,now()+interval '1 hour')",[createHash('sha256').update(session).digest('hex')]);
 const rating=(id:string,storeName:string,platform='talabat')=>({platform,storeIdentityKey:(platform==='talabat'?'TB_AE;':'KEETA;')+id,storeName,rating:4.5,reviewCount:1,oneStarCount:0,timestamp:at,syncTimestamp:at,previousRating:null,previousReviewCount:null,previousOneStarCount:null,previousTimestamp:null,carriedForward:false});
 const read=async(all:any[])=>{
  const talabat=all.filter(r=>r.platform==='talabat'),keeta=all.filter(r=>r.platform==='keeta'),ratings=[...keeta,...talabat];
  const platforms=[{platform:'talabat',state:'SUCCESS',storeCount:talabat.length,syncTimestamp:at,emptyReason:null,errorCode:null,ratings:talabat},keeta.length?{platform:'keeta',state:'SUCCESS',storeCount:keeta.length,syncTimestamp:at,emptyReason:null,errorCode:null,ratings:keeta}:{platform:'keeta',state:'EMPTY',storeCount:0,syncTimestamp:null,emptyReason:'NO_RUN',errorCode:null,ratings:[]}];
  const handler=createAccessOptionsHandler({RATINGS_API_URL:'https://ratings.invalid/api/ratings/latest',RATINGS_API_TOKEN:token} as any,(async()=>new Response(JSON.stringify({ok:true,selector:'all',storeCount:ratings.length,platforms,ratings}),{headers:{'content-type':'application/json'}})) as any);
  let body='';const response:any={statusCode:0,setHeader(){},end(value:string){body=value;}};
  await handler({method:'GET',headers:{cookie:'rcc_session='+session}} as any,response);assert.equal(response.statusCode,200,body);return JSON.parse(body).branches;
 };
 let branches=await read([rating('1125665',fujairah[0]!.name),rating('1125666',fujairah[1]!.name),rating('688684',added[1]!.name)]);
 assert.deepEqual(branches.map((b:any)=>[b.brand,b.branch,b.displayBranch]),[['FRB Shawarma','Al Taween','Fujairah'],['Kabab Al Sham','Industrial Area','Fujairah'],['Kabab Mahaleey','Al Salamah A',undefined]]);
 // Sharing the record with Keeta keeps the approved name, as in the PDF.
 branches=await read([rating('1125665',fujairah[0]!.name),rating('1644310820',fujairah[0]!.name,'keeta')]);
 assert.deepEqual(branches.map((b:any)=>[b.branch,b.displayBranch]),[['Industrial Area','Fujairah']]);
 // The relocated store shows both names; access still follows the saved record.
 branches=await read([rating(moved,movedName,'keeta'),rating('688684',added[1]!.name)]);assert.equal(branches.find((b:any)=>b.brand==='FRB Shawarma').displayBranch,'Fujairah (formerly Aweer)');
 branches=await read([rating(moved,movedName,'keeta'),rating('797212',movedName)]);assert.deepEqual(branches.map((b:any)=>b.displayBranch),[undefined]);
 branches=await read([rating('1125665',fujairah[0]!.name),rating('9999999',fujairah[0]!.name)]);
 assert.deepEqual(branches.map((b:any)=>[b.branch,b.displayBranch]),[['Industrial Area',undefined]]);
 // Two records of one approved branch stay distinguishable when access is granted.
 branches=await read([rating('1121255','FRB Shawarma, RAK, Al Dhait South'),rating('1644394256','FRB Shawarma - RAK','keeta')]);
 assert.deepEqual(branches.map((b:any)=>b.displayBranch).sort(),['RAK (saved as RAK)','RAK (saved as RAK, Al Dhait South)']);assert.equal(new Set(branches.map((b:any)=>b.key)).size,2);
}));
test('Daily Orders keeps unavailable evidence unavailable and prints the new brand and Fujairah',()=>{
 const roster=[...added.map((s,i)=>({id:'a'+i,brand:s.brand,branch:'Al Salamah A',source_type:'performance:talabat',source_id:s.id})),...fujairah.map((s,i)=>({id:'f'+i,brand:s.brand,branch:s.name.split(', ')[1]!,source_type:'performance:talabat',source_id:s.id}))];
 const point=(orders:number)=>({date:'2026-12-25',orders,complete:true,sales:null,observedAt:'2026-12-26T06:00:00Z',revision:'1'});
 const report=assemble('2026-12-25',roster,[{key:'talabat:688684',points:[point(7)]}]);
 assert.deepEqual(report.rows.map(r=>[r.brand,r.branch,r.counts[0]]),[['FRB Shawarma','Fujairah',null],['Kabab Al Sham','Fujairah',null],['Kabab Fareej','Al Salamah A',null],['Kabab Mahaleey','Al Salamah A',7]]);
 const pdf=dailyPdf(report).toString('latin1');
 for(const text of ['Kabab Mahaleey','Fujairah'])assert.ok(pdf.includes(Buffer.from(text,'latin1').toString('hex')));
 assert.ok(!pdf.includes(Buffer.from('Al Taween').toString('hex')));
});
test('scoped reads attach to one branch per store and never widen access',()=>database(async db=>{
 const mahaleey=user('brand_manager',{type:'brand',key:'Kabab Mahaleey'}),fareej=user('brand_manager',{type:'brand',key:'Kabab Fareej'}),other=user('brand_manager',{type:'brand',key:'Other'});
 assert.deepEqual((await scopePerformance(performance(),mahaleey)).rows.map(r=>r.storeId),['688684']);
 assert.deepEqual((await scopePerformance(performance(),fareej)).rows.map(r=>r.storeId),['1127440']);
 assert.deepEqual((await scopePerformance(performance(),other)).rows,[]);
 const branch=(await db.query<any>("SELECT id FROM dashboard_branches WHERE canonical_key='kabab mahaleey|al salamah a'")).rows[0].id;
 assert.deepEqual((await scopePerformance(performance(),user('branch_manager',{type:'branch',key:branch}))).rows.map(r=>r.storeId),['688684']);
 const rating=added.map(s=>({platform:'talabat',storeIdentityKey:'TB_AE;'+s.id,storeName:s.name,rating:4.5}));
 const scoped=await scopeRatings({ratings:rating,platforms:[{platform:'talabat',ratings:rating,storeCount:2}],storeCount:2},{...mahaleey,features:['talabat.ratings']});
 assert.deepEqual(scoped.ratings.map((r:any)=>r.storeIdentityKey),['TB_AE;688684']);assert.equal(scoped.storeCount,1);assert.equal(scoped.platforms[0].storeCount,1);
 assert.equal(allowedStore(fareej,added[1]!.name),false);
 const count=(await db.query<any>("SELECT count(*)::int AS branches,(SELECT count(*)::int FROM dashboard_branch_sources WHERE source_type='rating:talabat') AS ratings FROM dashboard_branches")).rows[0];
 assert.equal(count.branches,4);assert.equal((await db.query("SELECT 1 FROM dashboard_branches WHERE brand='Other'")).rows.length,0);
 // Saved source name and key stay as received; only the display changes.
 assert.deepEqual((await db.query<any>("SELECT s.source_name,b.canonical_key FROM dashboard_branch_sources s JOIN dashboard_branches b ON b.id=s.branch_id WHERE source_id='1125665'")).rows,[{source_name:fujairah[0]!.name,canonical_key:fujairah[0]!.key}]);
}));
test('Reviews lists the new brand only to accounts that may see it',async()=>{
 const branches=added.map(s=>({global_vendor_code:'TB_AE;'+s.id,store_name:s.name,verified_at:null}));
 const registry=new Map(added.map(s=>['rating:talabat\0TB_AE;'+s.id,{id:s.id,canonicalKey:s.key,brand:s.brand,active:true}])),asked:unknown[]=[];
 const db={query:async(sql:string,values?:any[])=>{if(sql.includes('FROM talabat_review_branches'))return {rows:branches};asked.push(values?.[0]);return {rows:sql.includes('count(*)')?[{total:0,text_count:0}]:[]};}};
 const q=(extra={})=>new URLSearchParams({startDate:'2026-12-01',endDate:'2026-12-10',...extra}),reader=user('brand_manager',{type:'brand',key:'Kabab Mahaleey'});
 const r:any=await readTalabatReviews(q(),reader,db,async()=>registry as any,'legacy');
 assert.deepEqual(r.branches.map((b:any)=>[b.code,b.brand]),[['TB_AE;688684','Kabab Mahaleey']]);assert.ok(asked.every(codes=>JSON.stringify(codes)==='["TB_AE;688684"]'));
 await assert.rejects(readTalabatReviews(q({store:'TB_AE;1127440'}),reader,db,async()=>registry as any,'legacy'),/REVIEWS_FORBIDDEN/);
});
test('order alerts carry the approved display name with unchanged source and branch identity',async()=>{
 const roster=[{source_type:'performance:talabat',source_id:'1125666',id:'b1',canonical_key:fujairah[1]!.key,brand:'FRB Shawarma',display_name:'FRB Shawarma — Al Taween'},{source_type:'performance:talabat',source_id:'688684',id:'b2',canonical_key:added[1]!.key,brand:'Kabab Mahaleey',display_name:'Kabab Mahaleey — Al Salamah A'},{source_type:'performance:talabat',source_id:'9999999',id:'b1',canonical_key:fujairah[1]!.key,brand:'FRB Shawarma',display_name:'FRB Shawarma — Al Taween'},{source_type:'performance:keeta',source_id:'1125666',id:'b1',canonical_key:fujairah[1]!.key,brand:'FRB Shawarma',display_name:'FRB Shawarma — Al Taween'}];
 const {series}=await readEmergencySeries({query:async(q:any)=>({rows:q.text.includes('dashboard_branch_sources')?roster:[]})} as any,new Date('2026-12-26T08:00:00Z'),{});
 assert.deepEqual(series.map(s=>[s.key,s.branchId,s.name]),[['talabat:1125666','b1','FRB Shawarma — Fujairah'],['talabat:688684','b2','Kabab Mahaleey — Al Salamah A'],['talabat:9999999','b1','FRB Shawarma — Al Taween'],['keeta:1125666','b1','FRB Shawarma — Al Taween']]);
 const row:any={key:series[0]!.key,branchId:'b1',platform:'talabat',name:series[0]!.name,state:'EMERGENCY',asOf:'2026-12-25',startDate:'2026-12-25',currentOrders:0,baselineAverage:9,dropPercent:100,consecutiveDays:1};
 const event=(name:string)=>emergencyEvents(evaluateEmergencySnapshot([{...row,name,sourceId:'1125666',brand:'FRB Shawarma',lineage:'s',points:Array.from({length:8},(_,i)=>({date:'2026-12-'+(18+i),orders:i===7?0:9,complete:true,observedAt:'2026-12-26T08:00:00Z',revision:'r'}))}],new Date('2026-12-26T09:00:00Z')))[0]!;
 assert.match(event(row.name).body,/FRB Shawarma — Fujairah/);assert.equal(event(row.name).id,event('FRB Shawarma — Al Taween').id);
});
test('preflight SQL is read-only and separates missing, ready, inactive and Other registrations',()=>database(async db=>{
 const sql=fs.readFileSync('docs/sql/talabat-60-store-preflight.sql','utf8');
 assert.match(sql,/^BEGIN READ ONLY;/m);assert.match(sql,/ROLLBACK;\s*$/);assert.doesNotMatch(sql.replace(/^--.*$/gm,''),/\b(?:INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|COMMIT)\b/i);
 const run=async()=>(await db.exec(sql)).map(r=>r.rows as any[]).slice(1,6);
 const outcome=(rows:any[],id:string)=>rows.filter(r=>r.store_id===id).map(r=>r.outcome);
 let [stores,duplicates]=await run();
 assert.equal(stores!.length,12);assert.ok(stores!.every(r=>r.outcome==='MISSING'));assert.equal(duplicates!.length,0);
 // What RCC before this change would have written for Kabab Mahaleey, plus one closed store shared with Keeta.
 await db.exec(`INSERT INTO dashboard_branches VALUES('o','other|kabab mahaleey restaurant al salamah a','Other','x','x',true),('c','kabab al sham|al jimi','Kabab Al Sham','Al Jimi','x',false);
  INSERT INTO dashboard_branch_sources VALUES('rating:talabat','TB_AE;688684','o','x'),('rating:talabat','TB_AE;790760','c','x'),('rating:keeta','KEETA;7','c','x')`);
 let shared,separate;[stores,duplicates,shared,separate]=await run();
 assert.deepEqual(outcome(stores!,'688684').sort(),['CONFLICT','MISSING']);assert.equal(duplicates![0].finding,'REGISTERED_AS_OTHER');
 assert.deepEqual(outcome(stores!,'790760').sort(),['INACTIVE','MISSING']);assert.deepEqual(shared!.map(r=>r.source_type),['rating:keeta','rating:talabat']);assert.equal(separate!.length,1);
}));
