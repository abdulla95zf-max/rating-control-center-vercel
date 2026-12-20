import test from 'node:test';import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {classifyReadError,guardedRead as read} from '../src/services/emergency-read.ts';
import {emergencyReadBudget,readEmergencySeries,readScopedEmergencies,scanOrderEmergencies} from '../src/services/order-emergency-reader.ts';
import {calendarDay,type EmergencySnapshot} from '../src/services/order-emergency-policy.ts';
import {emergencyEvents,queueEmergencyEvents,drainEmergencyEvents} from '../src/services/order-emergency-notifications.ts';
import {runWatchdog,type WatchdogStore} from '../src/services/collector-watchdog.ts';
import {dailyOrders} from '../src/services/daily-orders.ts';

const guardedRead=(db:Parameters<typeof read>[0],query:Parameters<typeof read>[1],maxMs:number)=>read(db,query,{maxMs,minMs:4000,availableMs:()=>Infinity});
// Entirely synthetic identities and counts.
const now=new Date('2026-11-19T10:00:00Z'),later=(minutes:number)=>new Date(now.getTime()+minutes*60000);
const roster=[
 {source_type:'performance:talabat',source_id:'1',id:'b1',canonical_key:'brand|one',brand:'Brand',branch:'One',display_name:'Branch One'},
 {source_type:'performance:keeta',source_id:'2',id:'b2',canonical_key:'brand|two',brand:'Brand',branch:'Two',display_name:'Branch Two'}
];
const talabatRows=(lastOrders=0)=>Array.from({length:8},(_,i)=>({source_id:'1',lineage:'source',anchor:'2026-11-18',date:calendarDay('2026-11-11',i),observed_at:now.toISOString(),revision:'r1',complete:true,orders:String(i===7?lastOrders:5),sales:String(i===7?lastOrders*10:50),metrics:null,context:null}));
const serverError=(code:string)=>Object.assign(Error('private server detail'),{severity:'ERROR',code});
const cancelled=()=>Object.assign(Error('canceling statement due to statement timeout'),{severity:'ERROR',code:'57014'});
const userCancelled=()=>Object.assign(Error('canceling statement due to user request: private server detail'),{severity:'ERROR',code:'57014'});
const clientTimeout=()=>Error('Query read timeout');

type Step=Error|'ok'|'oversized';
/** A pg-like pool: `talabat` scripts each history attempt; a fake clock makes reads take measurable time. */
function fakeDatabase(options:{talabat?:Step[];keeta?:Error;connect?:Error[];orders?:number;duration?:number}={}){
 const script=[...options.talabat??[]],connectFailures=[...options.connect??[]],log:string[]=[],timeouts:{talabat:number[];statement:number[];keeta:number[]}={talabat:[],statement:[],keeta:[]},released:boolean[]=[];
 let time=now.getTime(),running=0,overlapped=false;
 const history=async(query:any)=>{
  timeouts.talabat.push(query.query_timeout);if(running++)overlapped=true;
  await Promise.resolve();time+=options.duration??1000;running--;
  const step=script.shift()??'ok';
  if(step instanceof Error)throw step;
  return {rows:step==='oversized'?Array.from({length:18001},()=>talabatRows()[0]):talabatRows(options.orders)};
 };
 const isHistory=(text:string)=>text.includes('performance_report_current')&&!text.includes("'offlineMinutes'");
 const db={
  async query(query:any){
   if(query.text.includes('dashboard_branch_sources'))return {rows:roster};
   if(isHistory(query.text))return history(query);
   if(query.text.includes('keeta_performance_period')&&!query.text.includes("'cancelled'")){timeouts.keeta.push(query.query_timeout);if(options.keeta)throw options.keeta;}
   return {rows:[]};
  },
  async connect(){
   const failure=connectFailures.shift();if(failure)throw failure;
   return {on(){},off(){},release(destroy?:boolean){released.push(destroy===true);},async query(query:any){
    log.push(query.text.startsWith('SET')?query.text:isHistory(query.text)?'HISTORY':query.text);
    const limit=/statement_timeout = (\d+)/.exec(query.text);if(limit)timeouts.statement.push(Number(limit[1]));
    return isHistory(query.text)?history(query):{rows:[]};
   }};
  }
 };
 return {db,log,timeouts,released,clock:()=>time,overlapped:()=>overlapped};
}
const scan=(fake:ReturnType<typeof fakeDatabase>,previous?:EmergencySnapshot,at=now,room=20_000)=>
 scanOrderEmergencies(previous,at,fake.db,{},{clock:fake.clock,deadline:fake.clock()+emergencyReadBudget.reserveMs+room});

test('failures are classified without messages, and only proven-safe ones are retryable',()=>{
 const cases:[unknown,'setup'|'query',string,boolean,boolean][]=[
  [cancelled(),'query','QUERY_TIMEOUT',true,false],
  [userCancelled(),'query','QUERY_CANCELLED',false,false],
  [userCancelled(),'setup','QUERY_CANCELLED',false,false],
  [serverError('57014'),'query','QUERY_CANCELLED',false,false],
  [clientTimeout(),'query','QUERY_TIMEOUT',false,true],
  [clientTimeout(),'setup','CONNECTION_FAILED',true,false],
  [Error('timeout exceeded when trying to connect'),'setup','CONNECTION_FAILED',true,false],
  [Object.assign(Error('write EPIPE secret-host'),{code:'EPIPE'}),'query','CONNECTION_FAILED',false,true],
  [Error('Connection terminated unexpectedly'),'query','CONNECTION_FAILED',false,true],
  [serverError('28P01'),'setup','CONNECTION_FAILED',false,false],
  [serverError('57P03'),'setup','CONNECTION_FAILED',true,false],
  [serverError('42703'),'query','SQL_FAILED',false,false],
  [serverError('53200'),'query','SQL_FAILED',false,false],
  [Error('secret'),'query','UNKNOWN',false,true],
  [null,'setup','UNKNOWN',false,false]
 ];
 for(const [error,stage,failure,retrySafe,mayStillRun] of cases){
  const result=classifyReadError(error,stage);
  assert.deepEqual([result.failure,result.retrySafe,result.mayStillRun],[failure,retrySafe,mayStillRun],failure+' '+stage);
  assert.doesNotMatch(JSON.stringify(result),/secret|private/);
 }
 assert.equal(classifyReadError(Object.assign(Error('x'),{code:'EPIPE'}),'query').sqlState,undefined);
});

test('the guarded read is cancelled by the server first and never reuses a connection with a live statement',async()=>{
 const ok=fakeDatabase();await guardedRead(ok.db,{text:'SELECT performance_report_current',values:[]},8000);
 assert.deepEqual(ok.log,['BEGIN READ ONLY','SET LOCAL statement_timeout = 8000','HISTORY','COMMIT']);
 assert.deepEqual(ok.timeouts.talabat,[9000]);assert.deepEqual(ok.released,[false]);
 const server=fakeDatabase({talabat:[cancelled()]});await assert.rejects(guardedRead(server.db,{text:'SELECT performance_report_current',values:[]},8000),{message:'EVIDENCE_READ_FAILED'});
 assert.equal(server.log.at(-1),'ROLLBACK');assert.deepEqual(server.released,[false]);
 const client=fakeDatabase({talabat:[clientTimeout()]});await assert.rejects(guardedRead(client.db,{text:'SELECT performance_report_current',values:[]},8000));
 assert.equal(client.log.at(-1),'HISTORY');assert.deepEqual(client.released,[true]);
});

test('the transaction statements are valid PostgreSQL and leave no session setting behind',async()=>{
 const pg=new PGlite();
 const db={query:async()=>({rows:[]}),connect:async()=>({query:(q:any)=>pg.query(q.text,q.values),release(){}})};
 try{
  assert.deepEqual((await guardedRead(db,{text:'SELECT current_setting($1) AS t',values:['statement_timeout']},8000)).rows,[{t:'8s'}]);
  assert.deepEqual((await pg.query('SHOW statement_timeout')).rows,[{statement_timeout:'0'}]);
 }finally{await pg.close();}
});

test('a cancelled Talabat read is retried once, sequentially, and recovers',async()=>{
 const fake=fakeDatabase({talabat:[cancelled(),'ok']});
 const snapshot=await scan(fake);
 assert.equal(snapshot.sourceErrors.talabat,undefined);
 assert.equal(snapshot.reads!.talabat!.attempts,2);assert.equal(snapshot.reads!.talabat!.durationMs,2000);
 assert.deepEqual([snapshot.reads!.talabat!.failure,snapshot.reads!.talabat!.retry],['QUERY_TIMEOUT',{outcome:'RECOVERED'}]);
 assert.equal(snapshot.reads!.talabat!.lastSuccessAt,now.toISOString());
 assert.equal(fake.timeouts.statement.length,2);assert.equal(fake.overlapped(),false);
 assert.equal(emergencyEvents(snapshot).length,1);
});

test('a connection failure before the statement is sent is also retried once',async()=>{
 const fake=fakeDatabase({connect:[Error('timeout exceeded when trying to connect')]});
 const snapshot=await scan(fake);
 assert.equal(snapshot.sourceErrors.talabat,undefined);assert.equal(snapshot.reads!.talabat!.attempts,1);assert.equal(fake.timeouts.talabat.length,1);
 assert.deepEqual([snapshot.reads!.talabat!.failure,snapshot.reads!.talabat!.retry],['CONNECTION_FAILED',{outcome:'RECOVERED'}]);
});

test('repeated failure stops after two attempts and stays visibly degraded without private detail',async()=>{
 const fake=fakeDatabase({talabat:[cancelled(),cancelled(),'ok']}),lines:string[]=[],original=console.warn;
 console.warn=(line:string)=>{lines.push(line);};
 let snapshot:EmergencySnapshot;try{snapshot=await scan(fake);}finally{console.warn=original;}
 assert.equal(fake.timeouts.talabat.length,2);assert.equal(snapshot.sourceErrors.talabat,'DAILY_EVIDENCE_READ_FAILED');
 assert.deepEqual([snapshot.reads!.talabat!.attempts,snapshot.reads!.talabat!.failure,snapshot.reads!.talabat!.sqlState,snapshot.reads!.talabat!.lastSuccessAt],[2,'QUERY_TIMEOUT','57014',null]);
 assert.equal(snapshot.rows.find(r=>r.platform==='talabat')!.state,'UNKNOWN');
 assert.equal(lines.length,1);assert.match(lines[0]!,/"attempts":2/);
 assert.doesNotMatch(JSON.stringify(snapshot.reads)+lines.join(),/private|SELECT|Branch|brand/);
});

test('with too little budget no statement is sent and no connection is taken; the failure is visible',async()=>{
 for(const room of [-5000,0,5249]){
  const fake=fakeDatabase();let connects=0;const connect=fake.db.connect;fake.db.connect=async()=>{connects++;return connect();};
  const snapshot=await scan(fake,undefined,now,room),read=snapshot.reads!.talabat!;
  assert.deepEqual([connects,fake.timeouts.talabat.length,read.attempts,read.failure,read.retry],[0,0,0,'BUDGET_EXHAUSTED',undefined]);
  assert.equal(snapshot.sourceErrors.talabat,'DAILY_EVIDENCE_READ_FAILED');assert.equal(snapshot.rows.find(r=>r.platform==='talabat')!.state,'UNKNOWN');
  assert.equal(snapshot.sourceErrors.keeta,undefined);
 }
 // room - 1 s client backstop - 250 ms SET allowance is the server limit, never raised to a floor.
 const least=fakeDatabase();await scan(least,undefined,now,5250);assert.deepEqual(least.timeouts.statement,[4000]);assert.deepEqual(least.timeouts.talabat,[5000]);
});

test('retry needs four seconds left after the first attempt, and none runs without a deadline',async()=>{
 const barely=fakeDatabase({talabat:[cancelled()],duration:8000});
 assert.equal((await scan(barely,undefined,now,13_250)).reads!.talabat!.attempts,1);
 const enough=fakeDatabase({talabat:[cancelled()],duration:8000});
 assert.equal((await scan(enough,undefined,now,13_251)).reads!.talabat!.attempts,2);assert.deepEqual(enough.timeouts.statement,[8000,4001]);
 const none=fakeDatabase({talabat:[cancelled()]});
 assert.equal((await scanOrderEmergencies(undefined,now,none.db,{},{clock:none.clock})).reads!.talabat!.attempts,1);
 assert.deepEqual(none.timeouts.statement,[8000]);
});

/** A fake clock that advances while connecting, or while running one named setup statement. */
function delayedScan(delay:{connect?:number;begin?:number;set?:number},room:number){
 const fake=fakeDatabase(),connect=fake.db.connect;let offset=0;
 fake.db.connect=async()=>{const client=await connect();offset+=delay.connect??0;return {...client,query:async(q:any)=>{
  if(q.text==='BEGIN READ ONLY')offset+=delay.begin??0;if(q.text.startsWith('SET'))offset+=delay.set??0;return client.query(q);}};};
 const clock=()=>fake.clock()+offset;
 return {fake,result:scanOrderEmergencies(undefined,now,fake.db,{},{clock,deadline:clock()+emergencyReadBudget.reserveMs+room})};
}

test('time spent connecting and preparing is taken out of the first statement limit',async()=>{
 const {fake,result}=delayedScan({connect:3000,begin:500},12_000);
 assert.equal((await result).sourceErrors.talabat,undefined);assert.deepEqual(fake.timeouts.statement,[7250]);
 for(const delay of [{connect:8000},{begin:8000},{set:3000}]){
  const late=delayedScan(delay,9_000),snapshot=await late.result,read=snapshot.reads!.talabat!;
  assert.deepEqual([late.fake.timeouts.talabat.length,read.attempts,read.failure],[0,0,'BUDGET_EXHAUSTED'],JSON.stringify(delay));
  assert.equal(late.fake.log.at(-1),'ROLLBACK');assert.deepEqual(late.fake.released,[false]);
 }
});

test('an initial connection that never arrives is abandoned within the budget and returned when it does',async()=>{
 const fake=fakeDatabase(),connect=fake.db.connect;
 fake.db.connect=async()=>{await new Promise(resolve=>setTimeout(resolve,400));return connect();};
 const snapshot=await scan(fake,undefined,now,5270);// 270 ms may be spent waiting; the connection takes 400 ms
 assert.deepEqual([snapshot.reads!.talabat!.failure,snapshot.reads!.talabat!.attempts,fake.timeouts.talabat.length],['BUDGET_EXHAUSTED',0,0]);
 await new Promise(resolve=>setTimeout(resolve,300));assert.deepEqual(fake.released,[false]);
});

test('a retry that cannot get a connection within the budget sends nothing and returns a late one',async()=>{
 const fake=fakeDatabase({talabat:[cancelled(),'ok']}),connect=fake.db.connect;let calls=0;
 fake.db.connect=async()=>{if(++calls>1)await new Promise(resolve=>setTimeout(resolve,400));return connect();};
 // 4.29 s remain after the first 1 s read, so at most 290 ms may be spent connecting for the retry.
 const snapshot=await scan(fake,undefined,now,6290);
 assert.equal(fake.timeouts.talabat.length,1);
 const read=snapshot.reads!.talabat!;
 assert.deepEqual([read.failure,read.sqlState,read.attempts,read.retry],['QUERY_TIMEOUT','57014',1,{outcome:'NOT_STARTED',failure:'BUDGET_EXHAUSTED'}]);
 await new Promise(resolve=>setTimeout(resolve,200));assert.deepEqual(fake.released,[false,false]);
});

test('a retry that loses its budget while preparing rolls back and keeps the healthy connection',async()=>{
 const fake=fakeDatabase({talabat:[cancelled(),'ok']}),connect=fake.db.connect;let calls=0,offset=0;
 fake.db.connect=async()=>{const client=await connect();if(++calls<2)return client;return {...client,query:async(q:any)=>{if(q.text==='BEGIN READ ONLY')offset=30_000;return client.query(q);}};};
 const snapshot=await scanOrderEmergencies(undefined,now,fake.db,{},{clock:()=>fake.clock()+offset,deadline:fake.clock()+emergencyReadBudget.reserveMs+20_000});
 assert.equal(fake.timeouts.talabat.length,1);assert.equal(fake.log.at(-1),'ROLLBACK');assert.deepEqual(fake.released,[false,false]);
 assert.deepEqual(snapshot.reads!.talabat!.retry,{outcome:'NOT_STARTED',failure:'BUDGET_EXHAUSTED'});assert.equal(snapshot.reads!.talabat!.attempts,1);
});

test('delayed acquisition and slow reads on every platform fit the two free connections of a pool of three',async()=>{
 // One tenth of real time: new connection 3 s, Talabat 8 s, Keeta and Noon 5 s, Deliveroo 1 s, pool wait limit 8 s.
 const durations={talabat:800,keeta:500,noon:500,deliveroo:100},waiting:(()=>void)[]=[],started:string[]=[];let free=3,busiest=0;
 const take=()=>new Promise<void>((resolve,reject)=>{const grant=()=>{clearTimeout(timer);busiest=Math.max(busiest,3-free);resolve();};
  let timer:ReturnType<typeof setTimeout>|undefined;if(free){free--;return grant();}
  timer=setTimeout(()=>{waiting.splice(waiting.indexOf(grant),1);reject(Error('timeout exceeded when trying to connect'));},800);waiting.push(grant);});
 const give=()=>{const next=waiting.shift();if(next)next();else free++;};
 const run=async(ms:number,rows:any[]=[])=>{await new Promise(resolve=>setTimeout(resolve,ms));return {rows};};
 const sources=[...roster,{...roster[0]!,source_type:'rating:noon',source_id:'NOON;1;x',id:'b3'},{...roster[0]!,source_type:'rating:deliveroo',source_id:'DELIVEROO;1;x',id:'b4'}];
 const db={
  async query(q:any){
   const platform=q.text.includes('noon_performance')?'noon':q.text.includes('deliveroo_operations')?'deliveroo':q.text.includes('keeta_performance')?'keeta':null;
   await take();try{if(q.text.includes('dashboard_branch_sources'))return {rows:sources};if(platform)started.push(platform);return await run(platform?durations[platform]:0);}finally{give();}
  },
  async connect(){await take();await run(300);return {release:give,query:(q:any)=>{if(!q.text.includes('performance_report_current'))return Promise.resolve({rows:[]});started.push('talabat');return run(durations.talabat,talabatRows(5));}};}
 };
 await take();// the watchdog lock
 const result=await readEmergencySeries(db,now,{NOON_RATINGS_ENABLED:'true',DELIVEROO_RATINGS_ENABLED:'true'},35,{deadline:Date.now()+60_000});
 give();
 assert.deepEqual(result.sourceErrors,{});assert.equal(busiest,3);assert.equal(free,3);
 assert.deepEqual([...started].sort(),['deliveroo','keeta','noon','talabat']);
 assert.ok(result.reads.deliveroo!.durationMs<400,'queue time must not be spent waiting on the pool');
});

test('permanent, oversized, abandoned and unknown results are never retried',async()=>{
 for(const [step,failure] of [[userCancelled(),'QUERY_CANCELLED'],[serverError('42703'),'SQL_FAILED'],['oversized','RESULT_TOO_LARGE'],[clientTimeout(),'QUERY_TIMEOUT'],[Error('boom'),'UNKNOWN']] as const){
  const fake=fakeDatabase({talabat:[step,'ok']}),snapshot=await scan(fake);
  assert.equal(fake.timeouts.talabat.length,1,failure);assert.equal(snapshot.reads!.talabat!.failure,failure);
  assert.equal(snapshot.sourceErrors.talabat,'DAILY_EVIDENCE_READ_FAILED');assert.equal(emergencyEvents(snapshot).length,0);
  assert.doesNotMatch(JSON.stringify(snapshot.reads),/private|canceling/);
 }
});

test('another read that may still be running blocks the Talabat retry',async()=>{
 const fake=fakeDatabase({talabat:[cancelled(),'ok'],keeta:clientTimeout()}),snapshot=await scan(fake);
 assert.equal(fake.timeouts.talabat.length,1);assert.equal(snapshot.reads!.talabat!.failure,'QUERY_TIMEOUT');
});

test('without its own transaction a cancellation is not treated as a confirmed timeout',async()=>{
 const fake=fakeDatabase({talabat:[cancelled(),'ok']}),db={query:fake.db.query};
 const snapshot=await scanOrderEmergencies(undefined,now,db,{},{clock:fake.clock,deadline:fake.clock()+60_000});
 assert.equal(fake.timeouts.talabat.length,1);assert.equal(snapshot.reads!.talabat!.retry,undefined);
});

test('a failed platform does not affect the others and keeps the 5 second single attempt',async()=>{
 const fake=fakeDatabase({keeta:cancelled()}),snapshot=await scan(fake);
 assert.deepEqual(Object.keys(snapshot.sourceErrors),['keeta']);assert.deepEqual(fake.timeouts.keeta,[5000]);assert.equal(snapshot.reads!.keeta!.attempts,1);
 assert.equal(snapshot.rows.find(r=>r.platform==='talabat')!.state,'EMERGENCY');
});

test('failure preserves the incident and baseline; recovery neither duplicates nor falsely exits',async()=>{
 const pg=new PGlite(),outbox={query:async(q:any)=>pg.query(q.text,q.values)};
 const rows=async()=>(await pg.query<{id:string;body:string}>('SELECT id,body FROM dashboard_order_emergency_notifications')).rows;
 try{
  const first=await scan(fakeDatabase());await queueEmergencyEvents(first,undefined,outbox);await drainEmergencyEvents(async()=>{},outbox);
  const sent=await rows();assert.equal(sent.length,1);
  let previous=first;
  for(const minutes of [60,120]){
   const failed=await scan(fakeDatabase({talabat:[cancelled(),cancelled()]}),previous,later(minutes));
   assert.deepEqual(failed.incidents,first.incidents);assert.equal(emergencyEvents(failed,previous).length,0);
   assert.equal(failed.reads!.talabat!.lastSuccessAt,now.toISOString());assert.equal(failed.reads!.talabat!.attemptedAt,later(minutes).toISOString());
   await queueEmergencyEvents(failed,previous,outbox);previous=failed;
  }
  const recovered=await scan(fakeDatabase(),previous,later(180));
  assert.deepEqual(recovered.incidents,first.incidents);await queueEmergencyEvents(recovered,previous,outbox);
  assert.deepEqual(await rows(),sent);
  const exit=await scan(fakeDatabase({orders:5}),recovered,later(240));
  assert.equal(emergencyEvents(exit,recovered).length,1);
 }finally{await pg.close();}
});

test('a snapshot saved before this change supplies the last successful read',async()=>{
 const legacy=await scan(fakeDatabase());delete legacy.reads;
 const failed=await scan(fakeDatabase({talabat:[serverError('42703')]}),legacy,later(60));
 assert.equal(failed.reads!.talabat!.lastSuccessAt,now.toISOString());
});

test('the watchdog reports a degraded platform while the overall check succeeds',async()=>{
 let saved:any=null;
 const store:WatchdogStore={async locked(action){return action(saved,async next=>{saved=structuredClone(next);});}};
 const hooks={scan:(old:EmergencySnapshot|undefined,at:Date)=>scan(fakeDatabase({talabat:[serverError('42703')]}),old,at),queue:async()=>{},drain:async()=>({sent:0,pending:false})};
 const result:any=await runWatchdog(store,async()=>[],async()=>{},()=>now.getTime(),hooks);
 assert.deepEqual(result.emergencyDegraded,['talabat']);assert.equal(result.emergencyError,false);assert.equal(result.emergencyReads.talabat.failure,'SQL_FAILED');
});

test('the dashboard names only degraded platforms the user may see, without failure codes',async()=>{
 const snapshot=await scan(fakeDatabase({talabat:[serverError('42703')]}));
 const db={query:async(q:any)=>({rows:q.text.includes('dashboard_branch_sources')?roster:[{snapshot}]})};
 const owner=await readScopedEmergencies({role:'admin',features:null} as any,db,now);
 assert.deepEqual(owner.degraded,[{platform:'talabat',lastAttemptAt:now.toISOString(),lastSuccessAt:null}]);
 assert.doesNotMatch(JSON.stringify(owner),/SQL_FAILED|42703/);
 const keetaOnly=await readScopedEmergencies({role:'admin',features:['overview','overview.emergencies','keeta.performance']} as any,db,now);
 assert.deepEqual(keetaOnly.degraded,[]);
});

test('Daily Orders and other plain readers keep one pooled 5 second read with no retry',async()=>{
 for(const failure of [clientTimeout(),cancelled()]){
  const fake=fakeDatabase({talabat:[failure,'ok']});
  const result=await readEmergencySeries(fake.db,now,{},1);
  assert.deepEqual(fake.timeouts.talabat,[5000]);assert.deepEqual(fake.log,[]);assert.deepEqual(result.reads,{});
  assert.equal(result.sourceErrors.talabat,'DAILY_EVIDENCE_READ_FAILED');
 }
 const fake=fakeDatabase();const report=await dailyOrders({},Date.parse('2026-11-19T06:00:00Z'),fake.db);
 assert.deepEqual(fake.timeouts.talabat,[5000]);assert.deepEqual(fake.log,[]);assert.deepEqual(report.failed,[]);
});
