import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {evaluateEmergencySnapshot,calendarDay} from '../src/services/order-emergency-policy.ts';import {validateOperations} from '../src/services/deliveroo-operations-model.ts';import {readDeliverooOperations} from '../src/services/deliveroo-operations.ts';import {deliverooLens} from '../src/services/lens.ts';
const load=(days:7|30)=>JSON.parse(fs.readFileSync(`tests/fixtures/operations-${days}.json`,'utf8'));
const row=(s:any,id:string)=>s.rows.find((r:any)=>r.storeId===id);
const without=(s:any,id:string,...names:string[])=>{const r=row(s,id);r.metrics=r.metrics.filter((m:any)=>!names.includes(m.name));return s;};
const db=(payload:any)=>({query:async()=>({rows:[{payload}]})});
const RATINGS=['order_rating','order_rating_benchmark'];
test('existing nine-metric snapshots remain valid and keep every metric',()=>{for(const d of [7,30] as const){const v=validateOperations(load(d));assert.ok(v.rows.every((r:any)=>r.metrics.length===9));}});
test('the two rating metrics may be absent together or independently, store by store (621364 in the D3 run had neither)',()=>{
 for(const names of [RATINGS,['order_rating'],['order_rating_benchmark']]){const v=validateOperations(without(load(7),'621364',...names));assert.equal(row(v,'621364').metrics.length,9-names.length);assert.equal(row(v,'621382').metrics.length,9);}
 let s=load(30);for(const r of s.rows)r.metrics=r.metrics.filter((m:any)=>!RATINGS.includes(m.name));assert.ok(validateOperations(s).rows.every((r:any)=>r.metrics.length===7));
});
test('absent ratings are never turned into zero',()=>{const v=validateOperations(without(load(7),'621364',...RATINGS));assert.equal(row(v,'621364').metrics.find((m:any)=>RATINGS.includes(m.name)),undefined);});
test('every mandatory metric is still required, by exact identity',()=>{
 const mandatory=['total_orders','total_delivered_orders','total_rejected_orders','wait_time_past_target_5min_cnt','prep_time','prep_time_benchmark','wait_time_past_target_sum'];
 for(const name of mandatory)assert.throws(()=>validateOperations(without(load(7),'621364',name)),/OPERATIONS_INVALID/,name);
 assert.throws(()=>validateOperations(without(load(7),'621364',...mandatory)),/OPERATIONS_INVALID/);
 // swapping a mandatory metric for a rating cannot keep the count at nine or seven
 const s=load(7);const r=row(s,'621364');r.metrics=r.metrics.filter((m:any)=>m.name!=='prep_time');assert.equal(r.metrics.length,8);assert.throws(()=>validateOperations(s),/OPERATIONS_INVALID/);
});
test('duplicate, unexpected, malformed or oversized metric lists are rejected',()=>{
 const dup=load(7);const r=row(dup,'621364');r.metrics=[...r.metrics.filter((m:any)=>m.name!=='order_rating'),structuredClone(r.metrics.find((m:any)=>m.name==='total_orders'))];assert.throws(()=>validateOperations(dup),/OPERATIONS_INVALID/);
 const extra=load(7);row(extra,'621364').metrics.push({...structuredClone(row(extra,'621364').metrics[0]),name:'surprise_metric'});assert.throws(()=>validateOperations(extra),/OPERATIONS_INVALID/);
 const swapped=without(load(7),'621364','order_rating');row(swapped,'621364').metrics.push({...structuredClone(row(swapped,'621364').metrics[0]),name:'order_rating_extra'});assert.throws(()=>validateOperations(swapped),/OPERATIONS_INVALID/);
 for(const bad of [null,undefined,'x',7,{}]){const s=load(7);row(s,'621364').metrics.push(bad);assert.throws(()=>validateOperations(s),/^Error: OPERATIONS_INVALID$/);}
 const none=load(7);row(none,'621364').metrics=[];assert.throws(()=>validateOperations(none),/OPERATIONS_INVALID/);
 const notArray=load(7);row(notArray,'621364').metrics={};assert.throws(()=>validateOperations(notArray),/OPERATIONS_INVALID/);
});
test('present ratings are still validated',()=>{const s=load(7);row(s,'621364').metrics.find((m:any)=>m.name==='order_rating').total=6;assert.throws(()=>validateOperations(s),/OPERATIONS_INVALID/);const t=load(7);row(t,'621364').metrics.find((m:any)=>m.name==='order_rating').total=null;assert.throws(()=>validateOperations(t),/OPERATIONS_INVALID/);});
test('sparse, empty, null and zero order series stay valid and distinct (778123, 621379 and real zeros)',()=>{
 const s=load(7);const empty=row(s,'621364').metrics.find((m:any)=>m.name==='total_orders');empty.series=[];empty.total=0;
 const sparse=row(s,'621382').metrics.find((m:any)=>m.name==='total_orders');sparse.series=sparse.series.slice(0,2);
 const nulls=row(s,'621377').metrics.find((m:any)=>m.name==='total_orders');nulls.series=nulls.series.map((p:any,i:number)=>i===nulls.series.length-1?{...p,value:null}:p);
 const zero=row(s,'621376').metrics.find((m:any)=>m.name==='total_orders');zero.series=zero.series.map((p:any,i:number)=>i===zero.series.length-1?{...p,value:0}:p);
 const v=validateOperations(s);const orders=(id:string)=>row(v,id).metrics.find((m:any)=>m.name==='total_orders');
 assert.deepEqual(orders('621364').series,[]);assert.equal(orders('621382').series.length,2);assert.equal(orders('621377').series.at(-1).value,null);assert.equal(orders('621376').series.at(-1).value,0);
});
test('malformed values and window violations are rejected',()=>{
 const check=(edit:(s:any)=>void)=>{const s=load(7);edit(s);assert.throws(()=>validateOperations(s),/OPERATIONS_INVALID/);};
 check(s=>{row(s,'621364').metrics.find((m:any)=>m.name==='total_orders').series[0].value='12.0';});
 check(s=>{row(s,'621364').metrics.find((m:any)=>m.name==='total_orders').series[0].value=-1;});
 check(s=>{row(s,'621364').metrics.find((m:any)=>m.name==='total_orders').total=12.5;});
 check(s=>{row(s,'621364').metrics.find((m:any)=>m.name==='total_orders').total=-1;});
 check(s=>{row(s,'621364').metrics.find((m:any)=>m.name==='total_orders').total='12';});
 check(s=>{const m=row(s,'621364').metrics.find((m:any)=>m.name==='total_orders');m.series.push({...m.series.at(-1)});});
 check(s=>{s.rows.pop();});
 check(s=>{s.rows[1].storeId=s.rows[0].storeId;});
 check(s=>{s.rows[0].endDate='2026-01-01';});
});
test('the read model exposes a store without ratings and the whole snapshot is not rejected',async()=>{
 const data=await readDeliverooOperations(7,db(without(load(7),'621364',...RATINGS)));assert.equal(data.state,'SUCCESS');assert.equal(data.snapshot.rows.length,16);assert.equal(row(data.snapshot,'621364').metrics.length,7);
});
test('branch lens is unaffected by absent ratings and does not invent them',()=>{
 const data:any={state:'SUCCESS',snapshot:validateOperations(without(load(7),'621364',...RATINGS))};
 const lens=deliverooLens({...data,snapshot:{...data.snapshot,rows:data.snapshot.rows.map((r:any)=>({...r,brand:'B',location:'L',storeName:'B — L'}))}});
 assert.equal(lens.state,'SUCCESS');assert.equal(lens.rows.length,16);assert.ok(lens.rows.every((r:any)=>!JSON.stringify(r).includes('order_rating')));
});
function ui(){
 const body=fs.readFileSync('public/deliveroo-operations.js','utf8'),main:any={innerHTML:'',dataset:{},querySelector:()=>null,querySelectorAll:()=>[]};
 const context:any={main,window:{innerWidth:1280},BranchLabels:{branch:(v:any)=>v},document:{getElementById:()=>null},refreshState:{querySelector:()=>({})},escapeHtml:(v:any)=>String(v??'').replace(/[<>&"]/g,(c:string)=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[c])),ago:()=>'',Intl,Date,console};vm.createContext(context);vm.runInContext(body,context);return {main,context};
}
async function paint(snapshot:any,branch:string,days=7){const {main,context}=ui();context.data=await readDeliverooOperations(days,db(snapshot));context.days=days;vm.runInContext(`deliverooOperationsState.cache=data;deliverooOperationsState.days=days;deliverooOperationsState.branch='${branch}';paintDeliverooOperations();`,context);return main.innerHTML;}
test('UI renders a branch without ratings as unavailable, never zero, and all-branch view still paints',async()=>{
 const s=without(load(7),'621364',...RATINGS);const one=await paint(s,'621364');
 assert.match(one,/Period rating<\/span><strong class="kpi-value">—<\/strong><p class="perf-card-note">Not reported by the source for this branch/);assert.match(one,/Zone period rating<\/span><strong class="kpi-value">—<\/strong>/);assert.doesNotMatch(one,/NaN|undefined/);
 const all=await paint(s,'');assert.ok(all.includes('Operations'));assert.doesNotMatch(all,/NaN|undefined/);
 const full=await paint(load(7),'621364');assert.doesNotMatch(full,/Not reported by the source/);assert.match(full,/Period rating<\/span><strong class="kpi-value">[0-9]/);
});
test('UI marks service values from unverified source periods and leaves verified ones plain',async()=>{
 const s=load(7);for(const r of s.rows)r.servicePeriodVerified=false;let html=await paint(s,'');assert.equal(html.split('source period not verified').length-1,5);   // rejected, cancelled, late prepared, inaccurate, item claims
 for(const r of s.rows)r.servicePeriodVerified=true;html=await paint(s,'');assert.doesNotMatch(html,/source period not verified/);
});
// Downstream shapes of the snapshot the fixed collector will save (D3 findings), through the emergency/Daily Orders policy.
test('emergency policy on D3-shaped Deliveroo series: absent is unknown, sparse is insufficient, an explicit zero after a strong baseline is an emergency',()=>{
 const now=new Date('2026-12-21T06:00:00Z'),expected='2026-12-20';
 const pt=(date:string,orders:number|null)=>({date,orders,sales:null,complete:true,observedAt:'2026-12-21T05:00:00.000Z',revision:'r1'});
 const mk=(id:string,points:any[])=>({key:'deliveroo:'+id,platform:'deliveroo' as const,sourceId:id,branchId:id,brand:'B',name:id,lineage:'deliveroo',loadedFrom:calendarDay(expected,-29),asOf:points.length?points.map(p=>p.date).sort().at(-1)!:null,points});
 const history=(last:number)=>[...Array.from({length:29},(_,i)=>pt(calendarDay(expected,i-29),40)),pt(expected,last)];
 const rows=evaluateEmergencySnapshot([mk('778123',[]),mk('621379',[pt(calendarDay(expected,-1),40),pt(expected,40)]),mk('positive',history(35)),mk('zero',history(0))],now,undefined,{},undefined,{deliverooEmergency:true}).rows;
 const state=(id:string)=>rows.find(r=>r.sourceId===id)!;
 assert.equal(state('778123').state,'UNKNOWN');assert.equal(state('778123').currentOrders,null);          // never zero
 assert.equal(state('621379').state,'INSUFFICIENT');                                                      // sparse history never alarms or normalises
 assert.equal(state('positive').state,'NORMAL');
 assert.equal(state('zero').state,'EMERGENCY');                                                           // RISK: a provisional explicit zero would alert once saved
});
