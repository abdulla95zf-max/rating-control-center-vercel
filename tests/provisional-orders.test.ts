import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {provisionalOrderDay} from '../src/services/provisional-orders.ts';
import {assemble} from '../src/services/daily-orders.ts';
import {dailyPdf} from '../src/services/daily-pdf.ts';
import {validatedDailySeries} from '../src/services/order-emergency-reader.ts';
import {dailyAudit,evaluateEmergencySnapshot,calendarDay,type OrderSeries} from '../src/services/order-emergency-policy.ts';
import {readDataAudit} from '../src/services/data-audit.ts';
import {readKeetaGrowth} from '../src/services/growth.ts';
import {scopeKeetaSnapshot} from '../src/services/keeta-snapshot-scope.ts';
import {pendingZero} from '../src/services/order-alert-policy.ts';

const day='2026-12-15',late='2026-12-16T03:00:00Z',early='2026-12-16T02:59:59Z'; // 07:00 and just before, in Dubai
const point=(orders:number|null,observedAt:string,date=day)=>({date,orders,sales:orders===null?null:orders*10,complete:true,observedAt,revision:'r'+observedAt});

test('provisional is judged from the observation time only',()=>{
 assert.equal(provisionalOrderDay('keeta',day,early),true);
 assert.equal(provisionalOrderDay('keeta',day,late),false);
 assert.equal(provisionalOrderDay('keeta',day,'2027-06-01T00:00:00Z'),false);
 assert.equal(provisionalOrderDay('keeta',day,undefined),true);
 assert.equal(provisionalOrderDay('deliveroo',day,'2027-06-01T00:00:00Z'),true);
 for(const platform of ['talabat','noon'])assert.equal(provisionalOrderDay(platform,day,early),false);
 // Passing time does not make an early read final: only the saved observation time counts.
 const [s]=validatedDailySeries([{key:'keeta:1',lineage:'a',points:[point(5,early)]}]);
 assert.equal((s!.points[0] as any).provisional,true);assert.equal(s!.points[0]!.orders,5);assert.equal(s!.points[0]!.complete,true);
});

const entry=(branch:string,source_type:string,source_id:string)=>({id:branch,brand:'Kabab Fareej',branch,source_type,source_id});
const roster=[entry('Early','performance:keeta','1'),entry('Late','performance:keeta','2'),entry('Zero','performance:keeta','3'),entry('Blank','performance:keeta','4')];
const cells=()=>assemble(day,roster,[{key:'keeta:1',lineage:'a',points:[point(5,early)]},{key:'keeta:2',lineage:'b',points:[point(8,late)]},
 // An account that is all zero stays unavailable, and a blank card stays unknown: neither becomes a provisional zero.
 {key:'keeta:3',lineage:'c',points:[point(0,early)]},{key:'keeta:4',lineage:'a',points:[point(null,early)]}]);

test('Daily Orders marks each provisional cell, keeps its value and leaves unknown values unknown',()=>{
 const data=cells(),by=Object.fromEntries(data.rows.map(r=>[r.branch,[r.counts[1],r.provisional[1]]]));
 assert.deepEqual(by,{Early:[5,true],Late:[8,false],Zero:[null,false],Blank:[null,false]});
 const pdf=dailyPdf(data).toString('latin1'),hex=(s:string)=>Buffer.from(s,'latin1').toString('hex');
 assert.ok(pdf.includes('<'+hex('5*')+'>'));assert.ok(pdf.includes('<'+hex('8')+'>'));assert.ok(!pdf.includes(hex('8*')));assert.ok(pdf.includes(hex('Keeta read before 07:00 Dubai')));
});

function series(platform:'keeta'|'deliveroo'='keeta',observedLast='2026-11-19T02:00:00Z'):OrderSeries{return {key:platform+':1',platform,sourceId:'1',branchId:'branch1',brand:'FRB Kabab',name:'FRB Kabab — Barsha',lineage:'frb-kabab',asOf:'2026-11-18',
 points:Array.from({length:28},(_,i)=>({date:calendarDay('2026-10-22',i),orders:5,sales:100,complete:true,observedAt:i===27?observedLast:'2026-11-19T10:00:00Z',revision:'private'}))};}
const now=new Date('2026-11-19T10:00:00Z');

test('audit keeps provisional days apart from complete and missing days',()=>{
 const [s]=validatedDailySeries([series()]),a=dailyAudit(s!,now);
 assert.deepEqual(a.provisional,['2026-11-18']);assert.deepEqual(a.missing,[]);assert.equal(a.latestComplete,'2026-11-17');
 assert.deepEqual([a.weeks[3]!.orderDays,a.weeks[3]!.orders,a.weeks[2]!.orders],[6,null,35]);
 const d=dailyAudit(validatedDailySeries([series('deliveroo')])[0]!,now);
 assert.equal(d.provisional!.length,28);assert.deepEqual(d.missing,[]);assert.equal(d.latestComplete,null);
});

test('the label changes no alert assessment or baseline',()=>{
 const raw=series(),[labelled]=validatedDailySeries([raw]);
 const strip=(s:OrderSeries)=>evaluateEmergencySnapshot([s],now).rows.map(({audit,...row})=>row);
 assert.deepEqual(strip(labelled!),strip(raw));
});

test('Data Audit names a provisional period instead of calling it incomplete',async()=>{
 const user={role:'admin',features:['overview','overview.confidence','keeta.performance'],scopes:[]} as any;
 const snapshot=evaluateEmergencySnapshot([validatedDailySeries([series()])[0]!],now);
 const db={query:async(q:any)=>({rows:q.text.includes('dashboard_branch_sources')?[{source_type:'performance:keeta',source_id:'1',id:'branch1',canonical_key:'k',brand:'FRB Kabab',display_name:'FRB Kabab — Barsha'}]:[{snapshot}]})};
 const row={identity:'KEETA;1',accountKey:'frb-kabab',previousAccountKey:'frb-kabab',eligible:true,period:{from:'2026-11-12',to:'2026-11-18',previousFrom:'2026-11-05',previousTo:'2026-11-11'},current:{orders:35,sales:700},previous:{orders:35,sales:700}};
 const growth=async()=>({platforms:[{platform:'keeta',state:'SUCCESS',rows:[row]}]});
 const result=await readDataAudit(user,{},fetch,{db,now,growth:growth as any});
 assert.equal(result.rows[0]!.reconciliation,'DAILY_PERIOD_PROVISIONAL');assert.deepEqual(result.rows[0]!.audit!.provisional,['2026-11-18']);
});

test('Keeta Growth labels early reports without changing figures, eligibility or ranking inputs',async()=>{
 const p={from:'2026-12-09',to:'2026-12-15',previousFrom:'2026-12-02',previousTo:'2026-12-08'};
 const data=(observedAt:string)=>({state:'SUCCESS',snapshot:{periodFrom:p.from,periodTo:p.to,comparisonFrom:p.previousFrom,comparisonTo:p.previousTo,observedAt,shops:[{shopId:'7',shopName:'Wasl',business:{shop_income:'900',shop_valid_order_num:'30'}}]}});
 const db=(seen:string)=>({query:async(q:any)=>{assert.match(q.text,/observed_at,payload/);return {rows:[{account_key:'a',observed_at:new Date(seen),payload:{periodFrom:p.previousFrom,periodTo:p.previousTo,shops:[{shopId:'7',business:{shop_income:'1000',shop_valid_order_num:'40'}}]}}]};}});
 const at=new Date('2026-12-16T08:00:00Z');
 const early1=(await readKeetaGrowth(data(early),db('2026-12-10T00:00:00Z'),at)).rows[0] as any;
 const final=(await readKeetaGrowth(data(late),db('2026-12-10T00:00:00Z'),at)).rows[0] as any;
 assert.deepEqual(early1.provisional,{current:true});assert.equal('provisional' in final,false);
 const {provisional,...rest}=early1;assert.deepEqual({...rest,recommendation:undefined},{...final,recommendation:undefined});
 const both=(await readKeetaGrowth(data(early),db('2026-12-09T00:00:00Z'),at)).rows[0] as any;
 assert.deepEqual(both.provisional,{current:true,previous:true});
});

test('Growth screen names provisional rows and explains them only when present',()=>{
 const context=vm.createContext({Intl,storeIdentity:(s:any)=>({displayName:s.storeName,brand:'B',branch:s.storeName}),escapeHtml:(v:any)=>String(v)});
 vm.runInContext(fs.readFileSync('public/growth.js','utf8'),context);
 const run=(code:string)=>vm.runInContext(code,context);
 // The label is rendered beside the name; it never becomes part of the name that A–Z sorting reads.
 assert.equal(run("grRows({platform:'keeta',rows:[{name:'Wasl',provisional:{current:true}}]})[0].displayName"),'Wasl');
 assert.equal(run("grSort(grRows({platform:'keeta',rows:[{name:'Wasl B'},{name:'Wasl',provisional:{current:true}}]}),'name').map(r=>r.displayName).join()"),'Wasl,Wasl B');
 assert.equal(run("grProvisionalTag({current:true})"),' · Provisional (current orders)');
 assert.match(run("grExcludedRow({platform:'keeta'},{displayName:'Wasl',provisionalTag:grProvisionalTag({previous:true}),current:{sales:null}})"),/Wasl · Provisional \(previous orders\)/);
 assert.match(run("grProvisionalNote([{provisional:{current:true}}])"),/read time is not confirmed.*ranking is unchanged/);
 assert.equal(run("grProvisionalNote([{}])"),'');
});

test('a restricted multi-account view never claims a confirmed early read it cannot attribute',async()=>{
 const p={from:'2026-12-09',to:'2026-12-15',previousFrom:'2026-12-02',previousTo:'2026-12-08'},old={from:p.previousFrom,to:p.previousTo,sales:1000,orders:40,verifiedBy:'SOURCE_CHANGE_RATIOS'};
 const shop=(shopId:string)=>({shopId,business:{shop_income:'900',shop_valid_order_num:'30'},businessComparison:old});
 const full={periodFrom:p.from,periodTo:p.to,comparisonFrom:p.previousFrom,comparisonTo:p.previousTo,observedAt:early,shops:['1','2','9'].map(shop),accountReports:[{accountKey:'a',observedAt:early,shopIds:['1','9']},{accountKey:'b',observedAt:late,shopIds:['2']}]};
 const read=async(ids:string[])=>Object.fromEntries((await readKeetaGrowth({state:'SUCCESS',snapshot:scopeKeetaSnapshot(full,new Set(ids))},{query:async()=>({rows:[]})},new Date('2026-12-16T08:00:00Z'))).rows.map((r:any)=>[r.identity,r.provisional]));
 // Account a is only partly visible: its shop keeps the label through the oldest visible time, account b's shop stays final.
 assert.deepEqual(await read(['1','2']),{'KEETA;1':{current:true},'KEETA;2':undefined});
 assert.deepEqual(await read(['2']),{'KEETA;2':undefined});
});

test('an early zero beside a positive account shows as 0*, is provisional in the audit and stays pending in alerts',()=>{
 const zero={key:'keeta:3',lineage:'a',points:[point(0,early)]},active={key:'keeta:1',lineage:'a',points:[point(5,early)]};
 zero.points[0]!.revision=active.points[0]!.revision;
 const data=assemble(day,[roster[2]!,roster[0]!],[zero,active]),row=data.rows.find(r=>r.branch==='Zero')!;
 assert.deepEqual([row.counts[1],row.provisional[1]],[0,true]);assert.ok(dailyPdf(data).toString('latin1').includes('<'+Buffer.from('0*').toString('hex')+'>'));
 const full=series();full.points[27]={...full.points[27]!,orders:0,sales:0};
 const other={...series(),key:'keeta:2',sourceId:'2'},checked=validatedDailySeries([full,other]),audit=dailyAudit(checked[0]!,now);
 assert.deepEqual(audit.provisional,['2026-11-18']);assert.deepEqual(audit.missing,[]);assert.equal(audit.latestComplete,'2026-11-17');
 const marked={...checked[0]!,points:checked[0]!.points.map((q,i)=>pendingZero('keeta',q.orders,undefined,q.date,q.observedAt)?{...q,pending:true}:q)};
 assert.equal(evaluateEmergencySnapshot([marked,checked[1]!],now).rows[0]!.reason,'ZERO_PENDING');
});
