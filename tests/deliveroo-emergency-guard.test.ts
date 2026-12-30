import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {calendarDay,evaluateEmergencySnapshot,type EmergencySnapshot,type OrderSeries} from '../src/services/order-emergency-policy.ts';
import {scanOrderEmergencies} from '../src/services/order-emergency-reader.ts';
import {emergencyEvents,queueEmergencyEvents,drainEmergencyEvents} from '../src/services/order-emergency-notifications.ts';
import {runWatchdog,type WatchdogStore} from '../src/services/collector-watchdog.ts';
import {assemble,dailyOrders} from '../src/services/daily-orders.ts';
import {dailyPdf} from '../src/services/daily-pdf.ts';

// Entirely synthetic identities and counts. Reference day: 2026-11-18 (Dubai), seven baseline days before it.
const now=new Date('2026-11-19T10:00:00Z'),guardOn={deliverooEmergency:true};
const evaluate=(series:OrderSeries[],previous?:EmergencySnapshot,on=false)=>evaluateEmergencySnapshot(series,now,previous,{},undefined,on?guardOn:{});
const deliveroo=(values:(number|null)[],start='2026-11-11',key='deliveroo:DELIVEROO;o;1'):OrderSeries=>({key,platform:'deliveroo',sourceId:key.split(':')[1]!,branchId:'d1',brand:'Brand',name:'Deliveroo One',lineage:'deliveroo',
 asOf:calendarDay(start,values.length-1),points:values.map((orders,i)=>({date:calendarDay(start,i),orders,complete:true,observedAt:now.toISOString(),revision:'r1'}))});
const talabat=(values:number[]):OrderSeries=>({...deliveroo(values,'2026-11-11','talabat:1'),platform:'talabat',branchId:'t1',lineage:'source',name:'Talabat One'});
const drop=[5,5,5,5,5,5,5,0];
const only=(events:{body:string}[],text:string)=>events.filter(e=>e.body.toLowerCase().includes(text));

test('default is guarded: an explicit zero after a strong baseline opens nothing, updates nothing and notifies nobody',()=>{
 for(const options of [undefined,{},{deliverooEmergency:false},{deliverooEmergency:'true' as unknown as boolean}]){
  const snapshot=evaluateEmergencySnapshot([deliveroo(drop),talabat(drop)],now,undefined,{},undefined,options);
  const d=snapshot.rows.find(r=>r.platform==='deliveroo')!,t=snapshot.rows.find(r=>r.platform==='talabat')!;
  assert.equal(d.state,'UNKNOWN');assert.equal(d.reason,'DELIVEROO_EMERGENCY_DISABLED');assert.equal(d.currentOrders,null);
  assert.equal(snapshot.incidents['deliveroo:DELIVEROO;o;1'],undefined);assert.equal(snapshot.deliverooGuard,'DISABLED');
  assert.equal(t.state,'EMERGENCY');assert.ok(snapshot.incidents['talabat:1']);
  assert.equal(only(emergencyEvents(snapshot),'deliveroo').length,0);assert.equal(emergencyEvents(snapshot).length,1);
 }
});
test('paused rows keep dated evidence visible to the data audit and never report a missing day as zero',()=>{
 const missing=deliveroo([5,5,5,5,5,5,5,null]);missing.points.pop();missing.asOf='2026-11-17';
 const row=evaluate([deliveroo(drop),missing].map((s,i)=>i?{...s,key:'deliveroo:DELIVEROO;o;2',sourceId:'DELIVEROO;o;2',branchId:'d2'}:s)).rows;
 assert.equal(row[0]!.audit?.latestComplete,'2026-11-18');assert.equal(row[0]!.audit?.weeks.at(-1)?.orders,30);
 assert.equal(row[1]!.audit?.latestComplete,'2026-11-17');assert.ok(row[1]!.audit!.missing.includes('2026-11-18'));
 for(const r of row)assert.ok(r.state==='UNKNOWN'&&r.currentOrders===null);
});
test('an open Deliveroo incident is preserved unchanged while paused, even if the evidence recovers or disappears',()=>{
 const before=evaluate([deliveroo([5,5,5,5,5,5,5,5])],undefined,true);
 const opened=evaluate([deliveroo(drop)],before,true);
 const key='deliveroo:DELIVEROO;o;1';assert.equal(opened.rows[0]!.state,'EMERGENCY');assert.ok(opened.incidents[key]&&!opened.incidents[key]!.silent);
 assert.equal(emergencyEvents(opened).length,1);
 for(const series of [deliveroo([5,5,5,5,5,5,5,5]),{...deliveroo(drop),points:[]},deliveroo([5,5,5,5,5,5,5,2])]){
  const paused=evaluate([series],opened);
  assert.deepEqual(paused.incidents,opened.incidents);
  const {audit:_a,...kept}=paused.rows[0]!,{audit:_b,...was}=opened.rows[0]!;assert.deepEqual(kept,was);
  assert.equal(emergencyEvents(paused).length,0);
  const again=evaluate([series],paused);assert.deepEqual(again.incidents,opened.incidents);assert.equal(emergencyEvents(again).length,0);
 }
});
test('replay of saved history on the first enabled scan stays visible but silent, then genuine transitions notify',()=>{
 const history=deliveroo([...Array(10).fill(5),0,0,0,0,0],'2026-11-04');         // drop began 2026-11-14, still open
 const paused=evaluate([history]);assert.equal(paused.rows[0]!.state,'UNKNOWN');assert.deepEqual(paused.incidents,{});
 const first=evaluate([history],paused,true),id='deliveroo:DELIVEROO;o;1';
 assert.equal(first.rows[0]!.state,'EMERGENCY');assert.equal(first.rows[0]!.startDate,'2026-11-14');assert.equal(first.incidents[id]!.silent,true);
 assert.equal(emergencyEvents(first).length,0);
 const second=evaluate([history],first,true);assert.equal(second.incidents[id]!.silent,true);assert.equal(emergencyEvents(second).length,0);
 const recovered=evaluate([deliveroo([...Array(10).fill(5),0,0,0,0,5],'2026-11-04')],second,true);
 assert.equal(recovered.incidents[id],undefined);assert.equal(emergencyEvents(recovered).length,0);
 const second2=(v:number[])=>({...deliveroo(v),key:'deliveroo:DELIVEROO;o;9',sourceId:'DELIVEROO;o;9'});
 const later=evaluate([second2([5,5,5,5,5,5,5,5])],recovered,true),fresh=evaluate([second2(drop)],later,true);
 assert.equal(fresh.incidents['deliveroo:DELIVEROO;o;9']!.silent,undefined);assert.equal(emergencyEvents(fresh).length,1);
 // A snapshot written without the guard field (older deployment) can never announce Deliveroo.
 const legacy={...fresh};delete legacy.deliverooGuard;assert.equal(emergencyEvents(legacy).length,0);
});

// ---- the saved-data path: scan, queue, drain -----------------------------------------------------------------------------
const roster=[
 {source_type:'rating:deliveroo',source_id:'DELIVEROO;o;1',id:'d1',canonical_key:'brand|d',brand:'Brand',branch:'D',display_name:'Deliveroo One'},
 {source_type:'performance:keeta',source_id:'2',id:'k1',canonical_key:'brand|k',brand:'Brand',branch:'K',display_name:'Keeta Two'},
 {source_type:'performance:keeta',source_id:'3',id:'k2',canonical_key:'brand|p',brand:'Brand',branch:'P',display_name:'Keeta Peer'}];   // the peer confirms a Keeta zero
const dates=(start:string,n:number)=>Array.from({length:n},(_,i)=>calendarDay(start,i));
function savedData(values:()=>number[]){
 const log={enrichment:0,deliverooReads:0};
 const rows=(source:string,lineage:string)=>{const v=values();return dates(calendarDay('2026-11-18',1-v.length),v.length).map((date,i)=>({source_id:source,lineage,anchor:'2026-11-18',date,observed_at:now.toISOString(),revision:'r1',complete:true,orders:String(v[i]),sales:null,context:null}));};
 return {log,db:{async query(q:any){
  if(q.text.includes('dashboard_branch_sources'))return {rows:roster};
  if(q.text.includes('deliveroo_operations_snapshots')){log.deliverooReads++;if(q.text.includes('ANY($3'))log.enrichment++;return {rows:rows('DELIVEROO;o;1','deliveroo')};}
  if(q.text.includes('keeta_performance_period_snapshots'))return {rows:[...rows('2','A'),...rows('3','A').map(r=>({...r,orders:'5'}))]};
  return {rows:[]};
 }}};
}
const env={DELIVEROO_RATINGS_ENABLED:'true'};
test('scan: only the exact value "true" enables Deliveroo emergencies; evidence is still read and no enrichment runs while paused',async()=>{
 for(const value of [undefined,'','1','TRUE','false','yes']){
  const data=savedData(()=>drop),snapshot=await scanOrderEmergencies(undefined,now,data.db as any,value===undefined?env:{...env,DELIVEROO_EMERGENCY_ENABLED:value},{});
  const d=snapshot.rows.find(r=>r.platform==='deliveroo')!;
  assert.equal(d.state,'UNKNOWN');assert.equal(d.reason,'DELIVEROO_EMERGENCY_DISABLED');assert.equal(data.log.enrichment,0);assert.equal(data.log.deliverooReads,1);
  assert.equal(snapshot.rows.find(r=>r.sourceId==='2')!.state,'EMERGENCY');assert.equal(only(emergencyEvents(snapshot),'deliveroo').length,0);
 }
 const on=savedData(()=>drop),snapshot=await scanOrderEmergencies(undefined,now,on.db as any,{...env,DELIVEROO_EMERGENCY_ENABLED:'true'},{});
 assert.equal(snapshot.rows.find(r=>r.platform==='deliveroo')!.state,'EMERGENCY');assert.equal(snapshot.deliverooGuard,'ENABLED');assert.equal(on.log.enrichment,1);
});
test('collection resuming after a gap sends no Deliveroo Telegram message while paused, and none for replayed history after enabling',async()=>{
 const pg=new PGlite(),outbox={query:async(q:any)=>pg.query(q.text,q.values)};let saved:any=null,at=now.getTime();const sent:string[]=[];
 const store:WatchdogStore={async locked(action){return action(saved,async next=>{saved=next;});}};
 const observed=async()=>['talabat','keeta'].map(platform=>({platform,state:'SUCCESS',syncTimestamp:new Date(at).toISOString(),storeCount:10})) as any;
 const history=[...Array(10).fill(5),0,0,0,0,0];
 let flag:string|undefined;
 const run=async(clock:number)=>{at=clock;const data=savedData(()=>history);
  await runWatchdog(store,observed,async text=>{sent.push(text);},()=>at,{deliverooEnabled:flag==='true',
   scan:(old,when)=>scanOrderEmergencies(old,when,data.db as any,{...env,...(flag?{DELIVEROO_EMERGENCY_ENABLED:flag}:{})},{}),
   queue:(next,previous)=>queueEmergencyEvents(next,previous,outbox as any),drain:notify=>drainEmergencyEvents(notify,outbox as any)});};
 const queued=async()=>(await pg.query<any>('SELECT body FROM dashboard_order_emergency_notifications')).rows.map(r=>String(r.body).toLowerCase());
 try{
  await run(at);                                                              // guard off: only the Keeta control is announced
  assert.equal((await queued()).filter(b=>b.includes('deliveroo')).length,0);assert.equal((await queued()).length,1);
  assert.equal(sent.filter(t=>t.toLowerCase().includes('deliveroo')).length,0);assert.equal(sent.length,1);
  assert.equal(saved.orderEmergencies.deliverooGuard,'DISABLED');assert.equal(saved.orderEmergencies.incidents['deliveroo:DELIVEROO;o;1'],undefined);
  await run(at+3_600_000);assert.equal((await queued()).length,1);assert.equal(sent.length,1);   // hourly rescans stay quiet
  flag='true';
  await run(at+3_600_000);                                                    // first enabled scan replays history: visible, silent
  assert.equal(saved.orderEmergencies.rows.find((r:any)=>r.platform==='deliveroo').state,'EMERGENCY');assert.equal(saved.orderEmergencies.incidents['deliveroo:DELIVEROO;o;1'].silent,true);
  await run(at+3_600_000);assert.equal((await queued()).filter(b=>b.includes('deliveroo')).length,0);assert.equal(sent.filter(t=>t.toLowerCase().includes('deliveroo')).length,0);
 }finally{await pg.close();}
});

// ---- Daily Orders: visible, provisional, zero stays distinct from missing --------------------------------------------------
const dailyRoster=[{id:'a',brand:'Kabab Fareej',branch:'Twar',source_type:'performance:talabat',source_id:'1'},{id:'a',brand:'Kabab Fareej',branch:'Twar',source_type:'rating:deliveroo',source_id:'DELIVEROO;5;6'},
 {id:'b',brand:'Kabab Fareej',branch:'Wasl',source_type:'rating:deliveroo',source_id:'DELIVEROO;5;7'},{id:'c',brand:'Kabab Fareej',branch:'Barsha',source_type:'rating:deliveroo',source_id:'DELIVEROO;5;8'},
 {id:'d',brand:'Kabab Fareej',branch:'Mirdif',source_type:'rating:deliveroo',source_id:'DELIVEROO;5;9'}];
const day='2026-12-15',pt=(orders:number|null,complete=true)=>({date:day,orders,complete,sales:null,observedAt:'2026-12-16T06:00:00Z',revision:'1'});
const daily=assemble(day,dailyRoster,[{key:'talabat:1',points:[pt(7)]},{key:'deliveroo:DELIVEROO;5;6',points:[pt(12)]},{key:'deliveroo:DELIVEROO;5;7',points:[pt(0)]},{key:'deliveroo:DELIVEROO;5;8',points:[]},{key:'deliveroo:DELIVEROO;5;9',points:[pt(4,false)]}]);
test('Daily Orders keeps Deliveroo visible but provisional; zero, missing and incomplete stay distinct; other platforms are not labelled',()=>{
 const by=Object.fromEntries(daily.rows.map(r=>[r.branch,r]));
 assert.deepEqual([by.Twar!.counts[0],by.Twar!.counts[3]],[7,12]);assert.deepEqual(by.Twar!.provisional,[false,false,false,true,false,false]);
 assert.equal(by.Wasl!.counts[3],0);assert.equal(by.Wasl!.provisional[3],true);                      // reported zero is shown as zero, marked provisional
 assert.equal(by.Barsha!.counts[3],null);assert.equal(by.Barsha!.provisional[3],false);              // no point: unavailable, not zero
 assert.equal(by.Mirdif!.counts[3],null);assert.equal(by.Mirdif!.provisional[3],false);              // incomplete observation: unavailable
});
test('Daily Orders PDF marks provisional Deliveroo values and explains the mark only when one is shown',()=>{
 const hex=(s:string)=>Buffer.from(s.replaceAll('—','\x97'),'latin1').toString('hex');
 const pdf=dailyPdf(daily).toString('latin1');
 assert.ok(pdf.includes(hex('12*')));assert.ok(pdf.includes(hex('0*')));assert.ok(pdf.includes(hex('*  Provisional, not final: Keeta read before 07:00 Dubai the next day; all Deliveroo values.')));
 const plain=dailyPdf(assemble(day,dailyRoster.slice(0,1),[{key:'talabat:1',points:[pt(7)]}])).toString('latin1');
 assert.ok(!plain.includes(hex('*  Provisional')));
});
test('Daily Orders do not depend on the emergency flag',async()=>{
 const data=savedData(()=>drop),rosterRows=roster.map(r=>({...r,branch:r.display_name}));
 const db={async query(q:any){if(q.text.includes('dashboard_branch_sources'))return {rows:rosterRows};return data.db.query(q);}};
 const at=Date.parse('2026-11-19T06:00:00Z');
 const off=await dailyOrders(env,at,db as any),on=await dailyOrders({...env,DELIVEROO_EMERGENCY_ENABLED:'true'},at,db as any);
 assert.deepEqual(off,on);const row=off.rows.find(r=>r.branch==='Deliveroo One')!;assert.equal(row.counts[3],0);assert.equal(row.provisional[3],true);
});
test('operators see a plain reason for the paused state',()=>{
 for(const file of ['public/order-emergencies.js','public/data-audit.js'])assert.match(fs.readFileSync(file,'utf8'),/DELIVEROO_EMERGENCY_DISABLED:'Deliveroo emergency alerts paused/);
});
