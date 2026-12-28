import test from 'node:test';import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {evaluateEmergencySnapshot,calendarDay,validEmergencySnapshot,type EmergencySnapshot,type OrderSeries} from '../src/services/order-emergency-policy.ts';
import {emergencyEvents,digestEvent,queueEmergencyEvents,drainEmergencyEvents,rollbackGuard} from '../src/services/order-emergency-notifications.ts';
import {alertBody,digestBody,digestDue,digestLimit,pendingZero,volumeBefore,type AlertEvent} from '../src/services/order-alert-policy.ts';
import {runWatchdog,type WatchdogStore} from '../src/services/collector-watchdog.ts';
import {readEmergencySeries} from '../src/services/order-emergency-reader.ts';
import {assemble} from '../src/services/daily-orders.ts';
// Synthetic data only. Day 0 is 2026-11-01; a scan "on day n" runs the next morning at 08:00 Dubai unless stated.
const start='2026-11-01',n=(k:number,v:number)=>Array<number>(k).fill(v),dayAt=(i:number)=>calendarDay(start,i);
const at=(i:number,hour=8,minute=0)=>new Date(Date.parse(dayAt(i+1)+'T00:00:00+04:00')+hour*3600000+minute*60000);
type V=number|null|'pending';
const series=(v:V[],id='1',extra:Partial<OrderSeries>={}):OrderSeries=>({key:'talabat:'+id,platform:'talabat',sourceId:id,branchId:'b'+id,brand:'Test',name:'Test — Branch '+id,lineage:'src',asOf:dayAt(v.length-1),
 points:v.flatMap((x,i)=>x===null?[]:[{date:dayAt(i),orders:x==='pending'?0:x,complete:true,observedAt:at(i,7).toISOString(),revision:'r',...(x==='pending'?{pending:true}:{})}]),...extra});
/** Scans every morning from `from`, like the monitor. Returns every announced transition as TYPE:CHANNEL@day. */
function days(v:V[],from=20,id='1',extra:Partial<OrderSeries>={}){
 let previous:EmergencySnapshot|undefined=evaluateEmergencySnapshot([series(v.slice(0,from),id,extra)],at(from-1));const out:string[]=[],all:AlertEvent[]=[];
 for(let i=from;i<v.length;i++){const s=evaluateEmergencySnapshot([series(v.slice(0,i+1),id,extra)],at(i,11),previous);const e=[...s.alertEvents!,...s.digestItems??[],...(s.digestItems?[]:s.digest!.items.filter(x=>!previous!.digest?.items.some(y=>y.id===x.id)))];
  for(const x of e)if(!all.some(y=>y.id===x.id)){out.push(x.type+':'+x.channel+'@'+(Date.parse(x.date)-Date.parse(start))/864e5+(x.ended?'-ended':''));all.push(x);}previous=JSON.parse(JSON.stringify(s)) as EmergencySnapshot;}
 return {out,all,last:previous!};
}
test('volume class: 28 earlier days, 14 valid at least, the day itself never counts',()=>{
 const m=(v:V[])=>new Map(v.flatMap((x,i)=>typeof x==='number'?[[dayAt(i),x] as [string,number]]:[]));
 assert.deepEqual(volumeBefore(m(n(13,20)),dayAt(13)),{validDays:13,mean:null,small:false,regular:false});
 assert.equal(volumeBefore(m(n(14,9)),dayAt(14)).small,true);assert.equal(volumeBefore(m(n(14,10)),dayAt(14)).small,false);
 assert.equal(volumeBefore(m([...n(20,100),...n(28,9)]),dayAt(48)).mean,9);
 assert.equal(volumeBefore(m([...n(18,3),0,0]),dayAt(20)).regular,true);assert.equal(volumeBefore(m([...n(17,3),0,0,0]),dayAt(20)).regular,false);
 assert.equal(volumeBefore(m([...n(20,12),0]),dayAt(20)).small,false);
});
test('small branches go to the digest; larger and unknown-volume branches keep their own message',()=>{
 assert.deepEqual(days([...n(20,6),1]).out,['OPEN:DIGEST@20']);assert.deepEqual(days([...n(20,12),1]).out,['OPEN:ALERT@20']);
 const unknown=days([...n(9,6),1],9);assert.deepEqual(unknown.out,['OPEN:ALERT@9']);assert.match(alertBody(unknown.all[0]!),/نامعلوم است \(9 روز معتبر/);
});
test('rule A: 49% keeps the outage open, 50% ends it; a new drop within seven days is announced against the kept baseline',()=>{
 assert.deepEqual(days([...n(20,100),10,49,50]).out,['OPEN:ALERT@20','EXIT:ALERT@22']);
 const r=days([...n(20,12),1,1,1,1,1,6,1,1]);assert.deepEqual(r.out,['OPEN:ALERT@20','EXIT:ALERT@25','REDROP:ALERT@26']);assert.equal(r.all[2]!.baseline,12);
 // Today's screen alone would call that day low volume; the dashboard row follows the announced incident.
 assert.deepEqual([r.last.rows[0]!.state,r.last.rows[0]!.baselineAverage,r.last.rows[0]!.startDate,r.last.rows[0]!.consecutiveDays],['EMERGENCY',12,dayAt(26),2]);
 assert.deepEqual(days([...n(20,12),1,6,...n(7,3),1]).out,['OPEN:ALERT@20','EXIT:ALERT@21']); // day 8 after the exit: kept baseline is gone
 assert.deepEqual(days([...n(20,12),1,6,...n(6,3),1]).out,['OPEN:ALERT@20','EXIT:ALERT@21','REDROP:ALERT@28']);
 const partial=days([...n(20,100),10,30]).last.rows[0]!;assert.deepEqual([partial.state,partial.reason],['NORMAL','EXITED_EMERGENCY_THRESHOLD']);
});
test('dashboard and message show the same baseline for a repeated drop',()=>{
 // Seven complete days before the second drop have a mean of 9, but the kept baseline is 12.
 const {all,last}=days([...n(20,12),1,8,9,9,1]);const row=last.rows[0]!,event=all.at(-1)!;
 assert.equal(event.type,'REDROP');assert.equal(event.baseline,12);assert.equal(row.state,'EMERGENCY');assert.equal(row.baselineAverage,12);assert.equal(row.startDate,event.start);
});
test('two consecutive confirmed zeros at a small regular branch: one own message per run of zeros',()=>{
 assert.deepEqual(days([...n(20,3),0,0,0,0]).out,['ZERO2:ALERT@21']);assert.deepEqual(days([...n(20,6),0,0]).out,['OPEN:DIGEST@20','ZERO2:ALERT@21']);
 for(const v of [[...n(20,3),0],[...n(20,3),0,null,0],[...n(20,3),0,'pending',0],[...n(10,3).flatMap(x=>[x,0]),2,0,0],[...n(13,3),0,0]] as V[][])assert.deepEqual(days(v,13).out,[]);
 assert.deepEqual(days([...n(20,12),0,0]).out,['OPEN:ALERT@20']);
 assert.deepEqual(days([...n(20,3),0,0,...n(28,3),0,0]).out,['ZERO2:ALERT@21','ZERO2:ALERT@51']);
});
test('missing, partial, unconfirmed, duplicate and pending days are neither zero, nor valid, nor recovery',()=>{
 assert.deepEqual(days([...n(20,12),null,null]).out,[]);assert.deepEqual(days([...n(20,12),'pending','pending']).out,[]);
 assert.deepEqual(days([...n(20,12),1,null,1]).out,['OPEN:ALERT@20']);
 const row=days([...n(20,12),'pending']).last.rows[0]!;assert.deepEqual([row.state,row.reason,row.currentOrders],['UNKNOWN','ZERO_PENDING',null]);
 const s=series([...n(20,12),0]);for(const change of [{complete:false},{orders:null}]){const c=structuredClone(s);Object.assign(c.points.at(-1)!,change);assert.deepEqual(evaluateEmergencySnapshot([c],at(20)).alertEvents,[]);}
 const twice=structuredClone(s);twice.points.push({...twice.points.at(-1)!});assert.deepEqual(evaluateEmergencySnapshot([twice],at(20)).alertEvents,[]);
 assert.deepEqual(days([...n(12,6),'pending',...n(7,6),1]).out,['OPEN:DIGEST@20']); // 19 valid days still classify the volume
});
test('Keeta: a card zero or a zero read before 07:00 is pending; an explicit later zero and any positive count are values',()=>{
 const p=(orders:number|null,evidence:unknown,hour:number,platform:'keeta'|'talabat'='keeta')=>pendingZero(platform,orders,evidence,dayAt(0),at(0,hour).toISOString());
 assert.deepEqual([p(0,'STORE_ORDER_CARD',8),p(0,'BRAND_RANK',6),p(0,'BRAND_RANK',7),p(3,'STORE_ORDER_CARD',8),p(null,'MISSING_ROW',8),p(0,null,1,'talabat')],[true,true,false,false,false,false]);
});
test('the reader marks pending zeros for alerts only; the daily report still shows the saved zero as before',async()=>{
 const roster=['1','2'].map(id=>({source_type:'performance:keeta',source_id:id,id:'b'+id,canonical_key:'k'+id,brand:'Test',display_name:'Test — '+id})),day=dayAt(20);
 const row=(id:string,orders:string,evidence:string)=>({source_id:id,lineage:'acc',anchor:day,date:day,observed_at:at(20,8),revision:'r',complete:true,orders,sales:null,evidence,context:null});
 const db={query:async(q:any)=>({rows:q.text.includes('dashboard_branch_sources')?roster:q.text.includes('keeta_performance')?[row('1','9','BRAND_RANK'),row('2','0','STORE_ORDER_CARD')]:[]})} as any;
 const {series:read}=await readEmergencySeries(db,at(20,10),{},1);assert.deepEqual(read.map(s=>s.points[0]!.pending),[undefined,true]);
 const pdf=assemble(day,roster.map(r=>({id:r.id,brand:r.brand,branch:r.display_name,source_type:r.source_type,source_id:r.source_id})),read);assert.deepEqual(pdf.rows.map(r=>r.counts[1]),[9,0]);
});
test('an outage that is over when first seen is digest-only; a running one is still announced',()=>{
 const quiet=evaluateEmergencySnapshot([series(n(20,12)),series(n(20,12),'9')],at(19));
 const over=evaluateEmergencySnapshot([series([...n(20,12),1,1,12,12]),series(n(24,12),'9')],at(23),quiet);
 assert.deepEqual(over.alertEvents,[]);assert.deepEqual(over.digest!.items.map(e=>[e.type,e.channel,e.date,e.ended]),[['OPEN','DIGEST',dayAt(20),dayAt(22)]]);
 const running=evaluateEmergencySnapshot([series([...n(20,12),1,1,1,1]),series(n(24,12),'9')],at(23),quiet);assert.deepEqual(running.alertEvents!.map(e=>[e.type,e.start]),[['OPEN',dayAt(20)]]);
});
test('two zeros first seen after orders returned are digest-only; first seen while still at zero they alert, even across a missing day',()=>{
 const quiet=evaluateEmergencySnapshot([series(n(20,3)),series(n(20,3),'9')],at(19)),scan=(v:V[])=>evaluateEmergencySnapshot([series(v),series(n(v.length,3),'9')],at(v.length-1),quiet);
 const over=scan([...n(20,3),0,0,4]);assert.deepEqual(over.alertEvents,[]);assert.deepEqual(over.digest!.items.map(e=>[e.type,e.channel]),[['ZERO2','DIGEST']]);
 assert.deepEqual(scan([...n(20,3),0,0,null,0]).alertEvents!.map(e=>[e.type,e.start]),[['ZERO2',dayAt(20)]]);
});
test('a branch switched off and on again never gets its own message for an outage that already ended',()=>{
 let s=evaluateEmergencySnapshot([series(n(20,12)),series(n(20,12),'9')],at(19));
 for(let i=20;i<26;i++)s=evaluateEmergencySnapshot([series(n(i+1,12),'9')],at(i),s);assert.equal(s.rows.length,1);assert.ok(s.alerts!['talabat:1']);
 const again=evaluateEmergencySnapshot([series([...n(20,12),0,0,0,12,12,12,12]),series(n(27,12),'9')],at(26),s);
 assert.deepEqual(again.alertEvents,[]);assert.deepEqual(again.digest!.items.map(e=>[e.start,e.ended]),[[dayAt(20),dayAt(23)]]);
});
test('first scan after release: past outages stay unannounced, an already announced one is not repeated, a running one is',()=>{
 const past=evaluateEmergencySnapshot([series([...n(15,12),1,1,12,12,12])],at(19));assert.deepEqual([past.alertEvents,past.digest!.items],[[],[]]);
 const old=evaluateEmergencySnapshot([series([...n(20,12),1])],at(20));for(const k of ['alerts','alertEvents','digest'] as const)delete old[k];assert.ok(old.incidents['talabat:1']);
 const upgraded=evaluateEmergencySnapshot([series([...n(20,12),1,1])],at(21),old);assert.deepEqual(upgraded.alertEvents,[]);assert.equal(upgraded.alerts!['talabat:1']!.open!.start,dayAt(20));
 const back=evaluateEmergencySnapshot([series([...n(20,12),1,1,12])],at(22),upgraded);assert.deepEqual(back.alertEvents!.map(e=>e.type),['EXIT']);
 const hidden=evaluateEmergencySnapshot([series([...n(20,12),1])],at(20),{...old,incidents:{}});assert.deepEqual(hidden.alertEvents!.map(e=>e.type),['OPEN']);
});
test('a source first seen after the first scan does not announce its past; a running outage is announced once',()=>{
 const first=evaluateEmergencySnapshot([series(n(30,12),'9')],at(29)),late=(v:V[],p=first)=>evaluateEmergencySnapshot([series(v),series(n(v.length,12),'9')],at(v.length-1,11),p);
 const past=late([...n(12,12),0,0,12,...n(16,12)]);assert.deepEqual([past.alertEvents,past.digestItems??[],past.digest!.items],[[],[],[]]);
 const zeros=late([...n(20,3),0,0,...n(9,3)]);assert.deepEqual([zeros.alertEvents,zeros.digestItems??[],zeros.digest!.items],[[],[],[]]);
 const running=late([...n(30,12),1]);assert.deepEqual(running.alertEvents!.map(e=>[e.type,e.start]),[['OPEN',dayAt(30)]]);
 // Its evidence was missing in the first scan, but the earlier rules had already announced the outage.
 const old=evaluateEmergencySnapshot([series([...n(29,12),1])],at(29));const kept={...first,incidents:{...first.incidents,...old.incidents}};
 assert.deepEqual(late([...n(29,12),1,1],kept).alertEvents,[]);assert.deepEqual(late([...n(29,12),1,12],kept).alertEvents!.map(e=>e.type),[]);
});
test('revised and late days: one identity per outage, a withdrawn drop is corrected once, a revised baseline is recalculated',()=>{
 const base=evaluateEmergencySnapshot([series(n(20,12))],at(19)),open=evaluateEmergencySnapshot([series([...n(20,12),1])],at(20),base);
 const same=evaluateEmergencySnapshot([series([...n(20,12),1])],at(20,9),open);assert.deepEqual(same.alertEvents,[]);
 const fixed=evaluateEmergencySnapshot([series([...n(20,12),11])],at(20,10),open);assert.deepEqual(fixed.alertEvents!.map(e=>e.type),['CORRECTED']);assert.equal(fixed.alerts!['talabat:1']!.open,undefined);
 assert.deepEqual(evaluateEmergencySnapshot([series([...n(20,12),11])],at(20,11),fixed).alertEvents,[]);
 // Day 20 arrives after day 21 has been announced? Without day 20 there is no complete baseline, so only the late scan opens it.
 const gap=evaluateEmergencySnapshot([series([...n(20,12),null,1])],at(21),base);assert.deepEqual(gap.alertEvents,[]);
 const late=evaluateEmergencySnapshot([series([...n(20,12),1,1])],at(21,9),gap);assert.deepEqual(late.alertEvents!.map(e=>[e.type,e.start]),[['OPEN',dayAt(20)]]);
 const higher=evaluateEmergencySnapshot([series([...n(13,12),...n(7,14),1])],at(20,9),open);assert.deepEqual(higher.alertEvents,[]);assert.deepEqual([higher.alerts!['talabat:1']!.open!.total,higher.alerts!['talabat:1']!.open!.start],[98,dayAt(20)]);
 const partial=series([...n(13,12),...n(7,14),1]);partial.points.splice(15,1);assert.equal(evaluateEmergencySnapshot([partial],at(20,9),open).alerts!['talabat:1']!.open!.total,84);
});
test('a failed read or stale report changes nothing; damaged saved state only resets that source',()=>{
 const open=evaluateEmergencySnapshot([series([...n(20,12),1])],at(20),evaluateEmergencySnapshot([series(n(20,12))],at(19)));
 const failed=evaluateEmergencySnapshot([{...series([]),asOf:null,error:'DAILY_EVIDENCE_READ_FAILED'}],at(21),open);assert.deepEqual([failed.alertEvents,failed.alerts],[[],open.alerts]);
 const broken=structuredClone(open) as any;broken.alerts['talabat:1'].open.total='x';broken.digest={last:5};assert.ok(validEmergencySnapshot(broken));
 assert.equal(evaluateEmergencySnapshot([series([...n(20,12),1,1])],at(21),broken).alerts!['talabat:1']!.open!.total,84);
});
const small=(k:number,v:V[])=>Array.from({length:k},(_,i)=>series(v,String(i+1)));
test('digest: from 10:30 Dubai, once a day, only with a drop; recoveries wait',()=>{
 const base=evaluateEmergencySnapshot(small(2,n(20,6)),at(19,11));assert.equal(base.digest!.last,dayAt(20));
 const early=evaluateEmergencySnapshot(small(2,[...n(20,6),1]),at(20,10,29),base);assert.equal(early.digestItems,undefined);assert.equal(early.digest!.items.length,2);
 const due=evaluateEmergencySnapshot(small(2,[...n(20,6),1]),at(20,10,30),early);assert.equal(due.digestItems!.length,2);assert.deepEqual(due.digest,{last:dayAt(21),items:[]});
 const after=evaluateEmergencySnapshot([series([...n(20,6),1]),series([...n(20,6),1],'2'),series([...n(20,6),1],'3')],at(20,12),due);assert.equal(after.digestItems,undefined);assert.equal(after.digest!.items.length,1);
 const recovery=evaluateEmergencySnapshot(small(2,[...n(20,6),1,6]),at(21,11),due);assert.equal(recovery.digestItems,undefined);assert.equal(recovery.digest!.items.length,2);
 assert.equal(digestDue(undefined,at(20,10,29)),false);assert.equal(digestDue(undefined,at(20,10,30)),true);
});
const outbox=async(run:(db:any,rows:()=>Promise<{id:string;body:string;status:string}[]>)=>Promise<void>)=>{const pg=new PGlite();try{await run({query:async(q:any)=>pg.query(q.text,q.values)},async()=>(await pg.query<any>('SELECT id,body,status FROM dashboard_order_emergency_notifications ORDER BY created_at,id')).rows);}finally{await pg.close();}};
test('no duplicates when a scan is repeated or its state was not saved; nothing new is lost',()=>outbox(async(db,rows)=>{
 const v=[...n(20,6),1] as V[],big=(x:V[])=>series(x,'8'),before=evaluateEmergencySnapshot([...small(2,n(20,6)),big(n(20,12))],at(19,9));
 const waiting=evaluateEmergencySnapshot([...small(2,v),big([...n(20,12),1])],at(20,9),before);await queueEmergencyEvents(waiting,before,db);assert.equal((await real(rows)).length,1);
 const first=evaluateEmergencySnapshot([...small(2,v),big([...n(20,12),1])],at(20,10,30),waiting);await queueEmergencyEvents(first,waiting,db);assert.equal((await real(rows)).length,2);
 // The save failed after queueing: the same previous state is scanned again, now with one more branch.
 const retry=evaluateEmergencySnapshot([...small(2,v),series(v,'3'),big([...n(20,12),1])],at(20,10,45),waiting);await queueEmergencyEvents(retry,waiting,db);
 assert.equal((await real(rows)).length,2);assert.deepEqual(retry.digest!.items.map(e=>e.key),['talabat:3']);assert.equal(retry.digest!.last,dayAt(21));
}));
test('a digest queued by a check whose state was lost does not list its items again the next day',()=>outbox(async(db,rows)=>{
 const v=[...n(20,6),1] as V[],before=evaluateEmergencySnapshot(small(2,n(20,6)),at(19,9));
 // Both drops are discovered by the very check that builds the digest, so the earlier state has never heard of them.
 const lost=evaluateEmergencySnapshot(small(2,v),at(20,10,30),before);await queueEmergencyEvents(lost,before,db);assert.equal(lost.digestItems!.length,2);
 const retry=evaluateEmergencySnapshot([...small(2,v),series(v,'3')],at(20,10,45),before);await queueEmergencyEvents(retry,before,db);
 assert.equal((await real(rows)).length,1);assert.deepEqual(retry.digest!.items.map(e=>e.key),['talabat:3']);
}));
test('delivery: an uncertain send is never repeated, a long digest is sent alone, every message fits Telegram',()=>outbox(async(db,rows)=>{
 const first=evaluateEmergencySnapshot([...small(80,n(20,6)),...Array.from({length:3},(_,i)=>series(n(20,12),'b'+i))],at(19,9));
 const s=evaluateEmergencySnapshot([...small(80,[...n(20,6),1]),...Array.from({length:3},(_,i)=>series([...n(20,12),1],'b'+i))],at(20,11),first);await queueEmergencyEvents(s,first,db);
 const digest=digestEvent(s)!;assert.ok(digest.body.length<=digestLimit);assert.match(digest.body,/مورد دیگر در داشبورد/);assert.equal((await real(rows)).length,4);
 const sent:string[]=[];let more=true;while(more)more=(await drainEmergencyEvents(async t=>{sent.push(t);},db)).pending;
 assert.ok(sent.length>=2);assert.ok(sent.every(t=>t.length<=4096));assert.equal(sent.filter(t=>t.includes('خلاصهٔ روزانه')).length,1);assert.ok((await rows()).every(r=>r.status==='SENT'));
 const back=evaluateEmergencySnapshot([series([...n(20,12),1,12],'b0')],at(21,9),s);await queueEmergencyEvents(back,s,db);let tries=0;
 const failed=await drainEmergencyEvents(async()=>{tries++;throw Error('timeout');},db);assert.equal(failed.uncertain,true);await drainEmergencyEvents(async()=>{tries++;},db);assert.equal(tries,1);
}));
test('watchdog scans at digest time even when the hourly scan is not due, once; a failed scan leaves the digest due',async()=>{
 let saved:any=null,clock=at(20,10,0).getTime(),scans=0,fail=false;const store:WatchdogStore={async locked(action){return action(saved,async next=>{saved=structuredClone(next);});}};
 const hooks={scan:async(previous:EmergencySnapshot|undefined,now:Date)=>{scans++;if(fail)throw Error('x');return evaluateEmergencySnapshot([series(n(21,6))],now,previous);},queue:async()=>{},drain:async()=>({sent:0,pending:false})};
 const tick=(minute:number)=>{clock=at(20,10,minute).getTime();return runWatchdog(store,async()=>[],async()=>{},()=>clock,hooks);};
 await tick(0);await tick(15);assert.equal(scans,1);fail=true;await tick(31);assert.equal(scans,2);assert.notEqual(saved.orderEmergencies.digest.last,dayAt(21));fail=false;await tick(46);await tick(59);assert.equal(scans,3);assert.equal(saved.orderEmergencies.digest.last,dayAt(21));
});
test('state survives JSON storage, stays small, and older code can still read the snapshot',()=>{
 const s=days([...n(20,6),1,1,1,6,1]).last;assert.ok(validEmergencySnapshot(JSON.parse(JSON.stringify(s))));
 assert.ok(JSON.stringify(s.alerts).length<2500);assert.equal(emergencyEvents({...s,alertEvents:[{...days([...n(20,12),1]).all[0]!,platform:'deliveroo'}],deliverooGuard:'DISABLED'}).length,0);
 assert.ok(digestBody(dayAt(25),days([...n(20,6),1,6,1]).all).includes('افت دوباره'));
});
// The identity the released code queues for every open drop it sees (8599b46, emergencyEvents).
const released=(s:EmergencySnapshot,type:'OPEN'|'EXIT')=>s.rows.filter(r=>r.state===(type==='OPEN'?'EMERGENCY':'NORMAL')).map(r=>createHash('sha256').update(JSON.stringify([r.key,r.branchId,type==='OPEN'?r.startDate:s.incidents[r.key]?.startDate,type])).digest('hex'));
const real=async(rows:()=>Promise<{id:string;body:string;status:string}[]>)=>(await rows()).filter(r=>r.body!==rollbackGuard);
test('rollback guard: a delivered drop is not announced again; one still waiting for the digest is',()=>outbox(async(db,rows)=>{
 const before=evaluateEmergencySnapshot(small(1,n(20,6)),at(19,9)),waiting=evaluateEmergencySnapshot(small(1,[...n(20,6),1]),at(20,9),before);
 await queueEmergencyEvents(waiting,before,db);assert.equal((await rows()).length,0,'not told yet, so the earlier code may still announce it');
 const sent=evaluateEmergencySnapshot(small(1,[...n(20,6),1]),at(20,10,30),waiting);await queueEmergencyEvents(sent,waiting,db);await queueEmergencyEvents(sent,waiting,db);
 const all=await rows();assert.equal((await real(rows)).length,1);assert.equal(all.length,2);
 assert.ok(released(sent,'OPEN').every(id=>all.some(r=>r.id===id&&r.status==='SENT')));
 let delivered=0;await drainEmergencyEvents(async t=>{delivered++;assert.doesNotMatch(t,/ROLLBACK/);},db);await drainEmergencyEvents(async()=>{delivered++;},db);assert.equal(delivered,1);
}));
test('rollback guard: own alerts and recoveries are untouched, a repeated drop is marked, a real message replaces a marker',()=>outbox(async(db,rows)=>{
 const v=[...n(20,12),1] as V[],before=evaluateEmergencySnapshot([series(n(20,12))],at(19,9)),open=evaluateEmergencySnapshot([series(v)],at(20,9),before);
 await queueEmergencyEvents(open,before,db);assert.deepEqual((await rows()).map(r=>r.status),['PENDING']);
 // A marker left earlier for the identity of a real message gives way to it.
 await db.query({text:"UPDATE dashboard_order_emergency_notifications SET body=$1,status='SENT'",values:[rollbackGuard]});await queueEmergencyEvents(open,before,db);
 assert.deepEqual((await rows()).map(r=>[r.status,r.body!==rollbackGuard]),[['PENDING',true]]);
 const back=evaluateEmergencySnapshot([series([...v,12])],at(21,9),open);await queueEmergencyEvents(back,open,db);
 assert.equal((await real(rows)).length,2);const marked=new Set((await rows()).filter(r=>r.body===rollbackGuard).map(r=>r.id));assert.ok(released(back,'EXIT').length&&released(back,'EXIT').every(id=>!marked.has(id)),'a recovery is never marked');
 const again=evaluateEmergencySnapshot([series([...v,12,1])],at(22,9),back);await queueEmergencyEvents(again,back,db);
 assert.equal((await real(rows)).length,3);const ids=(await rows()).map(r=>r.id);assert.ok(released(again,'OPEN').every(id=>ids.includes(id)),'the repeated drop is also marked under the earlier identity');
}));
test('rollback guard: drops a full digest only counted stay unmarked in later scans',()=>outbox(async(db,rows)=>{
 const many=(v:V[])=>small(80,v),before=evaluateEmergencySnapshot(many(n(20,6)),at(19,9)),sent=evaluateEmergencySnapshot(many([...n(20,6),1]),at(20,11),before);
 await queueEmergencyEvents(sent,before,db);const named=(await rows()).filter(r=>r.body===rollbackGuard).length;assert.ok(named>0&&named<80);
 const later=evaluateEmergencySnapshot(many([...n(20,6),1]),at(20,13),sent);await queueEmergencyEvents(later,sent,db);
 assert.equal((await rows()).filter(r=>r.body===rollbackGuard).length,named);assert.equal(later.digest!.unnamed!.length,80-named);
}));
