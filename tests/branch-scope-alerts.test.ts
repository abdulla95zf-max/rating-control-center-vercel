import test from 'node:test';import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {createCloudHandler} from '../src/cloud-api.ts';
import {readDataAudit} from '../src/services/data-audit.ts';
import {readScopedEmergencies} from '../src/services/order-emergency-reader.ts';
import {calendarDay,evaluateEmergencySnapshot,type EmergencyPlatform,type OrderSeries} from '../src/services/order-emergency-policy.ts';

// Synthetic data. The user form saves the branch record ID as the scope key; older accounts hold the canonical key.
const now=new Date('2026-11-19T10:00:00Z');
const id=(n:number)=>`00000000-0000-4000-8000-00000000000${n}`;
const branches=[
 {id:id(1),key:'alpha|north',brand:'Alpha',branch:'North',active:true},
 {id:id(2),key:'alpha|south',brand:'Alpha',branch:'South',active:true},
 {id:id(3),key:'beta|north',brand:'Beta',branch:'North',active:true},
 {id:id(4),key:'alpha|closed',brand:'Alpha',branch:'Closed',active:false}
];
const sources:[EmergencyPlatform,string,number][]=[['talabat','11',0],['keeta','12',0],['talabat','21',1],['talabat','31',2],['keeta','32',2],['talabat','41',3]];
const sourceType=(p:EmergencyPlatform)=>p==='noon'||p==='deliveroo'?'rating:'+p:'performance:'+p;
const name=(b:typeof branches[number])=>`${b.brand} — ${b.branch}`;
const keys=(...wanted:string[])=>[...wanted].sort();
const all=keys('talabat:11','keeta:12','talabat:21','talabat:31','keeta:32'),north=keys('talabat:11','keeta:12'),alpha=keys('talabat:11','keeta:12','talabat:21');

async function fixture(run:(db:any,raw:PGlite)=>Promise<void>){
 const raw=new PGlite();
 try{
  await raw.exec(`CREATE TABLE dashboard_branches(id text PRIMARY KEY,canonical_key text,brand text,branch_name text,display_name text,active boolean);
   CREATE TABLE dashboard_branch_sources(source_type text,source_id text,branch_id text);
   CREATE TABLE dashboard_collector_watchdog(id int PRIMARY KEY,payload jsonb);`);
  for(const b of branches)await raw.query('INSERT INTO dashboard_branches VALUES($1,$2,$3,$4,$5,$6)',[b.id,b.key,b.brand,b.branch,name(b),b.active]);
  for(const [platform,source,at] of sources)await raw.query('INSERT INTO dashboard_branch_sources VALUES($1,$2,$3)',[sourceType(platform),source,branches[at]!.id]);
  // Every source fell from 5 orders a day to none, so each one is an emergency for whoever may see it.
  const series=sources.map(([platform,source,at]):OrderSeries=>({key:platform+':'+source,platform,sourceId:source,branchId:branches[at]!.id,brand:branches[at]!.brand,name:name(branches[at]!),lineage:'synthetic',asOf:'2026-11-18',
   points:Array.from({length:8},(_,i)=>({date:calendarDay('2026-11-11',i),orders:i===7?0:5,sales:i===7?0:100,complete:true,observedAt:now.toISOString(),revision:'private-revision'}))}));
  const snapshot=evaluateEmergencySnapshot(series,now,undefined,{keeta:'DAILY_EVIDENCE_READ_FAILED'});
  assert.ok(snapshot.rows.every(r=>r.state==='EMERGENCY'));
  await raw.query('INSERT INTO dashboard_collector_watchdog VALUES(1,$1::jsonb)',[JSON.stringify({orderEmergencies:snapshot,emergencyDeliveryUncertain:true})]);
  await run({query:(q:any)=>raw.query(q.text,q.values)},raw);
 }finally{await raw.close();}
}
type Scope={type:'brand'|'branch';key:string};
const user=(role:string,scopes:Scope[]=[],features:string[]|null=null,extra={})=>({id:'u',username:'u',displayName:'U',role,scopes,features,mustChangePassword:false,isOwner:false,...extra}) as any;
const branch=(...values:string[])=>values.map((key):Scope=>({type:'branch',key})),brand=(...values:string[])=>values.map((key):Scope=>({type:'brand',key}));
const alerts=async(u:any,db:any)=>{const r=await readScopedEmergencies(u,db,now);return {result:r,keys:r.rows.map((x:any)=>x.key).sort()};};
// Growth is stubbed with rows for every branch, to prove the audit never forwards one the user may not see.
const growth=async()=>({ok:true,generatedAt:now.toISOString(),platforms:['talabat','keeta'].map(platform=>({platform,state:'SUCCESS',rows:sources.filter(s=>s[0]===platform).map(s=>({identity:(platform==='talabat'?'TB_AE;':'KEETA;')+s[1],name:name(branches[s[2]]!),eligible:false}))}))});
const audit=async(u:any,db:any)=>{const r=await readDataAudit(u,{},fetch,{db,now,growth} as any);return {result:r,keys:r.rows.map((x:any)=>x.key).sort()};};

test('branch manager saved with the branch ID sees that branch in alerts and audit, exactly like the canonical key',()=>fixture(async db=>{
 const byId=user('branch_manager',branch(id(1))),byKey=user('branch_manager',branch('alpha|north'));
 for(const read of [alerts,audit]){
  const a=await read(byId,db),b=await read(byKey,db);
  assert.deepEqual(a.keys,north);assert.deepEqual(a.result,b.result);
 }
 const rows=(await alerts(byId,db)).result.rows as any[];
 assert.ok(rows.every(r=>r.state==='EMERGENCY'&&r.brand==='Alpha'));
 assert.deepEqual((await alerts(user('branch_manager',branch(id(1),'beta|north')),db)).keys,keys(...north,'talabat:31','keeta:32'));
}));

test('each role receives only its own scope',()=>fixture(async db=>{
 const cases:[string,any,string[]][]=[
  ['owner',user('admin',[],[],{isOwner:true}),all],['administrator',user('admin'),all],['portfolio manager',user('portfolio_manager'),all],
  ['brand manager',user('brand_manager',brand('Alpha')),alpha],['other brand manager',user('brand_manager',brand('Beta')),keys('talabat:31','keeta:32')],
  ['branch manager',user('branch_manager',branch(id(2))),['talabat:21']],['viewer without scope',user('viewer'),[]],['manager without scope',user('branch_manager'),[]]
 ];
 for(const [label,u,expected] of cases){assert.deepEqual((await alerts(u,db)).keys,expected,label);assert.deepEqual((await audit(u,db)).keys,expected,label+' audit');}
}));

test('a scope value never matches another type, brand, branch or name',()=>fixture(async db=>{
 const refused=[...brand(id(1),'alpha|north','alpha','Gamma'),...branch('Alpha','North','Alpha — North',id(1).toUpperCase()+'x',id(1).slice(0,-1),id(9),'%','talabat:11','11')];
 for(const scope of refused){const u=user('branch_manager',[scope]);assert.deepEqual((await alerts(u,db)).keys,[],JSON.stringify(scope));assert.deepEqual((await audit(u,db)).keys,[],JSON.stringify(scope));}
}));

test('nothing about other branches, brands or platforms reaches a restricted user',()=>fixture(async db=>{
 const u=user('branch_manager',branch(id(2)));
 for(const read of [alerts,audit]){
  const text=JSON.stringify((await read(u,db)).result);
  assert.doesNotMatch(text,/Beta|North|alpha\|north|talabat:(?:11|31|41)|keeta|private-revision|incidents|telegramNeedsReview|DAILY_EVIDENCE_READ_FAILED/);
  for(const b of branches)assert.equal(text.includes(b.id),false,'record IDs stay on the server');
 }
 // The Keeta read failure is reported only to a user who can see a Keeta source.
 assert.deepEqual((await alerts(u,db)).result.degraded,[]);
 assert.deepEqual((await alerts(user('branch_manager',branch(id(1))),db)).result.degraded?.map((d:any)=>d.platform),['keeta']);
 const none=(await alerts(user('branch_manager',branch(id(9))),db)).result;
 assert.deepEqual([none.rows,none.degraded],[[],[]]);
}));

test('platform and section grants still limit a branch ID scope',()=>fixture(async db=>{
 const scope=branch(id(1)),base=['overview','overview.emergencies','overview.confidence'];
 for(const read of [alerts,audit]){
  assert.deepEqual((await read(user('branch_manager',scope,[...base,'talabat.performance']),db)).keys,['talabat:11']);
  assert.deepEqual((await read(user('branch_manager',scope,[...base,'keeta.performance']),db)).keys,['keeta:12']);
  assert.deepEqual((await read(user('branch_manager',scope,[...base,'talabat.ratings','keeta.ratings']),db)).keys,[]);
 }
 // Audit without the emergency section must not reveal the emergency state.
 const rows=(await audit(user('branch_manager',scope,['overview','overview.confidence','talabat.performance']),db)).result.rows as any[];
 assert.deepEqual(rows.map(r=>[r.emergencyState,r.emergencyReason]),[['NOT_PERMITTED',null]]);
}));

test('without the section permission nothing is read, for any role',async()=>{
 let reads=0;const db={query:async()=>{reads++;return {rows:[]};}} as any;
 for(const role of ['admin','portfolio_manager','brand_manager','branch_manager','viewer'])for(const features of [[],['overview'],['overview','talabat.performance'],['overview.emergencies','overview.confidence','talabat.performance']]){
  const u=user(role,[...brand('Alpha'),...branch(id(1))],features);
  await assert.rejects(readScopedEmergencies(u,db,now),/EMERGENCY_FORBIDDEN/);
  await assert.rejects(readDataAudit(u,{},fetch,{db,now,growth} as any),/AUDIT_FORBIDDEN/);
  for(const dataset of ['order-emergencies','data-audit']){
   let status=0,body='';const response:any={setHeader(){},end(v:string){status=this.statusCode;body=v;}};
   await createCloudHandler('performance',{},fetch,async()=>u)({method:'GET',url:'/api/dashboard/performance/latest?dataset='+dataset,headers:{}} as any,response);
   assert.equal(status,403);assert.doesNotMatch(body,/Alpha|rows|checkedAt/);
  }
 }
 assert.equal(reads,0);
});

test('an inactive or reassigned branch stays hidden from its ID scope',()=>fixture(async(db,raw)=>{
 assert.deepEqual((await alerts(user('branch_manager',branch(id(4))),db)).keys,[]);
 assert.deepEqual((await audit(user('branch_manager',branch(id(4))),db)).keys,[]);
 // The saved alert belongs to the former branch; neither side may see it under the new mapping.
 await raw.query('UPDATE dashboard_branch_sources SET branch_id=$1 WHERE source_id=$2',[id(3),'11']);
 assert.deepEqual((await alerts(user('branch_manager',branch(id(1))),db)).keys,['keeta:12']);
 assert.deepEqual((await alerts(user('branch_manager',branch(id(3))),db)).keys,keys('talabat:31','keeta:32'));
 await raw.query('UPDATE dashboard_branches SET active=false WHERE id=$1',[id(1)]);
 assert.deepEqual((await alerts(user('branch_manager',branch(id(1))),db)).keys,[]);
}));
